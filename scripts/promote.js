#!/usr/bin/env node
'use strict';

// Deterministic Top Beliefs pinning. Phase 3 of /remember:evolve, also
// runnable as a CLI (`node scripts/promote.js`) for cron-driven flows
// without invoking the LLM.

const fs = require('node:fs');
const path = require('node:path');
const { getBrainRoot, parseFrontmatter, loadEvolutionConfig } = require('./config');
const { TYPES, FRESHNESS, BOOTSTRAP_THRESHOLDS } = require('./schema');
const evolutionLog = require('./evolution-log');

const TOP_BELIEFS_HEADING = '## Top Beliefs';
const ELIGIBLE_FRESHNESS = new Set([FRESHNESS.STABLE, FRESHNESS.STRENGTHENING]);

// Decide which thresholds apply: bootstrap (relaxed) when the brain is
// young (`beliefs.length < bootstrap_max_beliefs`), normal otherwise.
// Bootstrap takes the more permissive value per-field so a user who has
// explicitly relaxed thresholds in their config keeps their setting.
function effectiveThresholds(beliefsCount, config) {
  const cfg = config.thresholds;
  if (config.bootstrap === false) {
    return { thresholds: cfg, bootstrap: false };
  }
  if (beliefsCount >= BOOTSTRAP_THRESHOLDS.bootstrap_max_beliefs) {
    return { thresholds: cfg, bootstrap: false };
  }
  return {
    thresholds: {
      ...cfg,
      promotion_confidence: Math.min(cfg.promotion_confidence, BOOTSTRAP_THRESHOLDS.promotion_confidence),
      promotion_sources: Math.min(cfg.promotion_sources, BOOTSTRAP_THRESHOLDS.promotion_sources),
    },
    bootstrap: true,
  };
}

function findBeliefs(brain) {
  const notesDir = path.join(brain, 'Notes');
  if (!fs.existsSync(notesDir)) return [];

  const beliefs = [];
  for (const entry of fs.readdirSync(notesDir)) {
    if (!entry.endsWith('.md')) continue;
    const filePath = path.join(notesDir, entry);
    const fm = parseFrontmatter(filePath);
    if (fm.type !== TYPES.BELIEF) continue;

    const confidence = Number(fm.confidence);
    if (Number.isNaN(confidence)) continue;

    beliefs.push({
      path: `Notes/${entry}`,
      title: fm._title || entry.replace(/\.md$/, ''),
      confidence,
      sources_count: Number(fm.sources_count) || 0,
      freshness: fm.freshness || FRESHNESS.STABLE,
    });
  }
  return beliefs;
}

function filterCandidates(beliefs, thresholds) {
  return beliefs.filter(b =>
    b.confidence >= thresholds.promotion_confidence &&
    b.sources_count >= thresholds.promotion_sources &&
    ELIGIBLE_FRESHNESS.has(b.freshness),
  );
}

function score(b) {
  return b.confidence * Math.log(b.sources_count + 1);
}

function rankAndTake(candidates, n) {
  return [...candidates].sort((a, b) => score(b) - score(a)).slice(0, n);
}

function readCurrentTopBeliefs(personaPath) {
  if (!fs.existsSync(personaPath)) return [];
  const text = fs.readFileSync(personaPath, 'utf-8');
  const lines = text.split('\n');
  let inSection = false;
  const links = [];
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (inSection) break;
      if (line.trim() === TOP_BELIEFS_HEADING) inSection = true;
      continue;
    }
    if (!inSection) continue;
    const match = line.match(/\[\[([^\]]+)\]\]/);
    if (match) links.push(match[1]);
  }
  return links;
}

function renderTopBeliefsSection(top, { bootstrap = false, beliefsCount = 0, thresholds = null } = {}) {
  if (!top.length) {
    const conf = thresholds ? thresholds.promotion_confidence : 0.85;
    const src = thresholds ? thresholds.promotion_sources : 5;
    const mode = bootstrap ? ' (bootstrap mode)' : '';
    return `${TOP_BELIEFS_HEADING}\n\n_None yet — need beliefs with conf≥${conf} and sources≥${src}${mode}. Currently ${beliefsCount} belief(s) in brain._\n`;
  }
  const items = top.map((b, i) =>
    `${i + 1}. [[${b.path}]] — conf=${b.confidence.toFixed(2)} sources=${b.sources_count} freshness=${b.freshness}`,
  );
  return `${TOP_BELIEFS_HEADING}\n\n${items.join('\n')}\n`;
}

// A line the generator itself could have emitted. Anything else found inside the
// Top Beliefs region is user content, and replacing it silently is data loss.
function isGeneratedLine(line) {
  const t = line.trim();
  if (t === '') return true;
  if (/^\d+\.\s+\[\[[^\]]+\]\]/.test(t)) return true;
  if (/^_None yet —/.test(t)) return true;
  return false;
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, filePath);
}

