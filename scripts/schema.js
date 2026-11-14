#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadVocabulary, normalizeAgainstVocabulary } = require('./vocabulary');

const TYPES = Object.freeze({
  WORLD_FACT: 'world-fact',
  BELIEF: 'belief',
  OBSERVATION: 'observation',
  EXPERIENCE: 'experience',
});

const FRESHNESS = Object.freeze({
  STABLE: 'stable',
  STRENGTHENING: 'strengthening',
  WEAKENING: 'weakening',
  STALE: 'stale',
  CONTRADICTED: 'contradicted',
});

const KINDS = Object.freeze({
  MEETING: 'meeting',
  DECISION: 'decision',
  NOTE: 'note',
  // LOG, SOP, SPEC, REFERENCE are forward-declared for later phases — no inference branch yet.
  LOG: 'log',
  SOP: 'sop',
  SPEC: 'spec',
  REFERENCE: 'reference',
});

// VALID_KINDS: consumed by the write-time validator in a later task (soft warn on unknown kind; kinds are extensible).
const VALID_KINDS = new Set(Object.values(KINDS));

const DEFAULT_THRESHOLDS = Object.freeze({
  promotion_confidence: 0.85,
  promotion_sources: 5,
  stale_days: 90,
  consolidate_touches: 5,
  top_beliefs_n: 10,
});

// Cold-start: relaxed thresholds applied when total beliefs in the brain
// are below `bootstrap_max_beliefs`. Without this, a fresh brain never has
// anything in `Persona.md ## Top Beliefs` because reaching 5 sources × 0.85
// confidence on a single belief takes weeks of disciplined capture.
//
// `promotion_sources: 1` is intentional — when the user explicitly captures
// with `remember this: ...`, they've already opted in. Requiring two
// captures of the same idea before it counts is patronising. Ranking still
// rewards repetition via `confidence × log(sources_count + 1)`.
//
// Bootstrap takes the MORE permissive of (user_config, bootstrap_defaults)
// — user can never accidentally make bootstrap stricter than intended.
// Disable entirely with `bootstrap: false` in the evolution config.
const BOOTSTRAP_THRESHOLDS = Object.freeze({
  promotion_confidence: 0.7,
  promotion_sources: 1,
  bootstrap_max_beliefs: 20,
});

const PERSONA_SECTIONS = Object.freeze(['Mission', 'Directives', 'Top Beliefs', 'Evidence Log']);

const BELIEF_MARKERS = [
  /\bprefer(?:s|red|ence)?\b/i,
  /\bprobably\b/i,
  /\bI think\b/i,
  /\bseems? (?:like|to)\b/i,
  /\bbetter (?:to|than|if)\b/i,
];

const DECISION_MARKERS = [
  /\b(?:we|I) (?:decided|chose|picked|went with|choose)\b/i,
  /\bgoing with\b/i,
  /\bdecision[: ]/i,
  /\bchose\s+\S+\s+over\b/i,
];

const EXPERIENCE_MARKERS = [
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\b(?:on|at)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i,
  /\bmet (?:with|today|yesterday)\b/i,
  /\bcalled\s+\S+\s+about\b/i,
];

const ENTITY_MARKERS = [
  /\bworks as\b/i,
  /\blives in\b/i,
  /\bbased in\b/i,
  /\bleads (?:the |a )?(?:team|project|company|product)\b/i,
  /\b(?:cofounder|founder|cto|ceo|director|manager) (?:of|at)\b/i,
];

function detectType(text) {
  const t = (text || '').trim();
  if (!t) return TYPES.WORLD_FACT;

  for (const re of EXPERIENCE_MARKERS) if (re.test(t)) return TYPES.EXPERIENCE;
  for (const re of DECISION_MARKERS) if (re.test(t)) return TYPES.WORLD_FACT;
  for (const re of ENTITY_MARKERS) if (re.test(t)) return TYPES.OBSERVATION;
  for (const re of BELIEF_MARKERS) if (re.test(t)) return TYPES.BELIEF;

  return TYPES.WORLD_FACT;
}

