'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameoGallery } = require('../lib/frameo-gallery');
const fr = require('../locales/fr.json');
const PEER = 'ab'.repeat(32), ID = '9223372036854775807';
function fixture({ mode = 'manage', mayView = true, mayManage = true, count = 30 } = {}) {
  let now = 1000;
  const calls = [];
  const items = Array.from({ length: count }, (_, index) => ({ mediaId: (9223372036854775807n - BigInt(index)).toString(),
    type: 'photo', visible: true, captureDate: null, receiveDate: new Date(1700000000000 - index * 1000).toISOString() }));
  const device = { lastInfo: { mayView, mayManage }, getData: () => ({ id: PEER }), getName: () => 'Cadre famille',
    getSetting: () => 'Homey du salon', accessMode: () => mode,
    publicStatus() { return { info: this.lastInfo }; },
    async refreshInfo() { calls.push('info'); return this.lastInfo; },
    async setAccessMode(value) { mode = value; },
  };
  const app = { activeTransfer: false, transferQueue: [], permissionTask: null,
    homey: { __: key => key.split('.').reduce((value, field) => value?.[field], fr) || key },
    async waitUntilReady() {}, getDevices: () => [device], getDevice(id) { assert.equal(id, PEER); return device; },
    engine: { async listMedia() { calls.push('list'); return structuredClone(items); },
      async previewMedia(peer, id) { calls.push(['preview', peer, id]); return { mime: 'image/png', data: 'iVBORw0KGgo=', bytes: 8, width: 1, height: 1 }; },
      async deleteMedia(peer, id) { calls.push(['delete', peer, id]); return { mediaId: id, deleted: true }; } },
  };
  const gallery = new FrameoGallery(app, { now: () => now, ttl: 5000 });
  return { gallery, app, device, calls, items, advance(ms) { now += ms; } };
}

test('gallery mode is explicit and permission checks never request a popup or read media', async () => {
  const f = fixture({ mode: 'send' });
  assert.equal(f.gallery.frames().frames[0].mode, 'send');
  await assert.rejects(f.gallery.list({ id: PEER }), { code: 'ACCESS_MODE_SEND' });
  assert.deepEqual(f.calls, []);
  await f.gallery.setMode({ id: PEER, mode: 'manage' });
  await f.gallery.checkAccess({ id: PEER });
  assert.deepEqual(f.calls, ['info']);
  assert.equal(f.gallery.frames().frames[0].senderName, 'Homey du salon');
});

test('gallery pages contain at most 24 exact string IDs and reuse one bounded index', async () => {
  const f = fixture();
  const first = await f.gallery.list({ id: PEER });
  assert.equal(first.items.length, 24); assert.equal(first.items[0].id, ID); assert.equal(first.total, 30);
  const second = await f.gallery.list({ id: PEER, cursor: first.nextCursor });
  assert.equal(second.items.length, 6); assert.equal(second.nextCursor, null);
  assert.deepEqual(f.calls, ['info', 'list']);
  f.advance(5001);
  await assert.rejects(f.gallery.list({ id: PEER, cursor: first.nextCursor }), { code: 'GALLERY_STALE' });
});

test('send-only or revoked permissions cannot expose an index', async () => {
  const f = fixture({ mayView: false });
  await assert.rejects(f.gallery.list({ id: PEER }), { code: 'PERMISSION_REQUIRED' });
  assert.deepEqual(f.calls, ['info']); assert.equal(f.gallery.snapshots.size, 0);
});

test('delete requires current index, actual preview and explicit confirmation before touching frame media', async () => {
  const f = fixture(), page = await f.gallery.list({ id: PEER });
  await assert.rejects(f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision }), { code: 'GALLERY_INVALID_REQUEST' });
  await assert.rejects(f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' }), { code: 'PREVIEW_REQUIRED' });
  assert(!f.calls.some(call => Array.isArray(call) && call[0] === 'delete'));
  await f.gallery.preview({ id: PEER, mediaId: ID });
  const result = await f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' });
  assert.deepEqual(result, { mediaId: ID, deleted: true });
  assert.equal(f.calls.filter(call => Array.isArray(call) && call[0] === 'delete').length, 1);
  assert.equal(f.gallery.snapshots.size, 0);
  assert.deepEqual(await f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' }), result);
  assert.equal(f.calls.filter(call => Array.isArray(call) && call[0] === 'delete').length, 1, 'Repeated successful HTTP request must not repeat native delete');
});

