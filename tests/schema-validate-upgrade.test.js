'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const schema = require('../scripts/schema');

function freshBrain() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remember-validate-'));
  for (const sub of ['Notes', 'People', 'Areas', 'Journal', 'Projects', 'Inbox']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  return root;
}

function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf-8');
}

// --- inferExpectedSchema ---

test('inferExpectedSchema: Notes/<x>.md → world-fact defaults', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(path.join(brain, 'Notes', 'foo.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'l2-typed');
  assert.equal(expected.requiredFields.includes('type'), true);
  assert.equal(expected.requiredFields.includes('freshness'), true);
  assert.equal(expected.defaultType, schema.TYPES.WORLD_FACT);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: People/<x>.md → observation', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(path.join(brain, 'People', 'maria.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'l2-typed');
  assert.equal(expected.defaultType, schema.TYPES.OBSERVATION);
  assert.ok(expected.requiredFields.includes('last_consolidated'));
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: Projects/<x>/<x>.md → observation', () => {
  const brain = freshBrain();
  const projDir = path.join(brain, 'Projects', 'dollie');
  fs.mkdirSync(projDir, { recursive: true });
  const expected = schema.inferExpectedSchema(path.join(projDir, 'dollie.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'l2-typed');
  assert.equal(expected.defaultType, schema.TYPES.OBSERVATION);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: Projects/<x>/decisions/foo.md → world-fact', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(
    path.join(brain, 'Projects', 'dollie', 'decisions', 'foo.md'),
    { brainRoot: brain },
  );
  assert.equal(expected.kind, 'l2-typed');
  assert.equal(expected.defaultType, schema.TYPES.WORLD_FACT);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: Journal/<date>.md → experience', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(path.join(brain, 'Journal', '2026-05-04.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'l2-typed');
  assert.equal(expected.defaultType, schema.TYPES.EXPERIENCE);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: Persona.md → persona-sections', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(path.join(brain, 'Persona.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'persona-sections');
  assert.deepEqual(expected.requiredSections, ['Mission', 'Directives', 'Top Beliefs', 'Evidence Log']);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: Inbox/<x>.md → passthrough', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema(path.join(brain, 'Inbox', 'random.md'), { brainRoot: brain });
  assert.equal(expected.kind, 'passthrough');
  fs.rmSync(brain, { recursive: true, force: true });
});

test('inferExpectedSchema: file outside brain → passthrough', () => {
  const brain = freshBrain();
  const expected = schema.inferExpectedSchema('/tmp/random.md', { brainRoot: brain });
  assert.equal(expected.kind, 'passthrough');
  fs.rmSync(brain, { recursive: true, force: true });
});

// --- validateAndUpgrade ---

test('validateAndUpgrade: adds missing schema fields to Notes file', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Notes', 'something.md');
  writeFile(file, '---\ncreated: 2026-05-04\n---\n\n# Something\n\nbody\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain, today: '2026-05-04' });

  assert.equal(result.changed, true);
  assert.ok(result.addedFields.includes('type'));
  assert.ok(result.addedFields.includes('freshness'));
  assert.ok(result.addedFields.includes('sources_count'));

  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^type: world-fact$/m);
  assert.match(after, /^freshness: stable$/m);
  assert.match(after, /^sources_count: 1$/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: idempotent — no changes if already valid', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Notes', 'foo.md');
  writeFile(
    file,
    '---\ncreated: 2026-05-04\ntype: world-fact\nfreshness: stable\nsources_count: 1\nevidence: []\n---\n\n# foo\n',
  );

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, false);
  assert.deepEqual(result.addedFields, []);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: belief without confidence gets default + warning', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Notes', 'pref.md');
  writeFile(file, '---\ntype: belief\nfreshness: stable\nsources_count: 1\n---\n\n# pref\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, true);
  assert.ok(result.addedFields.includes('confidence'));
  assert.ok(result.warnings.some(w => w.toLowerCase().includes('confidence')));

  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^confidence: 0\.5$/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: People file gets observation defaults', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'People', 'maria.md');
  writeFile(file, '---\ncreated: 2026-05-04\n---\n\n# Maria\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain, today: '2026-05-04' });
  assert.equal(result.changed, true);

  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^type: observation$/m);
  assert.match(after, /^last_consolidated: 2026-05-04$/m);
  assert.match(after, /^sources_count: 1$/m);
  assert.match(after, /^freshness: stable$/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: Journal date file gets experience type', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Journal', '2026-05-04.md');
  writeFile(file, '# 2026-05-04\n\nstuff\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, true);
  assert.ok(result.addedFields.includes('type'));

  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^type: experience$/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: Persona missing section gets placeholder appended', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Persona.md');
  writeFile(
    file,
    '---\ntags: [persona]\n---\n\n# Persona\n\n## Mission\n- name: Gabi\n\n## Directives\n- some\n\n## Evidence Log\n- entry\n',
  );

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, true);
  assert.deepEqual(result.addedSections.sort(), ['Top Beliefs']);

  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^## Top Beliefs\b/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: Persona with all sections present is no-op', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Persona.md');
  writeFile(
    file,
    '# Persona\n\n## Mission\n- x\n\n## Directives\n- y\n\n## Top Beliefs\n- a\n\n## Evidence Log\n- b\n',
  );

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, false);
  assert.deepEqual(result.addedSections, []);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: Persona with legacy Disposition section is preserved (no-op)', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Persona.md');
  writeFile(
    file,
    '# Persona\n\n## Mission\n- x\n\n## Directives\n- y\n\n## Disposition\n- terseness: 5\n\n## Top Beliefs\n- a\n\n## Evidence Log\n- b\n',
  );

  // Legacy Disposition section should not be removed by upgrade — user keeps what they wrote.
  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, false);
  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^## Disposition\b/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: file outside brain is no-op', () => {
  const brain = freshBrain();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'remember-outside-'));
  const file = path.join(out, 'random.md');
  writeFile(file, '# random\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, false);

  fs.rmSync(brain, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
});