const VALID_TYPES = new Set(Object.values(TYPES));
const VALID_FRESHNESS = new Set(Object.values(FRESHNESS));

function validateFrontmatter(meta) {
  const errors = [];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return { valid: false, errors: ['frontmatter must be an object'] };
  }

  if (!meta.type) {
    errors.push('missing required field: type');
  } else if (!VALID_TYPES.has(meta.type)) {
    errors.push(`invalid type: "${meta.type}" (allowed: ${[...VALID_TYPES].join(', ')})`);
  }

  if (meta.freshness !== undefined && !VALID_FRESHNESS.has(meta.freshness)) {
    errors.push(`invalid freshness: "${meta.freshness}" (allowed: ${[...VALID_FRESHNESS].join(', ')})`);
  }

  if (meta.confidence !== undefined) {
    if (typeof meta.confidence !== 'number' || Number.isNaN(meta.confidence) || meta.confidence < 0 || meta.confidence > 1) {
      errors.push(`invalid confidence: "${meta.confidence}" (must be a number 0.0–1.0)`);
    }
  }

  if (meta.type === TYPES.BELIEF && meta.confidence === undefined) {
    errors.push('confidence is required for type=belief');
  }

  return { valid: errors.length === 0, errors };
}

// --- validate-and-upgrade helpers ---

function inferExpectedSchema(filepath, { brainRoot } = {}) {
  if (!brainRoot) return { kind: 'passthrough' };
  const abs = path.resolve(filepath);
  const root = path.resolve(brainRoot);
  if (!abs.startsWith(root + path.sep) && abs !== root) {
    return { kind: 'passthrough' };
  }
  const rel = path.relative(root, abs);

  if (rel === 'Persona.md') {
    return { kind: 'persona-sections', requiredSections: [...PERSONA_SECTIONS] };
  }

  // Journal/<date>.md → experience
  if (rel.startsWith(`Journal${path.sep}`)) {
    const base = path.basename(rel, '.md');
    if (/^\d{4}-\d{2}-\d{2}$/.test(base)) {
      return {
        kind: 'l2-typed',
        defaultType: TYPES.EXPERIENCE,
        requiredFields: ['type'],
        defaults: { type: TYPES.EXPERIENCE },
      };
    }
    return { kind: 'passthrough' };
  }

  // People/<x>.md → observation
  if (rel.startsWith(`People${path.sep}`)) {
    return {
      kind: 'l2-typed',
      defaultType: TYPES.OBSERVATION,
      requiredFields: ['type', 'last_consolidated', 'sources_count', 'freshness'],
      defaults: {
        type: TYPES.OBSERVATION,
        last_consolidated: '{TODAY}',
        sources_count: 1,
        freshness: FRESHNESS.STABLE,
      },
    };
  }

  // Areas/<x>.md → observation
  if (rel.startsWith(`Areas${path.sep}`)) {
    return {
      kind: 'l2-typed',
      defaultType: TYPES.OBSERVATION,
      requiredFields: ['type', 'last_consolidated', 'sources_count', 'freshness'],
      defaults: {
        type: TYPES.OBSERVATION,
        last_consolidated: '{TODAY}',
        sources_count: 1,
        freshness: FRESHNESS.STABLE,
      },
    };
  }

  // Projects/<x>/<y>.md
  // path.sep on Windows is '\', which is invalid unescaped inside a RegExp character class.
  const sep = path.sep.replace(/\\/g, '\\\\');
  const projMatch = rel.match(new RegExp(`^Projects${sep}([^${sep}]+)${sep}(.+)$`));
  if (projMatch) {
    const projName = projMatch[1];
    const subPath = projMatch[2];
    // Projects/<x>/<x>.md → observation
    if (subPath === `${projName}.md`) {
      return {
        kind: 'l2-typed',
        defaultType: TYPES.OBSERVATION,
        requiredFields: ['type', 'last_consolidated', 'sources_count', 'freshness'],
        defaults: {
          type: TYPES.OBSERVATION,
          last_consolidated: '{TODAY}',
          sources_count: 1,
          freshness: FRESHNESS.STABLE,
        },
      };
    }
    const subLower = subPath.toLowerCase();
    // Projects/<x>/decisions/*.md → world-fact, kind=decision
    if (subLower.startsWith(`decisions${path.sep}`)) {
      return {
        kind: 'l2-typed',
        defaultType: TYPES.WORLD_FACT,
        requiredFields: ['type', 'freshness', 'sources_count'],
        defaults: { type: TYPES.WORLD_FACT, kind: KINDS.DECISION, freshness: FRESHNESS.STABLE, sources_count: 1 },
      };
    }
    // Projects/<x>/Meetings/*.md → experience, kind=meeting (dated events)
    if (subLower.startsWith(`meetings${path.sep}`)) {
      return {
        kind: 'l2-typed',
        defaultType: TYPES.EXPERIENCE,
        requiredFields: ['type'],
        defaults: { type: TYPES.EXPERIENCE, kind: KINDS.MEETING },
      };
    }
    // Projects/<x>/notes/*.md → world-fact, kind=note
    if (subLower.startsWith(`notes${path.sep}`)) {
      return {
        kind: 'l2-typed',
        defaultType: TYPES.WORLD_FACT,
        requiredFields: ['type', 'freshness', 'sources_count'],
        defaults: { type: TYPES.WORLD_FACT, kind: KINDS.NOTE, freshness: FRESHNESS.STABLE, sources_count: 1 },
      };
    }
    // Other Project sub-files: passthrough
    return { kind: 'passthrough' };
  }

  // Notes/<x>.md → world-fact (or belief, decided per content)
  if (rel.startsWith(`Notes${path.sep}`)) {
    return {
      kind: 'l2-typed',
      defaultType: TYPES.WORLD_FACT,
      requiredFields: ['type', 'freshness', 'sources_count'],
      defaults: {
        type: TYPES.WORLD_FACT,
        freshness: FRESHNESS.STABLE,
        sources_count: 1,
      },
    };
  }

  return { kind: 'passthrough' };
}