function writeTopBeliefs(personaPath, top, opts = {}) {
  let text = fs.existsSync(personaPath) ? fs.readFileSync(personaPath, 'utf-8') : '';
  const newSection = renderTopBeliefsSection(top, opts);
  const discarded = [];

  const headingRe = /^## Top Beliefs[ \t]*$/m;
  const match = text.match(headingRe);
  if (match) {
    const start = match.index;
    const bodyStart = start + match[0].length;
    const after = text.slice(bodyStart);
    // Stop at the next heading of ANY level. The generated section never contains a
    // heading, so everything from the next heading onward is user content — including
    // `###` subsections nested under Top Beliefs. Matching only `^## ` here is what
    // allowed the entire tail of Persona.md to be deleted whenever Top Beliefs
    // happened to be the last h2 section in the file.
    const nextHeadingMatch = after.match(/^#{1,6}[ \t]/m);
    const end = nextHeadingMatch ? bodyStart + nextHeadingMatch.index : text.length;
    for (const line of text.slice(bodyStart, end).split('\n')) {
      if (!isGeneratedLine(line)) discarded.push(line);
    }
    text = text.slice(0, start) + newSection + (nextHeadingMatch ? '\n' : '') + text.slice(end);
  } else {
    if (text && !text.endsWith('\n')) text += '\n';
    text += `\n${newSection}`;
  }

  writeFileAtomic(personaPath, text);
  return { discarded };
}

function computeDeltas(currentLinks, top) {
  const topPaths = new Set(top.map(t => t.path));
  const promoted = top.filter(t => !currentLinks.includes(t.path));
  const demoted = currentLinks.filter(l => !topPaths.has(l));
  return { promoted, demoted };
}

function run({ brain = null, dryRun = false, configOverride = null, logPath = null } = {}) {
  const brainRoot = brain || getBrainRoot();
  const personaPath = path.join(brainRoot, 'Persona.md');
  const config = configOverride || loadEvolutionConfig();

  const beliefs = findBeliefs(brainRoot);
  const { thresholds: effective, bootstrap } = effectiveThresholds(beliefs.length, config);
  const candidates = filterCandidates(beliefs, effective);
  const top = rankAndTake(candidates, effective.top_beliefs_n);
  const currentLinks = readCurrentTopBeliefs(personaPath);
  const { promoted, demoted } = computeDeltas(currentLinks, top);

  const willWrite = !dryRun && config.auto_promote && fs.existsSync(personaPath);

  const warnings = [];

  if (willWrite) {
    const { discarded } = writeTopBeliefs(personaPath, top, {
      bootstrap,
      beliefsCount: beliefs.length,
      thresholds: effective,
    });
    if (discarded.length) {
      warnings.push(
        `Persona.md "## Top Beliefs": replaced ${discarded.length} line(s) of non-generated content. ` +
        `Move hand-written notes into their own heading. First discarded line: ${JSON.stringify(discarded[0])}`,
      );
    }

    const logOpts = logPath ? { logPath } : {};
    const tag = bootstrap ? ' [bootstrap]' : '';
    for (const p of promoted) {
      evolutionLog.appendEvent(
        'PROMOTE',
        `${p.path} → Persona.Top conf=${p.confidence.toFixed(2)} sources=${p.sources_count}${tag}`,
        logOpts,
      );
    }
    for (const d of demoted) {
      evolutionLog.appendEvent(
        'DEMOTE',
        `${d} ← Persona.Top reason=below_threshold${tag}`,
        logOpts,
      );
    }
  }

  return {
    top,
    promoted,
    demoted,
    beliefsCount: beliefs.length,
    candidatesCount: candidates.length,
    wrote: willWrite,
    bootstrap,
    effectiveThresholds: effective,
    warnings,
  };
}

module.exports = {
  findBeliefs,
  filterCandidates,
  score,
  rankAndTake,
  readCurrentTopBeliefs,
  renderTopBeliefsSection,
  writeTopBeliefs,
  isGeneratedLine,
  computeDeltas,
  effectiveThresholds,
  run,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const result = run({ dryRun });
  process.stdout.write(`Beliefs: ${result.beliefsCount}\n`);
  process.stdout.write(`Mode: ${result.bootstrap ? 'bootstrap (relaxed thresholds)' : 'normal'}\n`);
  process.stdout.write(
    `Thresholds: conf>=${result.effectiveThresholds.promotion_confidence} sources>=${result.effectiveThresholds.promotion_sources}\n`,
  );
  process.stdout.write(`Above threshold: ${result.candidatesCount}\n`);
  process.stdout.write(`Top: ${result.top.length}\n`);
  process.stdout.write(`Promoted: ${result.promoted.length}\n`);
  process.stdout.write(`Demoted: ${result.demoted.length}\n`);
  for (const w of result.warnings) process.stdout.write(`WARNING: ${w}\n`);
  if (dryRun) process.stdout.write('(dry run — no changes written)\n');
}
