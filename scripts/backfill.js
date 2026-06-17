#!/usr/bin/env node
'use strict';

// Backfill: run validateAndUpgrade across a real brain to retro-fix legacy
// frontmatter (type/kind collision, missing folder-derived fields).
//
//   node scripts/backfill.js                 # dry-run (DEFAULT, no writes)
//   node scripts/backfill.js --apply         # write changes in place
//   node scripts/backfill.js --brain <path>  # brain root (default: $REMEMBER_BRAIN_PATH or ~/second-brain)
//
// Dry-run never touches the real vault: it mirrors each file into a temp dir
// (preserving the relative path so folder-inference resolves) and validates
// the copy. Files the validator would SKIP (fail-safe: unparseable frontmatter)
// are reported separately and never written.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const schema = require('./schema');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const brainArgIdx = args.indexOf('--brain');
const BRAIN = path.resolve(
  brainArgIdx !== -1 ? args[brainArgIdx + 1]
  : process.env.REMEMBER_BRAIN_PATH || path.join(os.homedir(), 'second-brain'),
);
const TODAY = new Date().toISOString().slice(0, 10);

// --- exclusions: nested code repos (workspace.yaml) + .gitignore dirs + .git/node_modules ---
function readExcludePrefixes(brain) {
  const prefixes = new Set();
  // workspace.yaml: `    path: Projects/<...>`
  try {
    const wy = fs.readFileSync(path.join(brain, 'workspace.yaml'), 'utf-8');
    for (const m of wy.matchAll(/^\s*path:\s*(\S+)\s*$/gm)) prefixes.add(m[1].replace(/\/+$/, ''));
  } catch { /* no workspace.yaml */ }
  // .gitignore: directory entries pointing into Projects/
  try {
    const gi = fs.readFileSync(path.join(brain, '.gitignore'), 'utf-8');
    for (const line of gi.split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#') && t.includes('/') && !t.startsWith('!')) prefixes.add(t.replace(/\/+$/, ''));
    }
  } catch { /* no .gitignore */ }
  return [...prefixes];
}

const EXCLUDE_PREFIXES = readExcludePrefixes(BRAIN);
const HARD_SKIP_DIRS = new Set(['.git', 'node_modules', '.remember', '.obsidian']);

function isExcluded(relPath) {
  if (relPath.split(path.sep).some((seg) => HARD_SKIP_DIRS.has(seg))) return true;
  return EXCLUDE_PREFIXES.some((p) => relPath === p || relPath.startsWith(p + path.sep));
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(BRAIN, abs);
    if (isExcluded(rel)) continue;
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(abs);
  }
  return out;
}

// Dry-run a single file via temp mirror; returns {status, result, before, after}
let TMP_ROOT = null;
function dryRunFile(absPath) {
  const rel = path.relative(BRAIN, absPath);
  const before = fs.readFileSync(absPath, 'utf-8');
  const tempFile = path.join(TMP_ROOT, rel);
  fs.mkdirSync(path.dirname(tempFile), { recursive: true });
  fs.writeFileSync(tempFile, before, 'utf-8');
  const result = schema.validateAndUpgrade(tempFile, { brainRoot: TMP_ROOT, today: TODAY });
  const after = fs.readFileSync(tempFile, 'utf-8');
  const skipped = (result.warnings || []).some((w) => /skipped auto-normalization/i.test(w));
  const status = skipped ? 'skipped' : (after !== before ? 'changed' : 'nochange');
  return { rel, status, result, before, after };
}

function fmOf(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : '(no frontmatter)';
}

function main() {
  if (!fs.existsSync(BRAIN)) {
    console.error(`Brain not found at ${BRAIN}`);
    process.exit(1);
  }
  const files = walk(BRAIN);
  console.log(`Brain: ${BRAIN}`);
  console.log(`Mode: ${APPLY ? 'APPLY (writing in place)' : 'DRY-RUN (no writes)'}`);
  console.log(`Excluded prefixes: ${EXCLUDE_PREFIXES.join(', ') || '(none)'}`);
  console.log(`Markdown files scanned: ${files.length}\n`);

  const changed = [];
  const skipped = [];

  if (APPLY) {
    for (const f of files) {
      const before = fs.readFileSync(f, 'utf-8');
      const result = schema.validateAndUpgrade(f, { brainRoot: BRAIN, today: TODAY });
      const after = fs.readFileSync(f, 'utf-8');
      const wasSkipped = (result.warnings || []).some((w) => /skipped auto-normalization/i.test(w));
      if (wasSkipped) skipped.push({ rel: path.relative(BRAIN, f), result });
      else if (after !== before) changed.push({ rel: path.relative(BRAIN, f), result });
    }
  } else {
    TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'remember-backfill-'));
    try {
      for (const f of files) {
        const r = dryRunFile(f);
        if (r.status === 'skipped') skipped.push(r);
        else if (r.status === 'changed') changed.push(r);
      }
    } finally {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    }
  }

  console.log(`=== SUMMARY ===`);
  console.log(`Would change: ${changed.length}`);
  console.log(`Fail-safe SKIPPED (unparseable — left untouched): ${skipped.length}`);
  console.log(`No change: ${files.length - changed.length - skipped.length}\n`);

  if (skipped.length) {
    console.log(`=== SKIPPED (need manual review) ===`);
    for (const s of skipped) console.log(`  ${s.rel}`);
    console.log('');
  }

  // Breakdown of changed files by what changed
  const typeFix = changed.filter((c) => c.before !== undefined && /type:/.test(fmOf(c.before)) && !/type:\s*(world-fact|belief|observation|experience)/.test(fmOf(c.before)));
  console.log(`=== CHANGED — breakdown ===`);
  console.log(`  with a type: collision fix (non-epistemic type rewritten): ${APPLY ? 'n/a in apply mode' : typeFix.length}`);
  console.log(`  total files touched: ${changed.length}\n`);

  // Sample diffs (dry-run only)
  if (!APPLY && changed.length) {
    console.log(`=== SAMPLE BEFORE/AFTER (first ${Math.min(5, changed.length)}) ===`);
    for (const c of changed.slice(0, 5)) {
      console.log(`\n--- ${c.rel} ---`);
      console.log(`BEFORE fm:\n${fmOf(c.before)}`);
      console.log(`AFTER fm:\n${fmOf(c.after)}`);
      if (c.result.warnings && c.result.warnings.length) console.log(`warnings: ${c.result.warnings.join('; ')}`);
    }
  }

  if (changed.length) {
    console.log(`\n=== ALL CHANGED FILES ===`);
    for (const c of changed) console.log(`  ${c.rel}`);
  }
}

main();