function splitFrontmatter(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    return { frontmatter: '', body: text, hadFrontmatter: false };
  }
  // Empty frontmatter block: `---\n---` (closing fence immediately after the
  // opening one). The general regex below requires a content section, so it
  // would miss this and callers would PREPEND a second block, stranding the
  // original `---\n---` in the body. Recognise it explicitly with empty content.
  const empty = text.match(/^---\r?\n---\r?\n?/);
  if (empty) {
    return { frontmatter: '', body: text.slice(empty[0].length), hadFrontmatter: true };
  }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { frontmatter: '', body: text, hadFrontmatter: false };
  return {
    frontmatter: m[1],
    body: text.slice(m[0].length),
    hadFrontmatter: true,
  };
}

function parseFmKeys(fmText) {
  const keys = new Set();
  for (const line of fmText.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

function formatValue(v) {
  if (typeof v === 'string') {
    if (v === '' || /[:#\[\]&*?{}|>!%@`,]/.test(v)) {
      return JSON.stringify(v);
    }
    return v;
  }
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return JSON.stringify(v);
  }
  if (typeof v === 'object' && v !== null) {
    return JSON.stringify(v);
  }
  return String(v);
}

/**
 * Minimal frontmatter scalar + list parser for the fields normalizeType needs.
 * Handles:
 *   - scalar strings (`key: value`)
 *   - YAML flow sequences (`key: [a, b, c]`)
 *   - YAML block sequences:
 *       key:
 *         - a
 *         - b
 * A block sequence is detected when a key has an EMPTY inline value and the
 * following line(s) are indented `- item` entries. Block items are collected
 * until a non-item line (next key, blank, or dedent) is reached.
 */
function parseFmMeta(fmText) {
  const meta = {};
  const lines = fmText.split(/\r?\n/);
  const stripQuotes = s => s.trim().replace(/^["']|["']$/g, '');

  for (let i = 0; i < lines.length; i++) {
    // keys must match [A-Za-z_][A-Za-z0-9_]* ; the schema uses underscored names (sources_count, last_consolidated), no hyphenated keys
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const raw = m[2].trim();

    if (raw === '') {
      // Possible block sequence — peek at following indented `- item` lines.
      const items = [];
      let j = i + 1;
      while (j < lines.length && /^\s+-\s+/.test(lines[j])) {
        items.push(stripQuotes(lines[j].replace(/^\s+-\s+/, '')));
        j++;
      }
      if (items.length) {
        meta[key] = items;
        i = j - 1; // skip consumed item lines
      } else {
        meta[key] = '';
      }
    } else if (raw.startsWith('[') && raw.endsWith(']')) {
      // Flow sequence: ["a","b"] or [a, b]
      const inner = raw.slice(1, -1).trim();
      meta[key] = inner ? inner.split(',').map(stripQuotes) : [];
    } else {
      meta[key] = stripQuotes(raw);
    }
  }
  return meta;
}

/**
 * Return the concatenated value portion(s) of a key's source line(s) in raw
 * frontmatter, or null if the key is absent. For a block sequence this joins
 * the inline portion with all `- item` continuation lines, so the fail-safe
 * check sees the full source the rewriter would replace. Used to decide
 * whether normalizeType may safely overwrite the field.
 *
 * @param {string} fmText - raw frontmatter (between the `---` fences)
 * @param {string} key
 * @returns {string|null}
 */
function getFieldSourceValue(fmText, key) {
  const lines = fmText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!m || m[1] !== key) continue;
    let value = m[2];
    if (m[2].trim() === '') {
      let j = i + 1;
      while (j < lines.length && /^\s+-\s+/.test(lines[j])) {
        value += '\n' + lines[j];
        j++;
      }
    }
    return value;
  }
  return null;
}

/**
 * Fail-safe check for the rewriter. Returns false when a frontmatter value
 * portion (everything after `key:`) cannot be CONFIDENTLY parsed by the minimal
 * parseFmMeta, because rewriting it would risk silent data loss:
 *   - an inline `#` comment (a `#` that is NOT inside quotes) — parseFmMeta
 *     does not strip comments, so the comment would be absorbed into the value
 *     or, worse, a flow/scalar would be mis-split.
 *   - a quoted segment containing a comma (e.g. `["a, b", c]`) — parseFmMeta
 *     splits flow lists on every comma, so it would shred the quoted item.
 * When unsafe, the caller leaves the field (and the file) untouched and warns.
 *
 * @param {string} valuePortion - the text after `key:` on the source line(s)
 * @returns {boolean}
 */
function isSafelyParseableValue(valuePortion) {
  const s = String(valuePortion);
  let inQuote = null; // "'" or '"'
  let quotedHadComma = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      else if (ch === ',') quotedHadComma = true;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '#') {
      // Inline comment outside quotes — unsafe.
      return false;
    }
  }
  if (quotedHadComma) return false;
  return true;
}

