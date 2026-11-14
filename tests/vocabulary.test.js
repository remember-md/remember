'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  loadVocabulary,
  normalizeAgainstVocabulary,
  buildVocabulary,
  renderVocabulary,
} = require('../scripts/vocabulary');

function tmpBrain() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'remember-vocab-'));
}

// --- loadVocabulary ---

test('loadVocabulary: absent file → empty sets/map', () => {
  const brain = tmpBrain();
  const v = loadVocabulary(brain);
  assert.equal(v.types.size, 0);
  assert.equal(v.tags.size, 0);
  assert.equal(v.aliases.size, 0);
});

test('loadVocabulary: parses sections + aliases, lowercased', () => {
  const brain = tmpBrain();
  fs.mkdirSync(path.join(brain, 'Meta'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'Meta', 'vocabulary.md'),
    '# Vocabulary\n\n## Types\n- note\n- Meeting\n\n## Tags\n- impact3\n\n## Aliases\n- related_to → relates_to\n- machineLearning -> machine-learning\n');
  const v = loadVocabulary(brain);
  assert.ok(v.types.has('note'));
  assert.ok(v.types.has('meeting')); // lowercased
  assert.ok(v.tags.has('impact3'));
  assert.equal(v.aliases.get('related_to'), 'relates_to');
  assert.equal(v.aliases.get('machinelearning'), 'machine-learning');
});

// --- normalizeAgainstVocabulary ---

test('normalize: alias maps type + tag to canonical', () => {
  const vocab = {
    types: new Set(['note']),
    tags: new Set(['relates-to', 'machine-learning']),
    aliases: new Map([['related_to', 'relates-to'], ['machinelearning', 'machine-learning']]),
  };
  const r = normalizeAgainstVocabulary({ type: 'note', tags: ['related_to', 'machineLearning'] }, vocab);
  assert.deepEqual(r.meta.tags, ['relates-to', 'machine-learning']);
  assert.ok(r.changes.length >= 1);
  assert.equal(r.unknownTags.length, 0);
});

test('normalize: unknown tag kept + flagged (vocab non-empty)', () => {
  const vocab = { types: new Set(['note']), tags: new Set(['impact3']), aliases: new Map() };
  const r = normalizeAgainstVocabulary({ type: 'note', tags: ['impact3', 'brand-new'] }, vocab);
  assert.ok(r.meta.tags.includes('brand-new')); // kept
  assert.deepEqual(r.unknownTags, ['brand-new']); // flagged
});

test('normalize: empty vocab → no changes, no unknowns (no-op)', () => {
  const vocab = { types: new Set(), tags: new Set(), aliases: new Map() };
  const r = normalizeAgainstVocabulary({ type: 'note', tags: ['anything'] }, vocab);
  assert.equal(r.changes.length, 0);
  assert.equal(r.unknownTypes.length, 0);
  assert.equal(r.unknownTags.length, 0);
});

// --- buildVocabulary / renderVocabulary ---

test('buildVocabulary: tallies type + tags from frontmatter, skips Meta/Archive', () => {
  const brain = tmpBrain();
  fs.mkdirSync(path.join(brain, 'Notes'), { recursive: true });
  fs.mkdirSync(path.join(brain, 'Archive'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'Notes', 'a.md'),
    '---\ntype: note\ntags: [impact3, gtm]\n---\n# A\n');
  fs.writeFileSync(path.join(brain, 'Notes', 'b.md'),
    '---\ntype: note\ntags: [impact3]\n---\n# B\n');
  fs.writeFileSync(path.join(brain, 'Archive', 'old.md'),
    '---\ntype: meeting\ntags: [ignored]\n---\n# Old\n');

  const v = buildVocabulary(brain);
  assert.equal(v.types.get('note'), 2);
  assert.equal(v.types.has('meeting'), false); // Archive skipped
  assert.equal(v.tags.get('impact3'), 2);
  assert.equal(v.tags.get('gtm'), 1);
});

test('renderVocabulary: round-trips through loadVocabulary', () => {
  const brain = tmpBrain();
  fs.mkdirSync(path.join(brain, 'Meta'), { recursive: true });
  const md = renderVocabulary({ types: new Map([['note', 3]]), tags: new Map([['gtm', 1], ['impact3', 2]]) });
  fs.writeFileSync(path.join(brain, 'Meta', 'vocabulary.md'), md);
  const v = loadVocabulary(brain);
  assert.ok(v.types.has('note'));
  assert.ok(v.tags.has('gtm') && v.tags.has('impact3'));
});