test('read-only access permits viewing but blocks deletion even after a valid preview', async () => {
  const f = fixture({ mayManage: false }), page = await f.gallery.list({ id: PEER });
  await f.gallery.preview({ id: PEER, mediaId: ID });
  await assert.rejects(f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' }), { code: 'PERMISSION_REQUIRED' });
  assert(!f.calls.some(call => Array.isArray(call) && call[0] === 'delete'));
});

test('uncertain deletion is never repeated for the same snapshot and never leaks native diagnostics', async () => {
  const f = fixture(), page = await f.gallery.list({ id: PEER });
  await f.gallery.preview({ id: PEER, mediaId: ID });
  let deletes = 0;
  f.app.engine.deleteMedia = async () => { deletes++; throw Object.assign(Error('private native trace'), { code: 'DELETE_UNVERIFIED' }); };
  const request = { id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' };
  await assert.rejects(f.gallery.delete(request), error => { assert.equal(error.code, 'DELETE_UNVERIFIED'); assert(!error.message.includes('native')); return true; });
  await assert.rejects(f.gallery.delete(request), { code: 'DELETE_UNVERIFIED' }); assert.equal(deletes, 1);
});

test('a bounded video thumbnail is read-only and an expired snapshot must be refreshed', async () => {
  const f = fixture(); f.items[0].type = 'video';
  let previewed = 0;
  f.app.engine.previewMedia = async (peer, mediaId, options) => {
    assert.equal(peer, PEER); assert.equal(mediaId, ID);
    assert.deepEqual(options, { name: 'Homey du salon', includeCaption: true, videoThumbnail: true, encoding: 'jpeg' });
    previewed++;
    return { mime: 'image/jpeg', caption: 'Birthday' };
  };
  const page = await f.gallery.list({ id: PEER });
  assert.deepEqual(await f.gallery.preview({ id: PEER, mediaId: ID }), { mime: 'image/jpeg', caption: 'Birthday' });
  assert.equal(previewed, 1);
  await assert.rejects(f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' }), { code: 'MEDIA_TYPE_UNSUPPORTED' });
  assert(!f.calls.some(call => Array.isArray(call) && call[0] === 'delete'));
  f.advance(5001);
  await assert.rejects(f.gallery.delete({ id: PEER, mediaId: ID, revision: page.revision, confirmation: 'delete' }), { code: 'GALLERY_STALE' });
});

test('gallery reads yield to photo transfers and cannot silently switch a frame mode', async () => {
  const f = fixture(); f.app.activeTransfer = true;
  await assert.rejects(f.gallery.list({ id: PEER }), { code: 'BUSY' }); assert.deepEqual(f.calls, []);
  f.app.activeTransfer = false;
  await assert.rejects(f.gallery.setMode({ id: PEER, mode: 'invalid' }), { code: 'GALLERY_INVALID_REQUEST' });
  assert.equal(f.device.accessMode(), 'manage');
});

test('local view mode permits browsing while blocking all management paths even with a full frame grant', async () => {
  const f = fixture({ mode: 'send' });
  const { frame } = await f.gallery.setMode({ id: PEER, mode: 'view' });
  assert.equal(frame.mayView, true);
  assert.equal(frame.mayManage, false);
  const { revision } = await f.gallery.list({ id: PEER });
  const request = { id: PEER, mediaId: ID, revision };
  await f.gallery.preview(request);
  const readCalls = ['info', 'list', ['preview', PEER, ID]];
  assert.deepEqual(f.calls, readCalls);
  for (const action of [
    () => f.gallery.delete({ ...request, confirmation: 'delete' }),
    () => f.gallery.visibility({ ...request, visible: false, confirmation: 'visibility' }),
    () => f.gallery.visibility({ ...request, visible: true, confirmation: 'visibility' }),
    () => f.gallery.selectDisplayPhoto(request),
    () => f.gallery.display(request),
    () => f.gallery.displayPhoto(PEER, ID),
  ]) await assert.rejects(action(), { code: 'PERMISSION_REQUIRED' });
  assert.deepEqual(f.calls, readCalls);
  await f.gallery.setMode({ id: PEER, mode: 'manage' });
  assert.equal(f.gallery.frames().frames[0].mayManage, true);
  await assert.rejects(f.gallery.preview(request), { code: 'GALLERY_STALE' });
});

test('frame overview exposes pending counts without leaking inventory when view access is lost', async () => {
  const f = fixture({ mode: 'view' });
  const counts = { total: 30, photos: 26, videos: 4, visible: 26, hidden: 3, visibilityUnknown: 1 };
  const checkedAt = '2026-12-01T10:00:00.000Z';
  f.device.publicStatus = () => ({ info: f.device.lastInfo, pendingCount: 2, retryMinutes: 45, available: false,
    inventory: { checkedAt, counts, items: f.items } });
  const overview = () => f.gallery.frames().frames[0];
  assert.deepEqual(overview().inventory, { total: 30, photos: 26, videos: 4, visible: null, hidden: null, at: checkedAt });
  const first = await f.gallery.list({ id: PEER });
  f.device.lastInfo.mayView = false;
  assert.equal(overview().inventory, null);
  await assert.rejects(f.gallery.list({ id: PEER, cursor: first.nextCursor }), { code: 'PERMISSION_REQUIRED' });
  await assert.rejects(f.gallery.preview({ id: PEER, revision: first.revision, mediaId: ID }), { code: 'PERMISSION_REQUIRED' });
  f.device.lastInfo.mayView = true;
  await f.gallery.setMode({ id: PEER, mode: 'send' });
  const { inventory, available, retryMinutes, pendingCount, mayManage, mayView } = overview();
  assert.deepEqual([inventory, available, retryMinutes, pendingCount, mayManage, mayView], [null, false, 45, 2, false, false]);
  assert.deepEqual(f.calls, ['info', 'list']);
});

test('gallery cursors navigate in both directions and clamp to the last surviving page after a refresh', async () => {
  const f = fixture({ count: 49 });
  const list = options => f.gallery.list({ id: PEER, ...options });
  const last = await list({ requestPage: 2 });
  assert.deepEqual([last.pageIndex, last.items.length, last.nextCursor], [2, 1, null]);
  assert.equal(last.items[0].id, f.items[48].mediaId);
  const middle = await list({ cursor: last.previousCursor });
  assert.deepEqual([middle.pageIndex, middle.items.length, middle.items[0].id], [1, 24, f.items[24].mediaId]);
  const first = await list({ cursor: middle.previousCursor });
  assert.deepEqual([first.pageIndex, first.previousCursor, first.items.length], [0, null, 24]);
  assert.deepEqual(await list({ cursor: first.nextCursor }), middle);
  assert.deepEqual(await list({ cursor: middle.nextCursor }), last);
  assert.deepEqual(f.calls, ['info', 'list']);
  f.items.pop();
  const refreshed = await list({ requestPage: 2 });
  assert.deepEqual([refreshed.pageIndex, refreshed.items.length, refreshed.nextCursor], [1, 24, null]);
  await assert.rejects(list({ cursor: last.previousCursor }), { code: 'GALLERY_STALE' });
  const empty = await list({ requestPage: 100, type: 'video' });
  assert.deepEqual([empty.total, empty.pageIndex, empty.previousCursor, empty.nextCursor, empty.items], [0, 0, null, null, []]);
});

test('invalid page requests never read a frame or replace a valid snapshot', async () => {
  const f = fixture();
  const { nextCursor } = await f.gallery.list({ id: PEER });
  for (const options of [{ requestPage: 0, cursor: nextCursor }, ...[-1, 0.5, '1', 2 ** 53].map(requestPage => ({ requestPage }))]) {
    await assert.rejects(f.gallery.list({ id: PEER, ...options }), { code: 'GALLERY_INVALID_REQUEST' });
  }
  assert.equal((await f.gallery.list({ id: PEER, cursor: nextCursor })).pageIndex, 1);
  assert.deepEqual(f.calls, ['info', 'list']);
});