/**
 * Render a list value as YAML, preserving the source style.
 *   - 'block' → multi-line `key:\n  - a\n  - b`
 *   - 'flow'  → inline `key: [a, b, c]` (space after comma, items unquoted
 *               unless they NEED quoting). This avoids cosmetic churn on a
 *               vault backfill where files use unquoted flow lists.
 * arrays: style controls block vs flow; scalars: style is ignored
 */
function renderFmField(key, value, style) {
  if (Array.isArray(value)) {
    if (style === 'block') {
      if (!value.length) return `${key}: []`;
      return `${key}:\n${value.map(item => `  - ${formatValue(item)}`).join('\n')}`;
    }
    // Flow: per-item quoting via formatValue, joined with ", " (not JSON's
    // ","), so `[meeting, impact3, ai-l10]` stays clean and only items that
    // require quoting (comma/colon/#/quote/leading-trailing space) get quoted.
    if (!value.length) return `${key}: []`;
    return `${key}: [${value.map(item => formatValue(item)).join(', ')}]`;
  }
  return `${key}: ${formatValue(value)}`;
}

/**
 * Overwrite specific frontmatter field values in-place. Unlike
 * applyMissingFrontmatterFields, this replaces existing lines.
 * Fields not present in the frontmatter are added; fields that ARE present
 * have their value (including any YAML block-sequence continuation lines)
 * replaced. The original list STYLE (block vs flow) is preserved so a backfill
 * of block-list files does not churn every file into flow style.
 */
