'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameoGroups, GROUPS_KEY } = require('../lib/frameo-groups');
const A = 'ab'.repeat(32), B = 'cd'.repeat(32);

function fixture(initial = []) {
  const writes = [];
  const settings = {
    get(key) { assert.equal(key, GROUPS_KEY); return { version: 1, groups: initial }; },
    async set(key, data) { assert.equal(key, GROUPS_KEY); writes.push(structuredClone(data.groups)); },
  };
  const groups = new FrameoGroups({ homey: { settings }, getDevices: () => [A, B].map(id => ({ getData: () => ({ id }) })) });
  return { groups, writes };
}

test('duplicate group names are rejected after case, spacing, Unicode and public display normalisation', async () => {
  const { groups, writes } = fixture();
  const { group } = await groups.save({ name: 'Côté Famille', frameIds: [A] });
  for (const name of ['  côté   FAMILLE ', 'Côté\u00a0Famille', 'Co\u0302te\u0301 Famille', 'Côté Ｆamille', 'Côté Fa\u0000mille']) {
    await assert.rejects(groups.save({ name, frameIds: [B] }), { code: 'GROUP_DUPLICATE' });
  }
  assert.deepEqual(writes, [[group]]);
  const updated = await groups.save({ id: group.id, name: 'CÔTÉ FAMILLE', frameIds: [B] });
  assert.equal(updated.group.id, group.id);
  assert.deepEqual(updated.group.frameIds, [B]);
  const { group: other } = await groups.save({ name: 'Maison', frameIds: [A] });
  await assert.rejects(groups.save({ id: other.id, name: 'côté famille', frameIds: [B] }), { code: 'GROUP_DUPLICATE' });
  assert.deepEqual(await groups.get(other.id), other);
  assert.equal(writes.length, 3);
});

test('simultaneous saves can only create one group under the same normalised name', async () => {
  const { groups, writes } = fixture();
  const results = await Promise.allSettled([groups.save({ name: 'Maison', frameIds: [A] }), groups.save({ name: 'maison', frameIds: [B] })]);
  assert.deepEqual(results.map(item => item.status), ['fulfilled', 'rejected']);
  assert.equal(results[1].reason.code, 'GROUP_DUPLICATE');
  assert.deepEqual(writes, [[results[0].value.group]]);
});

test('legacy homonyms remain separately addressable by ID until the user renames one', async () => {
  const a = { id: '00000000-0000-4000-8000-000000000001', name: 'Famille', frameIds: [A] };
  const b = { id: '00000000-0000-4000-8000-000000000002', name: 'Famille', frameIds: [B] };
  const { groups, writes } = fixture([a, b]);
  assert.deepEqual(await groups.list(), { groups: [a, b] });
  assert.deepEqual(await groups.get(b.id), b);
  await assert.rejects(groups.save({ ...a, frameIds: [A, B] }), { code: 'GROUP_DUPLICATE' });
  const renamed = { ...b, name: 'Autre famille' };
  await groups.save(renamed);
  assert.deepEqual(writes, [[a, renamed]]);
  assert.deepEqual(await groups.get(a.id), a);
});