test('validateAndUpgrade: Inbox file is passthrough', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Inbox', 'random.md');
  writeFile(file, '# random\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, false);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: missing file returns changed=false, no throw', () => {
  const brain = freshBrain();
  const result = schema.validateAndUpgrade(path.join(brain, 'Notes', 'nope.md'), { brainRoot: brain });
  assert.equal(result.changed, false);
  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: file without frontmatter gets full block', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Notes', 'bare.md');
  writeFile(file, '# Bare note\n\nbody only\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });
  assert.equal(result.changed, true);
  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /^---\n/);
  assert.match(after, /^type: world-fact$/m);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade rewrites a meeting file with a misused type', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Projects/impact3/Meetings/2026-06-09-l10.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '---\ntype: ai-l10\ntags: [meeting, impact3]\n---\n\nNotes.\n');

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-14' });

  assert.equal(result.changed, true);
  const after = fs.readFileSync(f, 'utf-8');
  assert.match(after, /type: experience/);
  assert.match(after, /kind: meeting/);
  assert.match(after, /ai-l10/);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: unknown kind produces a soft warning, changed/validity unaffected', () => {
  const brain = freshBrain();
  const file = path.join(brain, 'Notes', 'custom-kind.md');
  writeFile(file, '---\ntype: world-fact\nfreshness: stable\nsources_count: 1\nkind: custom-widget\n---\n\n# Custom\n');

  const result = schema.validateAndUpgrade(file, { brainRoot: brain });

  // The file is already valid — no field additions needed, so changed is false.
  assert.equal(result.changed, false);
  assert.ok(result.warnings.some(w => w.includes('custom-widget')));
  // The kind value is NOT modified.
  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /kind: custom-widget/);

  fs.rmSync(brain, { recursive: true, force: true });
});

test('parseFmMeta: parses a YAML block-sequence list', () => {
  const fm = 'type: ai-l10\ntags:\n  - meeting\n  - impact3\ncreated: 2026-06-09';
  const meta = schema.parseFmMeta(fm);
  assert.deepEqual(meta.tags, ['meeting', 'impact3']);
  assert.equal(meta.type, 'ai-l10');
  assert.equal(meta.created, '2026-06-09');
});

test('validateAndUpgrade rewrites a meeting file with BLOCK-list tags + misused type (no orphan lines)', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Projects/impact3/Meetings/2026-06-09-l10-block.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '---\ntype: ai-l10\ntags:\n  - meeting\n  - impact3\n---\nNotes.\n');

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-14' });

  assert.equal(result.changed, true);
  const after = fs.readFileSync(f, 'utf-8');

  assert.match(after, /type: experience/);
  assert.match(after, /kind: meeting/);
  // Both original tags survive, misused type preserved as a tag.
  assert.match(after, /meeting/);
  assert.match(after, /impact3/);
  assert.match(after, /ai-l10/);

  // No orphan continuation line: there must be no dangling block-item left
  // hanging after the `tags:` line was rewritten. Verify by re-parsing — the
  // frontmatter must still be structurally valid and tags fully recovered.
  const fmText = after.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
  const reparsed = schema.parseFmMeta(fmText);
  assert.deepEqual(reparsed.tags, ['meeting', 'impact3', 'ai-l10']);
  assert.equal(reparsed.type, 'experience');
  assert.equal(reparsed.kind, 'meeting');

  fs.rmSync(brain, { recursive: true, force: true });
});