function replaceFrontmatterFields(text, overrides) {
  const { frontmatter, body, hadFrontmatter } = splitFrontmatter(text);
  if (!hadFrontmatter && !Object.keys(overrides).length) return text;

  const lines = frontmatter.split(/\r?\n/);
  const out = [];
  const remaining = new Map(Object.entries(overrides));

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!m || !remaining.has(m[1])) {
      out.push(lines[i]);
      continue;
    }

    const key = m[1];
    const inlineRaw = m[2].trim();
    const value = remaining.get(key);
    remaining.delete(key);

    // Detect the original style and consume any block-sequence continuation
    // lines so no orphan `  - item` remains behind.
    let style = 'flow';
    if (inlineRaw === '') {
      let j = i + 1;
      const sawBlockItems = j < lines.length && /^\s+-\s+/.test(lines[j]);
      while (j < lines.length && /^\s+-\s+/.test(lines[j])) j++;
      if (sawBlockItems) style = 'block';
      i = j - 1; // skip consumed continuation lines
    }

    out.push(renderFmField(key, value, style));
  }

  // Keys not already present get appended (default flow style for lists).
  for (const [k, v] of remaining) {
    out.push(renderFmField(k, v, 'flow'));
  }

  const newFm = `---\n${out.join('\n')}\n---\n`;
  return newFm + body;
}

function applyMissingFrontmatterFields(text, defaults, today) {
  const { frontmatter, body, hadFrontmatter } = splitFrontmatter(text);
  const existing = parseFmKeys(frontmatter);

  const additions = [];
  for (const [k, v] of Object.entries(defaults)) {
    if (existing.has(k)) continue;
    let value = v === '{TODAY}' ? today : v;
    additions.push(`${k}: ${formatValue(value)}`);
  }

  if (!additions.length) {
    return { text, addedFields: [] };
  }

  const addedFields = additions.map(a => a.split(':')[0]);

  if (hadFrontmatter) {
    // Empty frontmatter block (`---\n---`) has no content lines; avoid a stray
    // leading blank line by not prefixing `${frontmatter}\n`.
    const inner = frontmatter ? `${frontmatter}\n${additions.join('\n')}` : additions.join('\n');
    const newFm = `---\n${inner}\n---\n`;
    const newText = newFm + body;
    return { text: newText, addedFields };
  }

  const newFm = `---\n${additions.join('\n')}\n---\n\n`;
  return { text: newFm + body, addedFields };
}

function findExistingSections(text) {
  const present = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) present.add(m[1].trim());
  }
  return present;
}

function appendMissingPersonaSections(text, requiredSections) {
  const present = findExistingSections(text);
  const missing = requiredSections.filter(s => !present.has(s));
  if (!missing.length) return { text, addedSections: [] };

  const placeholders = {
    Mission: '_to be filled in (Name / Timezone / Languages / Role)_',
    Directives: '_Hard rules and explicit preferences. Edit by hand. The plugin never overwrites this section._',
    'Top Beliefs': '_Auto-managed by promote.js (runs after every capture). Empty until your first belief meets the threshold._',
    'Evidence Log': '_Append-only behavioural evidence with `[{date}]` prefix._',
  };

  const blocks = missing.map(s => `## ${s}\n\n${placeholders[s] || '_…_'}\n`);
  const trimmed = text.replace(/\s+$/, '');
  const newText = `${trimmed}\n\n${blocks.join('\n')}`;
  return { text: newText, addedSections: missing };
}

