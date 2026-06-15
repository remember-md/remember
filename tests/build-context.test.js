'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const bc = require('../scripts/build-context');

const plugin = [{ name: 'Capture Rules', content: 'default capture' },
                { name: 'Routing', content: 'default routing' }];

test('same-named user section APPENDS to the default', () => {
  const user = [{ name: 'Capture Rules', content: 'also capture meetings' }];
  const { merged } = bc.mergeSections(plugin, user);
  const cr = merged.find((s) => s.name === 'Capture Rules');
  assert.equal(cr.source, 'append');
  assert.match(cr.content, /default capture/);
  assert.match(cr.content, /also capture meetings/);
});

test('Override: <Name> REPLACES the default', () => {
  const user = [{ name: 'Override: Routing', content: 'my routing wins' }];
  const { merged } = bc.mergeSections(plugin, user);
  const r = merged.find((s) => s.name === 'Routing');
  assert.equal(r.source, 'override');
  assert.equal(r.content, 'my routing wins');
});

test('a user section with no matching default becomes an extra', () => {
  const user = [{ name: 'Custom Types', content: 'Briefs → Projects/x/briefs/' }];
  const { extraUser } = bc.mergeSections(plugin, user);
  assert.equal(extraUser.length, 1);
  assert.equal(extraUser[0].name, 'Custom Types');
});
