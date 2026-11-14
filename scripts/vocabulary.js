#!/usr/bin/env node
'use strict';

// The descriptive vocabulary layer.
//
// `Meta/vocabulary.md` is an AI-maintained record of the `type` and `tag`
// values actually in use (canonical, lowercased), plus an alias map that
// folds variants onto a canonical form. It is DESCRIPTIVE (it mirrors what
// exists), not prescriptive (it never blocks a write). When the file is
// absent or empty, every function here is a no-op so existing behavior is
// byte-identical.
//
// NOTE: this module must NOT top-level-require `./schema` or `./config`
// (config requires schema, schema requires this) — that would form a cycle.
// `buildVocabulary` lazy-requires `./config` at call time instead.

const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['Meta', 'Archive', 'node_modules']);

/**
 * Parse Meta/vocabulary.md into canonical sets + an alias map.
 * @param {string} brainRoot
 * @returns {{ types: Set<string>, tags: Set<string>, aliases: Map<string,string> }}
 */
function loadVocabulary(brainRoot) {
  const out = { types: new Set(), tags: new Set(), aliases: new Map() };
  let text;
  try {
    text = fs.readFileSync(path.join(brainRoot, 'Meta', 'vocabulary.md'), 'utf-8');
  } catch {
    return out;
  }

  let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const h = line.match(/^##\s+(\w+)/);
    if (h) { section = h[1].toLowerCase(); continue; }
    if (!line.startsWith('- ')) continue;
    const item = line.slice(2).trim();
    if (item === '(none)') continue;
    if (section === 'types') out.types.add(item.toLowerCase());
    else if (section === 'tags') out.tags.add(item.toLowerCase());
    else if (section === 'aliases') {
      const m = item.split(/\s*(?:→|->)\s*/);
      if (m.length === 2) out.aliases.set(m[0].trim().toLowerCase(), m[1].trim().toLowerCase());
    }
  }
  return out;
}

function canonical(value, vocab) {
  const lc = String(value).toLowerCase();
  if (vocab.aliases.has(lc)) return vocab.aliases.get(lc);
  return lc;
}

/**
 * Canonicalize a parsed frontmatter object's `type`/`tags` against the
 * vocabulary (alias map + case-fold + dedupe). Soft gate: unknown values are
 * KEPT and reported, never removed. No I/O.
 * @param {object} meta - parsed frontmatter (meta.type: string?, meta.tags: array|string?)
 * @param {{types:Set,tags:Set,aliases:Map}} vocab
 * @returns {{ meta: object, changes: string[], unknownTypes: string[], unknownTags: string[] }}
 */
function normalizeAgainstVocabulary(meta, vocab) {
  const changes = [], unknownTypes = [], unknownTags = [];
  const out = { ...meta };
  const hasVocab = vocab.types.size || vocab.tags.size || vocab.aliases.size;
  if (!hasVocab) return { meta: out, changes, unknownTypes, unknownTags };

  if (typeof out.type === 'string' && out.type) {
    const c = canonical(out.type, vocab);
    if (c !== out.type) { changes.push(`normalized type "${out.type}" → "${c}"`); out.type = c; }
    if (vocab.types.size && !vocab.types.has(c)) unknownTypes.push(c);
  }

  const rawTags = Array.isArray(out.tags) ? out.tags : (out.tags ? [out.tags] : []);
  if (rawTags.length) {
    const seen = new Set();
    const result = [];
    let mutated = false;
    for (const t of rawTags) {
      const lc = String(t).toLowerCase();
      const c = canonical(t, vocab);
      if (c !== String(t)) mutated = true;          // alias applied or case-folded
      if (seen.has(c)) { mutated = true; continue; } // dedupe
      seen.add(c);
      result.push(c);
      if (vocab.tags.size && !vocab.tags.has(c) && !vocab.aliases.has(lc)) unknownTags.push(c);
    }
    if (mutated) { changes.push(`normalized tags → [${result.join(', ')}]`); out.tags = result; }
  }

  return { meta: out, changes, unknownTypes, unknownTags };
}

/** Recursively list *.md under root, skipping Meta/, Archive/, node_modules, dot-dirs. */
function walkMarkdown(root) {
  const out = [];
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name));
      } else if (e.isFile() && e.name.endsWith('.md')) {
        out.push(path.join(dir, e.name));
      }
    }
  })(root);
  return out;
}

function tally(map, key) {
  const k = String(key).trim().toLowerCase();
  if (k) map.set(k, (map.get(k) || 0) + 1);
}

/**
 * Bootstrap the vocabulary by scanning the vault's existing frontmatter.
 * @param {string} brainRoot
 * @returns {{ types: Map<string,number>, tags: Map<string,number> }}
 */
function buildVocabulary(brainRoot) {
  const { parseFrontmatter } = require('./config'); // lazy: avoids schema↔config↔vocabulary cycle
  const types = new Map();
  const tags = new Map();
  for (const file of walkMarkdown(brainRoot)) {
    const m = parseFrontmatter(file);
    if (m.type) tally(types, m.type);
    const t = Array.isArray(m.tags) ? m.tags : (typeof m.tags === 'string' ? m.tags.split(',') : []);
    for (const tag of t) tally(tags, tag);
  }
  return { types, tags };
}

/** Render a Meta/vocabulary.md body. Types/Tags sorted; aliases preserved. */
function renderVocabulary({ types, tags }, { aliases = [] } = {}) {
  const list = (map) => [...map.keys()].sort().map(k => `- ${k}`).join('\n') || '- (none)';
  const aliasLines = aliases.length ? aliases.map(([a, c]) => `- ${a} → ${c}`).join('\n') : '- (none)';
  return [
    '# Vocabulary',
    '_AI-maintained. Canonical type/tag values in use; aliases map variants → canonical._',
    '',
    '## Types', list(types), '',
    '## Tags', list(tags), '',
    '## Aliases', aliasLines, '',
  ].join('\n');
}

module.exports = { loadVocabulary, normalizeAgainstVocabulary, walkMarkdown, buildVocabulary, renderVocabulary };

if (require.main === module) {
  const { getBrainRoot } = require('./config');
  const argv = process.argv.slice(2);
  const bi = argv.indexOf('--brain');
  const brain = bi >= 0 ? argv[bi + 1] : getBrainRoot();
  const existing = loadVocabulary(brain);
  const vocab = buildVocabulary(brain);
  const md = renderVocabulary(vocab, { aliases: [...existing.aliases.entries()] });
  fs.mkdirSync(path.join(brain, 'Meta'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'Meta', 'vocabulary.md'), md);
  process.stdout.write(`vocabulary: ${vocab.types.size} types, ${vocab.tags.size} tags → ${path.join(brain, 'Meta', 'vocabulary.md')}\n`);
}