/**
 * Fix the `type:` field when it holds a non-epistemic value (e.g. a meeting
 * subtype like `ai-l10`). The misused value is preserved as a tag (never
 * lost), the structural `kind` is set from the folder-derived expected schema,
 * and `type` is re-derived to the folder's default epistemic type.
 *
 * @param {object} meta - parsed frontmatter
 * @param {object} expected - result of inferExpectedSchema()
 * @returns {{meta: object, changes: string[]}}
 */
function normalizeType(meta, expected = {}) {
  const changes = [];
  const out = { ...meta };

  if (out.type && !VALID_TYPES.has(out.type)) {
    const misused = String(out.type);
    out.tags = Array.isArray(out.tags) ? [...out.tags] : (out.tags ? [out.tags] : []);
    // Preserve the misused value as a tag, but case-insensitively dedupe so a
    // `type: L10` doesn't add a redundant "L10" when "l10" is already a tag.
    const hasTagCI = out.tags.some((t) => String(t).toLowerCase() === misused.toLowerCase());
    if (!hasTagCI) {
      out.tags.push(misused);
      changes.push(`preserved misused type "${misused}" as a tag`);
    }
    if (!out.kind && expected.defaults && expected.defaults.kind) {
      out.kind = expected.defaults.kind;
      changes.push(`set kind="${out.kind}" from folder`);
    }
    out.type = expected.defaultType || TYPES.WORLD_FACT;
    changes.push(`re-derived type="${out.type}"`);
  }

  return { meta: out, changes };
}