// --- fail-safe on unparseable frontmatter (backfill safety) ---

test('validateAndUpgrade: inline-comment flow-list is left UNCHANGED + warns (fail-safe)', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Projects/impact3/Meetings/commented.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const original = '---\ntype: ai-l10\ntags: [meeting, impact3]  # internal note\n---\nNotes.\n';
  fs.writeFileSync(f, original);

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-15' });

  // File must be byte-for-byte untouched (no corruption), and a loud warning raised.
  assert.equal(result.changed, false);
  assert.equal(fs.readFileSync(f, 'utf-8'), original);
  assert.ok(result.warnings.some(w => w.includes('not safely parseable')));

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: quoted-comma flow-list is left UNCHANGED + warns (fail-safe)', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Projects/impact3/Meetings/quoted-comma.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const original = '---\ntype: ai-l10\ntags: ["a, b", c]\n---\nNotes.\n';
  fs.writeFileSync(f, original);

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-15' });

  assert.equal(result.changed, false);
  assert.equal(fs.readFileSync(f, 'utf-8'), original);
  assert.ok(result.warnings.some(w => w.includes('not safely parseable')));

  fs.rmSync(brain, { recursive: true, force: true });
});

// --- empty frontmatter block ---

test('validateAndUpgrade: empty frontmatter block gets fields added inside it (no orphan ---)', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Notes', 'empty-fm.md');
  writeFile(f, '---\n---\n\nBody text.\n');

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-15' });

  assert.equal(result.changed, true);
  const after = fs.readFileSync(f, 'utf-8');

  // Fields added inside the block, not prepended as a second block.
  assert.match(after, /^type: world-fact$/m);
  // Exactly one opening + one closing fence (no orphan `---` stranded in body).
  assert.equal((after.match(/^---$/mg) || []).length, 2);
  // Body preserved.
  assert.match(after, /Body text\./);
  // Re-parseable.
  const fmText = after.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
  assert.equal(schema.parseFmMeta(fmText).type, 'world-fact');

  fs.rmSync(brain, { recursive: true, force: true });
});

// --- churn-free flow re-emit ---

test('validateAndUpgrade: unquoted flow-list re-emits unquoted [a, b, c] (no churn)', () => {
  const brain = freshBrain();
  const f = path.join(brain, 'Projects/impact3/Meetings/flow-churn.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '---\ntype: ai-l10\ntags: [meeting, impact3]\n---\nNotes.\n');

  const result = schema.validateAndUpgrade(f, { brainRoot: brain, today: '2026-06-15' });

  assert.equal(result.changed, true);
  const after = fs.readFileSync(f, 'utf-8');

  // Clean unquoted flow list with space after comma — no JSON-quoting churn.
  assert.match(after, /^tags: \[meeting, impact3, ai-l10\]$/m);
  // Sanity: must NOT have re-quoted the items.
  assert.doesNotMatch(after, /tags: \["meeting"/);

  fs.rmSync(brain, { recursive: true, force: true });
});

// --- Step 1b: vocabulary normalization on write ---

test('validateAndUpgrade: canonicalizes a tag alias when vocabulary present', () => {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'remember-vw-'));
  fs.mkdirSync(path.join(brain, 'Notes'), { recursive: true });
  fs.mkdirSync(path.join(brain, 'Meta'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'Meta', 'vocabulary.md'),
    '## Types\n- world-fact\n\n## Tags\n- relates-to\n\n## Aliases\n- related_to → relates-to\n');
  const file = path.join(brain, 'Notes', 'x.md');
  fs.writeFileSync(file, '---\ntype: world-fact\ntags: [related_to]\nfreshness: stable\nsources_count: 1\n---\n# X\n');

  const res = schema.validateAndUpgrade(file, { brainRoot: brain, today: '2026-06-23' });
  const after = fs.readFileSync(file, 'utf-8');
  assert.match(after, /relates-to/);
  assert.doesNotMatch(after, /related_to/);
  assert.ok(res.warnings.some((w) => /normalized tags/.test(w)));

  fs.rmSync(brain, { recursive: true, force: true });
});

test('validateAndUpgrade: no vocabulary file → frontmatter unchanged', () => {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'remember-vw-'));
  fs.mkdirSync(path.join(brain, 'Notes'), { recursive: true });
  const file = path.join(brain, 'Notes', 'y.md');
  const original = '---\ntype: world-fact\ntags: [related_to]\nfreshness: stable\nsources_count: 1\n---\n# Y\n';
  fs.writeFileSync(file, original);

  schema.validateAndUpgrade(file, { brainRoot: brain, today: '2026-06-23' });
  assert.equal(fs.readFileSync(file, 'utf-8'), original); // byte-identical

  fs.rmSync(brain, { recursive: true, force: true });
});