function validateAndUpgrade(filepath, { brainRoot, today } = {}) {
  const todayStr = today || new Date().toISOString().slice(0, 10);
  const result = { changed: false, addedFields: [], addedSections: [], warnings: [] };

  if (!fs.existsSync(filepath)) return result;

  const expected = inferExpectedSchema(filepath, { brainRoot });
  if (expected.kind === 'passthrough') return result;

  let text;
  try {
    text = fs.readFileSync(filepath, 'utf-8');
  } catch {
    return result;
  }

  if (expected.kind === 'l2-typed') {
    // Step 1: normalizeType — fix a misused non-epistemic type before adding missing fields.
    const rawFm = splitFrontmatter(text).frontmatter;
    const parsedMeta = parseFmMeta(rawFm);
    const { meta: normalized, changes: normChanges } = normalizeType(parsedMeta, expected);
    if (normChanges.length > 0) {
      // Fail-safe: if ANY field normalizeType would overwrite has a source line
      // we can't confidently parse (inline `#` comment or a quoted comma), leave
      // the whole file untouched and warn. Better a manual fix than corruption.
      const unsafe = ['type', 'kind', 'tags'].some(k => {
        const src = getFieldSourceValue(rawFm, k);
        return src !== null && !isSafelyParseableValue(src);
      });
      if (unsafe) {
        result.warnings.push(
          `frontmatter not safely parseable (comment or quoted comma on a list line) — skipped auto-normalization; fix manually: ${filepath}`,
        );
        return result;
      }
      // Build overrides for fields that normalizeType modified.
      const overrides = { type: normalized.type };
      if (normalized.kind !== parsedMeta.kind) overrides.kind = normalized.kind;
      if (JSON.stringify(normalized.tags) !== JSON.stringify(parsedMeta.tags)) overrides.tags = normalized.tags;
      text = replaceFrontmatterFields(text, overrides);
      result.warnings.push(...normChanges);
    }

    // Step 1b: normalize type/tags against the AI-maintained vocabulary (soft gate).
    // Absent/empty Meta/vocabulary.md → no-op (existing behavior is byte-identical).
    const vocab = loadVocabulary(brainRoot);
    if (vocab.types.size || vocab.tags.size || vocab.aliases.size) {
      const fmNow = splitFrontmatter(text).frontmatter;
      const metaNow = parseFmMeta(fmNow);
      const { meta: vMeta, changes: vChanges, unknownTypes, unknownTags } =
        normalizeAgainstVocabulary(metaNow, vocab);
      if (vChanges.length) {
        // Same fail-safe as Step 1: never rewrite frontmatter we can't safely parse.
        const unsafe = ['type', 'tags'].some((k) => {
          const src = getFieldSourceValue(fmNow, k);
          return src !== null && !isSafelyParseableValue(src);
        });
        if (unsafe) {
          result.warnings.push(`frontmatter not safely parseable — skipped vocabulary normalization: ${filepath}`);
        } else {
          const overrides = {};
          if (vMeta.type !== metaNow.type) overrides.type = vMeta.type;
          if (JSON.stringify(vMeta.tags) !== JSON.stringify(metaNow.tags)) overrides.tags = vMeta.tags;
          if (Object.keys(overrides).length) {
            text = replaceFrontmatterFields(text, overrides);
            result.warnings.push(...vChanges);
          }
        }
      }
      for (const t of unknownTypes) result.warnings.push(`type "${t}" not in Meta/vocabulary.md — will be proposed at next consolidation`);
      for (const t of unknownTags) result.warnings.push(`tag "${t}" not in Meta/vocabulary.md — will be proposed at next consolidation`);
    }

    // Step 2: add any still-missing defaults (kind, freshness, sources_count, etc.).
    const upgrade = applyMissingFrontmatterFields(text, expected.defaults, todayStr);
    text = upgrade.text;
    result.addedFields = upgrade.addedFields;

    // Belief without confidence → default 0.5 + warning
    const fm = splitFrontmatter(text).frontmatter;
    const fmKeys = parseFmKeys(fm);
    const typeMatch = fm.match(/^type:\s*(\S+)/m);
    if (typeMatch && typeMatch[1] === TYPES.BELIEF && !fmKeys.has('confidence')) {
      const upgrade2 = applyMissingFrontmatterFields(text, { confidence: 0.5 }, todayStr);
      text = upgrade2.text;
      result.addedFields.push(...upgrade2.addedFields);
      result.warnings.push(`confidence defaulted to 0.5 — review ${path.relative(brainRoot || '.', filepath)}`);
    }

    // Step 3: soft-warn on unknown kind (kinds are extensible — no error, no change).
    const kindMatch = fm.match(/^kind:\s*(\S+)/m);
    if (kindMatch && !VALID_KINDS.has(kindMatch[1])) {
      result.warnings.push(`unknown kind "${kindMatch[1]}" — not in VALID_KINDS; verify intentional`);
    }
  } else if (expected.kind === 'persona-sections') {
    const upgrade = appendMissingPersonaSections(text, expected.requiredSections);
    text = upgrade.text;
    result.addedSections = upgrade.addedSections;
  }

  const original = fs.readFileSync(filepath, 'utf-8');
  if (text !== original) {
    fs.writeFileSync(filepath, text, 'utf-8');
    result.changed = true;
  }

  return result;
}

module.exports = {
  TYPES,
  FRESHNESS,
  KINDS,
  DEFAULT_THRESHOLDS,
  BOOTSTRAP_THRESHOLDS,
  PERSONA_SECTIONS,
  detectType,
  validateFrontmatter,
  inferExpectedSchema,
  normalizeType,
  parseFmMeta,
  validateAndUpgrade,
};

// CLI: node schema.js validate <filepath>
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === 'validate' && args[1]) {
    const { getBrainRoot } = require('./config');
    const result = validateAndUpgrade(args[1], { brainRoot: getBrainRoot() });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(0);
  }
  process.stderr.write('Usage: node schema.js validate <filepath>\n');
  process.exit(1);
}
