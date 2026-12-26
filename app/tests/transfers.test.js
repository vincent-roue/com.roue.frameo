'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { FrameoGroups, GROUPS_KEY } = require('../lib/frameo-groups');
const { FrameoTransfers } = require('../lib/frameo-transfers');
const { TransferJournal, JOURNAL_KEY } = require('../lib/transfer-journal');
const A = 'ab'.repeat(32), B = 'bc'.repeat(32), C = 'cd'.repeat(32);
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(t, options = {}) {
  const saved = options.saved || new Map(), events = [], calls = [], logs = [];
  let devices;
  const app = { stopping: false, log: value => logs.push(value), getDevices: () => devices,
    homey: { settings: { get: key => saved.get(key), async set(key, value) { if (options.onSave) await options.onSave(key, value); saved.set(key, clone(value)); } },
      __: (key, tokens) => key + (tokens ? JSON.stringify(tokens) : '') },
    engine: {
      async prepareUrl(value) { calls.push(['prepare', 'url']); if (options.prepare) await options.prepare(value); return {}; },
      async prepareImage(image) { calls.push(['prepare', 'image']); await image.getStream(); return {}; },
      async prepareBase64(data) { calls.push(['prepare', 'base64']); if (options.prepare) await options.prepare(data); return {}; },
      async preparedSize() { return options.size || 32; },
      async disposePrepared() { calls.push(['dispose']); },
    },
    photoReceived: { async trigger(device, tokens) { events.push(['received', device.getData().id, tokens]); if (options.trigger) await options.trigger(); } },
    photoFailed: { async trigger(device, tokens) { events.push(['failed', device.getData().id, tokens]); } },
    photoCancelled: { async trigger(device, tokens) { events.push(['cancelled', device.getData().id, tokens]); } },
  };
  devices = [A, B, C].map((id, index) => ({ stopped: false, operation: null, getData: () => ({ id }), getName: () => ['Salon', 'Cuisine', 'Bureau'][index],
    async sendPrepared(handle, details) { calls.push(['send', id, handle, details]);
      return options.send ? options.send(id, details) : { confirmed: true, at: '2026-11-03T12:00:00Z', mediaId: '9223372036854775807' }; } }));
  app.groups = new FrameoGroups(app); app.transfers = new FrameoTransfers(app, { flowTimeoutMs: 20, ...options.timing });
  t.after(async () => { app.stopping = true; await app.transfers.close(); });
  return { app, saved, events, calls, logs, get devices() { return devices; }, remove(id) { devices = devices.filter(device => device.getData().id !== id); } };
}

test('groups preserve stable IDs, deduplicate peers, allow overlaps and empty saves, and remove deleted references', async t => {
  const f = fixture(t);
  const first = (await f.app.groups.save({ name: 'Étage', frameIds: [A, A.toUpperCase(), B] })).group;
  const second = (await f.app.groups.save({ name: 'Cuisine et bureau', frameIds: [B, C] })).group;
  assert.deepEqual(first.frameIds, [A, B]);
  const changed = (await f.app.groups.save({ id: first.id, name: 'Rez-de-chaussée', frameIds: [] })).group;
  assert.equal(changed.id, first.id); assert.deepEqual(changed.frameIds, []);
  await assert.rejects(f.app.transfers.start({ groupId: first.id }), { code: 'GROUP_EMPTY' });
  await f.app.groups.removeFrame(B);
  assert.deepEqual((await f.app.groups.get(second.id)).frameIds, [C]);
  await assert.rejects(f.app.groups.save({ name: 'Inconnu', frameIds: ['ee'.repeat(32)] }), { code: 'GROUP_FRAME_UNKNOWN' });
  const restored = new FrameoGroups(f.app); assert.deepEqual(await restored.list(), await f.app.groups.list());
  assert.equal(f.saved.get(GROUPS_KEY).groups.length, 2);
});

const offlineBeforeSend = () => Object.assign(new Error('offline before transfer'), { code: 'CONNECTION_FAILED', beforeSend: true });
async function waitUntil(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('Transfer never reached the expected state');
}

test('opt-in deferral keeps one prepared photo and resumes only the pending frame', async t => {
  let online = false;
  const f = fixture(t, { send: id => {
    if (id === B && !online) throw offlineBeforeSend();
    return { confirmed: true, mediaId: '123' };
  } });
  const group = (await f.app.groups.save({ name: 'Two frames', frameIds: [A, B] })).group;
  const { jobId } = await f.app.transfers.enqueueManual({ groupId: group.id, data: 'AQ==', mime: 'image/jpeg', defer: true,
    center: [0.25, 0.75], caption: 'private caption' });
  await waitUntil(() => f.app.transfers.runtime.get(jobId)?.retryAt != null);
  const waiting = (await f.app.transfers.get(jobId)).job;
  assert.equal(waiting.phase, 'waiting'); assert.equal(waiting.status, 'waiting');
  assert.deepEqual(waiting.results.map(result => result.status), ['succeeded', 'waiting']);
  assert.equal(f.app.activeTransfer, false);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 0);
  assert.equal(f.events.filter(([kind]) => kind === 'failed').length, 0);
  await f.app.transfers.clear();
  assert.equal((await f.app.transfers.get(jobId)).job.status, 'waiting');
  assert(!JSON.stringify(f.saved.get(JOURNAL_KEY)).includes('private caption'));

  online = true;
  f.app.transfers.frameReachable(B);
  await waitUntil(() => !f.app.transfers.runtime.has(jobId));
  assert.equal((await f.app.transfers.get(jobId)).job.status, 'succeeded');
  const attempts = f.calls.filter(([kind]) => kind === 'send');
  assert.deepEqual(attempts.map(([, id]) => id), [A, B, B]);
  for (const [, , handle, options] of attempts) {
    assert.equal(handle, attempts[0][2]);
    assert.deepEqual(options.center, [0.25, 0.75]);
  }
  assert.equal(f.calls.filter(([kind]) => kind === 'prepare').length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
});

test('explicit opt-out, unproved connection failure and uncertain send never enter deferred delivery', async t => {
  const f = fixture(t, { send: id => {
    if (id === A) throw offlineBeforeSend();
    if (id === B) throw Object.assign(new Error('unproved'), { code: 'CONNECTION_FAILED' });
    throw Object.assign(new Error('uncertain'), { code: 'SEND_UNVERIFIED', beforeSend: true });
  } });
  for (const [frameId, defer, status] of [[A, false, 'failed'], [B, true, 'failed'], [C, true, 'uncertain']]) {
    const { jobId } = await f.app.transfers.enqueueManual({ frameId, url: 'https://example.test/a.jpg', defer });
    await assert.rejects(f.app.transfers.waitFor(jobId), { code: 'TRANSFER_INCOMPLETE' });
    assert.equal((await f.app.transfers.get(jobId)).job.status, status);
    f.app.transfers.frameReachable(frameId);
  }
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'send').map(([, id]) => id), [A, B, C]);
});

test('retained photos obey the aggregate byte cap and expire without launching another transfer', async t => {
  let now = Date.parse('2026-11-06T10:00:00Z');
  const foregroundReceipt = deferred();
  let holdForeground = false;
  const f = fixture(t, { size: 8 * 1024 * 1024, timing: { now: () => now }, send: () => {
    if (holdForeground) return foregroundReceipt.promise;
    throw offlineBeforeSend();
  } });
  const ids = [];
  for (const frameId of [A, B]) {
    const { jobId } = await f.app.transfers.enqueueManual({ frameId, url: 'https://example.test/a.jpg', defer: true });
    ids.push(jobId);
    await waitUntil(() => f.app.transfers.runtime.get(jobId)?.retryAt != null);
  }
  const overflow = await f.app.transfers.enqueueManual({ frameId: C, url: 'https://example.test/a.jpg', defer: true });
  await assert.rejects(f.app.transfers.waitFor(overflow.jobId), { code: 'TRANSFER_INCOMPLETE' });
  assert.equal((await f.app.transfers.get(overflow.jobId)).job.results[0].code, 'TRANSFER_DEFERRED_LIMIT');
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
  holdForeground = true;
  const foreground = await f.app.transfers.enqueueManual({ frameId: C, url: 'https://example.test/a.jpg' });
  await waitUntil(() => f.calls.filter(([kind]) => kind === 'send').length === 4);
  now += 48 * 60 * 60 * 1000;
  f.app.transfers.resumeWaiting();
  await waitUntil(() => ids.every(id => !f.app.transfers.runtime.has(id)));
  for (const id of ids) assert.equal((await f.app.transfers.get(id)).job.results[0].code, 'TRANSFER_DEFERRED_EXPIRED');
  assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 4);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 3);
  foregroundReceipt.resolve({ confirmed: true, mediaId: '123' });
  await f.app.transfers.waitFor(foreground.jobId);
});

test('shutdown during the waiting journal write cancels the job and releases its photo', async t => {
  const atWrite = deferred(), unblock = deferred();
  const f = fixture(t, { send: () => { throw offlineBeforeSend(); }, onSave: async (key, value) => {
    if (key === JOURNAL_KEY && value.jobs[0]?.phase === 'waiting') {
      atWrite.resolve(); await unblock.promise;
    }
  } });
  const { jobId } = await f.app.transfers.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg', defer: true });
  await atWrite.promise;
  const close = f.app.transfers.close();
  unblock.resolve(); await close;
  const result = (await f.app.transfers.get(jobId)).job.results[0];
  assert.equal(result.status, 'failed'); assert.equal(result.code, 'TRANSFER_CANCELLED');
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
  assert.equal(f.app.transfers.runtime.size, 0);
});

test('restart marks only waiting recipients as cancelled before transmission and never replays them', async t => {
  const f = fixture(t, { send: () => { throw offlineBeforeSend(); } });
  const { jobId } = await f.app.transfers.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg', defer: true });
  await waitUntil(() => f.app.transfers.runtime.get(jobId)?.retryAt != null);
  const restarted = fixture(t, { saved: new Map(f.saved) });
  const result = (await restarted.app.transfers.get(jobId)).job.results[0];
  assert.equal(result.status, 'failed'); assert.equal(result.code, 'TRANSFER_RESTART_QUEUED');
  assert.deepEqual(restarted.calls, []);
});

test('one group photo is prepared once, snapshots survive edits, and other receivers continue after a failure', async t => {
  const f = fixture(t, { send: async id => {
    if (id === B) throw Object.assign(new Error('private network detail'), { code: 'FRAME_UNAVAILABLE' });
    return { confirmed: true, mediaId: '9223372036854775807' };
  } });
  const group = (await f.app.groups.save({ name: 'Tous', frameIds: [A, B, C] })).group;
  const batch = await f.app.transfers.start({ groupId: group.id });
  await f.app.groups.save({ id: group.id, name: 'Modifié', frameIds: [C] });
  let streams = 0;
  const { jobId } = await f.app.transfers.enqueueFlow({ groupId: group.id }, 'image', { async getStream() { streams++; return {}; } });
  assert.equal((await f.app.transfers.waitFor(jobId)).status, 'succeeded', 'Flow group uses its own launch snapshot');
  const manual = await f.app.transfers.enqueueManual({ batchId: batch.batchId, url: 'https://private.invalid/photo?secret=never-saved', caption: 'never save caption' });
  await assert.rejects(f.app.transfers.waitFor(manual.jobId), error => {
    assert.equal(error.code, 'TRANSFER_INCOMPLETE'); assert(error.message.includes('Cuisine')); assert(error.message.includes('errors.frame_unavailable')); return true;
  });
  const job = (await f.app.transfers.get(manual.jobId)).job;
  assert.deepEqual(job.results.map(value => value.status), ['succeeded', 'failed', 'succeeded']);
  assert.deepEqual(job.summary, { total: 3, succeeded: 2, failed: 1, uncertain: 0, waiting: 0, cancelled: 0 });
  assert.equal(job.initiator, 'manual'); assert.equal(job.targetName, 'Tous'); assert.equal(streams, 1);
  assert.equal(f.calls.filter(call => call[0] === 'prepare').length, 2);
  assert.equal(f.calls.filter(call => call[0] === 'dispose').length, 2);
  const serialized = JSON.stringify(f.saved.get(JOURNAL_KEY));
  assert(!serialized.includes('private.invalid') && !serialized.includes('caption') && !serialized.includes('network detail'));
  assert.equal(job.results[0].mediaId, '9223372036854775807');
  assert.equal(f.events.filter(value => value[0] === 'failed').length, 1, 'receiver failures notify once');
  assert.equal(f.events.filter(value => value[0] === 'received').length, 3);
});

test('preparation failure is failed rather than uncertain; lost send confirmation is uncertain', async t => {
  const invalid = fixture(t, { prepare: () => { throw Object.assign(new Error('secret URL'), { code: 'URL_INVALID' }); } });
  const first = await invalid.app.transfers.enqueueManual({ frameId: A, url: 'invalid address', caption: 'private' });
  await assert.rejects(invalid.app.transfers.waitFor(first.jobId), { code: 'TRANSFER_INCOMPLETE' });
  assert.equal((await invalid.app.transfers.get(first.jobId)).job.results[0].status, 'failed');
  assert.equal(invalid.calls.filter(call => call[0] === 'send').length, 0);
  assert.deepEqual(invalid.events, [['failed', A, { reason: 'errors.url_invalid' }]], 'source failure preserves its failure Flow without leaking the source');
  const lost = fixture(t, { send: () => { throw Object.assign(new Error('private trace'), { code: 'SEND_UNVERIFIED' }); } });
  const second = await lost.app.transfers.enqueueManual({ frameId: A, url: 'https://private.invalid/a.jpg' });
  await assert.rejects(lost.app.transfers.waitFor(second.jobId), { code: 'TRANSFER_INCOMPLETE' });
  const result = (await lost.app.transfers.get(second.jobId)).job.results[0];
  assert.equal(result.status, 'uncertain'); assert.equal(result.code, 'SEND_UNVERIFIED');
  assert.equal(result.reason, 'errors.send_uncertain');
});

test('Flow deadline rejects explicitly while the job stays running and can confirm later', async t => {
  const receipt = deferred(); const f = fixture(t, { send: () => receipt.promise });
  const { jobId } = await f.app.transfers.enqueueFlow({ frameId: A }, 'url', 'https://private.invalid/a.jpg');
  await assert.rejects(f.app.transfers.waitFor(jobId, { timeoutMs: 5 }), error => {
    assert.equal(error.code, 'TRANSFER_STILL_RUNNING'); assert.equal(error.jobId, jobId); assert(error.message.includes(jobId.slice(0, 8))); return true;
  });
  assert.equal((await f.app.transfers.get(jobId)).job.status, 'running');
  receipt.resolve({ confirmed: true, mediaId: '123' });
  assert.equal((await f.app.transfers.waitFor(jobId)).status, 'succeeded');
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('a consumer Flow cannot delay or overturn an acknowledged receipt', async t => {
  const f = fixture(t, { trigger: () => new Promise(() => {}) });
  const { jobId } = await f.app.transfers.enqueueManual({ frameId: A, url: 'https://private.invalid/a.jpg' });
  assert.equal((await f.app.transfers.waitFor(jobId)).status, 'succeeded');
});

test('restart recovers queued as failed and only in-flight receiver states as uncertain without replay', async t => {
  const saved = new Map([[JOURNAL_KEY, { version: 1, jobs: [{ id: randomUUID(), createdAt: '2026-01-01T00:00:00Z',
    initiator: 'manual', source: 'image', targetName: 'Tous', results: [
      { frameId: A, name: 'Salon', status: 'succeeded', mediaId: '9223372036854775807' },
      { frameId: B, name: 'Cuisine', status: 'running' }, { frameId: C, name: 'Bureau', status: 'queued' },
    ], private_key: 'must disappear', data: 'must disappear' }] }]]);
  const f = fixture(t, { saved }); await f.app.transfers.ready;
  const job = (await f.app.transfers.history()).jobs[0];
  assert.deepEqual(job.results.map(value => value.status), ['succeeded', 'uncertain', 'failed']);
  assert.equal(job.results[1].code, 'TRANSFER_RESTART_RUNNING'); assert.equal(job.results[2].code, 'TRANSFER_RESTART_QUEUED');
  assert.equal(job.status, 'partial'); assert.equal(f.app.transfers.runtime.size, 0); assert.deepEqual(f.calls, []);
  assert(!JSON.stringify(saved.get(JOURNAL_KEY)).includes('must disappear'));
});

test('source memory admission is aggregated and shutdown settles active and queued jobs without replay', async t => {
  const preparing = deferred(); const f = fixture(t, { prepare: () => preparing.promise });
  const data = 'A'.repeat(Math.ceil(8 * 1024 * 1024 / 3) * 4);
  const first = await f.app.transfers.enqueueManual({ frameId: A, data, mime: 'image/jpeg' });
  await assert.rejects(f.app.transfers.enqueueManual({ frameId: B, data, mime: 'image/jpeg' }), { code: 'QUEUE_FULL' });
  assert(f.app.transfers.sourceMemory <= 20 * 1024 * 1024);
  const second = await f.app.transfers.enqueueManual({ frameId: B, url: 'https://private.invalid/b.jpg' });
  preparing.resolve(); await tick();
  await f.app.transfers.close();
  assert.equal(f.app.transfers.sourceMemory, 0);
  for (const jobId of [first.jobId, second.jobId]) assert(!['queued', 'running'].includes((await f.app.transfers.get(jobId)).job.status));
});

test('journal bounds history and does not clear active jobs or turn storage failure into a send', async t => {
  const f = fixture(t); await f.app.transfers.ready;
  const journal = new TransferJournal(f.app); await journal.ready;
  for (let i = 0; i < 55; i++) await journal.create({ id: randomUUID(), createdAt: new Date().toISOString(), status: 'succeeded',
    source: 'url', initiator: 'manual', targetName: 'Salon', results: [{ frameId: A, name: 'Salon', status: 'succeeded' }] });
  assert.equal((await journal.history()).jobs.length, 50);
  assert(Buffer.byteLength(JSON.stringify(f.saved.get(JOURNAL_KEY))) <= 512 * 1024);
  const denied = fixture(t, { onSave: key => { if (key === JOURNAL_KEY) throw Error('private storage error'); } });
  await assert.rejects(denied.app.transfers.enqueueManual({ frameId: A, url: 'https://private.invalid/a.jpg' }), { code: 'TRANSFER_JOURNAL_FAILED' });
  assert.deepEqual(denied.calls, []); assert.equal(denied.app.transfers.sourceMemory, 0);
});

test('default deferral uses independent frame clocks, updates counts and retries only the requested recipients', async t => {
  const start = Date.parse('2026-12-01T10:00:00Z'), minute = 60000;
  let now = start;
  const reachable = new Set([A]), updates = [];
  const f = fixture(t, { timing: { now: () => now }, send: id => {
    if (reachable.has(id)) return { confirmed: true, mediaId: '23' };
    if (id === B) throw Object.assign(new Error('refused'), { code: 'CONNECTION_REFUSED', beforeSend: true });
    throw offlineBeforeSend();
  } });
  const transfers = f.app.transfers;
  f.devices[1].getSetting = key => key === 'retry_minutes' ? 1 : undefined;
  f.devices[2].getSetting = () => 1441; // Out of range falls back to two hours.
  for (const device of f.devices) device.updatePendingCount = () => {
    const id = device.getData().id;
    updates.push([id, transfers.pendingCount(id)]);
    return new Promise(() => {}); // Never delay an actual transfer.
  };
  const group = (await f.app.groups.save({ name: 'Famille', frameIds: [A, B, C] })).group;
  const { jobId } = await transfers.enqueueManual({ groupId: group.id, data: 'AQ==', mime: 'image/jpeg' });
  const parked = () => transfers.runtime.get(jobId)?.retryAt != null;
  await waitUntil(parked);
  const { jobs: [job], deferred: stats } = await transfers.history();
  assert.equal(job.summary.waiting, 2);
  assert.equal(job.results[1].code, 'CONNECTION_REFUSED');
  assert.equal(Date.parse(job.results[1].nextRetryAt), start + minute);
  assert.equal(Date.parse(job.results[2].nextRetryAt), start + 120 * minute);
  assert.equal(Date.parse(job.expiresAt), start + 2880 * minute);
  assert.deepEqual(stats, { jobs: 1, bytes: 32, maxJobs: 4, maxBytes: 16 * 1024 * 1024,
    waiting: 2, ttlMs: 2880 * minute, cleanupFailed: false, persistenceAvailable: false });
  assert.equal(transfers.pendingCount(A), 0);
  assert.equal(transfers.pendingCount(B), 1);
  assert.equal(transfers.pendingCount(), 2);
  now += minute;
  transfers.resumeWaiting();
  await waitUntil(parked);
  const again = (await transfers.get(jobId)).job;
  assert.deepEqual(again.results.map(item => item.attempts), [1, 2, 1]);
  assert.equal(Date.parse(again.results[1].nextRetryAt), start + 2 * minute);
  assert.equal(again.results[2].nextRetryAt, job.results[2].nextRetryAt);
  assert.equal(transfers.retryIntervalChanged(B, 10), 1);
  assert.equal(transfers.runtime.get(jobId).retryAt, now + 10 * minute);
  reachable.add(C);
  assert.deepEqual(await transfers.forceRetry(C), { scheduled: 1 });
  await waitUntil(() => parked() && transfers.pendingCount(C) === 0);
  assert.deepEqual(await transfers.forceRetry(C), { scheduled: 0 });
  assert.deepEqual(await transfers.forceRetry(A), { scheduled: 0 });
  reachable.add(B);
  now += 10 * minute;
  transfers.resumeWaiting();
  await waitUntil(() => !transfers.runtime.has(jobId));
  assert.equal((await transfers.get(jobId)).job.status, 'succeeded');
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'send').map(([, id]) => id), [A, B, C, B, C, B]);
  assert.deepEqual(updates, [[B, 1], [C, 1], [C, 0], [B, 0]]);
  assert.equal(transfers.deferredStats().bytes, 0);
});

test('cancel only waiting members, keep their shared file until the final cancellation, and never retry afterwards', async t => {
  const f = fixture(t, { send: id => {
    if (id === A) return { confirmed: true, mediaId: '55' };
    throw offlineBeforeSend();
  } });
  const transfers = f.app.transfers;
  const group = (await f.app.groups.save({ name: 'Home', frameIds: [A, B, C] })).group;
  const { jobId } = await transfers.enqueueManual({ groupId: group.id, url: 'https://example.test/a.jpg' });
  await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
  await assert.rejects(transfers.cancelWaiting(jobId, ''), { code: 'TRANSFER_TARGET_INVALID' });
  await assert.rejects(transfers.forceRetry(''), { code: 'TRANSFER_TARGET_INVALID' });
  assert.equal((await transfers.cancelWaiting(jobId, A)).cancelled, 0);
  const first = await transfers.cancelWaiting(jobId, B);
  assert.equal(first.cancelled, 1);
  assert.equal(first.job.results[1].code, 'TRANSFER_CANCELLED');
  assert.equal(first.job.results[1].nextRetryAt, undefined);
  assert.equal(first.job.summary.waiting, 1);
  assert.equal(first.job.summary.cancelled, 1);
  assert.deepEqual(f.events.filter(([kind]) => kind === 'cancelled'), [['cancelled', B, { reference: jobId }]]);
  assert.equal(transfers.deferredStats().jobs, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 0);
  assert.equal((await transfers.cancelWaiting(jobId, B)).cancelled, 0);
  const last = await transfers.cancelWaiting(jobId);
  assert.equal(last.cancelled, 1);
  assert.equal(last.job.status, 'partial');
  assert.deepEqual(last.job.results.map(item => item.status), ['succeeded', 'cancelled', 'cancelled']);
  assert.equal((await transfers.cancelWaiting(jobId)).cancelled, 0);
  assert.equal(transfers.deferredStats().jobs, 0);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
  assert.deepEqual(await transfers.forceRetry(B), { scheduled: 0 });
  assert.deepEqual(await transfers.forceRetry(C), { scheduled: 0 });
  assert.equal(f.events.filter(([kind]) => kind === 'failed').length, 0);
  assert.equal(f.events.filter(([kind]) => kind === 'cancelled').length, 2);
});

test('Flow URL and image tag defer by default, honour an explicit opt-out and never replay uncertain receipts', async t => {
  let uncertain = false, reads = 0;
  const f = fixture(t, { send: () => {
    if (uncertain) throw Object.assign(new Error('unknown outcome'), { code: 'SEND_UNVERIFIED' });
    throw offlineBeforeSend();
  } });
  const transfers = f.app.transfers;
  const reports = [];
  f.app.onBatchComplete = report => reports.push(report);
  for (const [kind, source] of [['url', 'https://example.test/a.jpg'], ['image', { getStream() { reads++; } }]]) {
    uncertain = false;
    const { jobId } = await transfers.enqueueFlow({ frameId: A }, kind, source);
    await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
    assert.equal(transfers.pendingCount(A), 1);
    uncertain = true;
    assert.equal((await transfers.forceRetry(A)).scheduled, 1);
    await waitUntil(() => !transfers.runtime.has(jobId));
    assert.equal((await transfers.get(jobId)).job.status, 'uncertain');
    assert.equal((await transfers.forceRetry(A)).scheduled, 0);
  }
  assert.equal(reads, 1);
  uncertain = false;
  const optOut = await transfers.enqueueFlow({ frameId: A }, 'url', 'https://example.test/a.jpg', { defer: false });
  await assert.rejects(transfers.waitFor(optOut.jobId), { code: 'TRANSFER_INCOMPLETE' });
  assert.deepEqual(reports.map(job => [job.initiator, job.status, job.photoCount]),
    [['flow', 'uncertain', 1], ['flow', 'uncertain', 1], ['flow', 'failed', 1]]);
  assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 5);
});

test('batches report only after closure and last terminal outcome, with no caption, source or receipt IDs', async t => {
  let online = false;
  const reports = [];
  const f = fixture(t, { send: id => {
    if (id === B && !online) throw offlineBeforeSend();
    return { confirmed: true, mediaId: '1234567890123456789' };
  } });
  const transfers = f.app.transfers;
  f.app.onBatchComplete = report => { reports.push(report); throw new Error('consumer failure'); };
  const group = (await f.app.groups.save({ name: 'Our frames', frameIds: [A, B] })).group;
  const { batchId } = await transfers.start({ groupId: group.id });
  const input = { batchId, url: 'https://private.invalid/a.jpg', caption: 'sensitive caption' };
  const first = await transfers.enqueueManual(input);
  await waitUntil(() => transfers.runtime.get(first.jobId)?.retryAt != null);
  const second = await transfers.enqueueManual({ ...input, defer: false });
  await assert.rejects(transfers.waitFor(second.jobId), { code: 'TRANSFER_INCOMPLETE' });
  assert.equal(reports.length, 0);
  await transfers.finishBatch(batchId);
  assert.equal(reports.length, 0);
  online = true;
  await transfers.forceRetry(B);
  await waitUntil(() => reports.length > 0);
  await transfers.finishBatch(batchId);
  assert.equal(reports.length, 1);
  const [report] = reports;
  assert.equal(report.id, batchId);
  assert.equal(report.photoCount, 2);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.summary, { total: 4, succeeded: 3, failed: 1, uncertain: 0, waiting: 0, cancelled: 0 });
  assert.doesNotMatch(JSON.stringify(report), /private\.invalid|sensitive caption|1234567890123456789/);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 2);
  assert.equal(transfers.batches.size, 0);
  assert.equal(transfers.runtime.size, 0);
});

test('a batch cannot retain more than 24 photos and emits only on explicit closure', async t => {
  const reports = [], f = fixture(t);
  const transfers = f.app.transfers;
  f.app.onBatchComplete = report => { reports.push(report); return new Promise(() => {}); };
  const { batchId } = await transfers.start({ frameId: A });
  const input = { batchId, url: 'https://example.test/photo.jpg' };
  for (let i = 0; i < 24; i++) {
    const { jobId } = await transfers.enqueueManual(input);
    await transfers.waitFor(jobId, { timeoutMs: 1000 });
  }
  await assert.rejects(transfers.enqueueManual(input), { code: 'QUEUE_FULL' });
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 24);
  assert.equal(transfers.batches.get(batchId).results.length, 24);
  assert.equal(reports.length, 0);
  await transfers.finishBatch(batchId);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].photoCount, 24);
  assert.equal(reports[0].status, 'succeeded');
});

test('cancellation and expiry while a resumed worker waits on another operation prevent a late send', async t => {
  for (const action of ['cancel', 'expire']) {
    let now = Date.parse('2026-12-01T10:00:00Z');
    const gate = deferred(), f = fixture(t, { timing: { now: () => now }, send: () => { throw offlineBeforeSend(); } });
    const transfers = f.app.transfers;
    f.devices[0].getSetting = () => 1440;
    const { jobId } = await transfers.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg' });
    await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
    const { job } = await transfers.get(jobId);
    assert.equal(Date.parse(job.results[0].nextRetryAt), now + 1440 * 60000);
    assert(Date.parse(job.results[0].nextRetryAt) < Date.parse(job.expiresAt));
    f.devices[0].operation = { kind: 'refresh', promise: gate.promise };
    assert.equal((await transfers.forceRetry(A)).scheduled, 1);
    transfers.resumeWaiting();
    assert.equal(transfers.active?.job.id, jobId);
    if (action === 'cancel') assert.equal((await transfers.cancelWaiting(jobId, A)).cancelled, 1);
    else now = Date.parse(job.expiresAt);
    assert.equal((await transfers.forceRetry(A)).scheduled, 0);
    gate.resolve();
    await waitUntil(() => !transfers.runtime.has(jobId));
    const final = (await transfers.get(jobId)).job;
    assert.equal(final.results[0].code, action === 'cancel' ? 'TRANSFER_CANCELLED' : 'TRANSFER_DEFERRED_EXPIRED');
    assert.equal(final.results[0].nextRetryAt, undefined);
    assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 1);
    assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
  }
});

test('the fifth waiting photo fails safely and a cleanup failure prevents further disk use', async t => {
  const f = fixture(t, { send: () => { throw offlineBeforeSend(); } });
  const transfers = f.app.transfers;
  const submit = async () => (await transfers.enqueueManual({ frameId: B, url: 'https://example.test/item.jpg' })).jobId;
  let first;
  for (let i = 0; i < 4; i++) {
    const jobId = await submit();
    if (!i) first = jobId;
    await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
  }
  assert.equal(transfers.pendingCount(B), 4);
  assert.equal(transfers.deferredStats().jobs, 4);
  const fifth = await submit();
  await assert.rejects(transfers.waitFor(fifth), { code: 'TRANSFER_INCOMPLETE' });
  assert.equal((await transfers.get(fifth)).job.results[0].code, 'TRANSFER_DEFERRED_LIMIT');
  f.app.engine.disposePrepared = async () => { throw new Error('test cleanup failure'); };
  await transfers.cancelWaiting(first);
  assert.equal(transfers.deferredStats().cleanupFailed, true);
  assert.equal(transfers.pendingCount(B), 3);
  const afterFailure = await submit();
  await assert.rejects(transfers.waitFor(afterFailure), { code: 'TRANSFER_INCOMPLETE' });
  assert.equal((await transfers.get(afterFailure)).job.results[0].code, 'TRANSFER_DEFERRED_LIMIT');
  assert.equal(transfers.pendingCount(B), 3);
});

test('stopping with a closed deferred batch releases its photo without triggering a completion Flow', async t => {
  const reports = [], f = fixture(t, { send: () => { throw offlineBeforeSend(); } });
  const transfers = f.app.transfers;
  f.app.onBatchComplete = report => reports.push(report);
  const { batchId } = await transfers.start({ frameId: A });
  const { jobId } = await transfers.enqueueManual({ batchId, url: 'https://example.test/a.jpg' });
  await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
  await transfers.finishBatch(batchId);
  await transfers.close();
  assert.equal(transfers.batches.size, 0);
  assert.equal(transfers.runtime.size, 0);
  assert.equal(f.calls.filter(([kind]) => kind === 'dispose').length, 1);
  assert.deepEqual(reports, []);
});

test('a 1440-minute cadence allows a full retry and expires at 48 hours without a late duplicate', async t => {
  const day = 1440 * 60000;
  let now = Date.parse('2026-12-01T10:00:00Z');
  const f = fixture(t, { timing: { now: () => now }, send: () => { throw offlineBeforeSend(); } });
  f.devices[0].getSetting = () => 1440;
  const transfers = f.app.transfers;
  const { jobId } = await transfers.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg' });
  const parked = () => transfers.runtime.get(jobId)?.retryAt != null;
  await waitUntil(parked);
  now += day;
  transfers.resumeWaiting();
  await waitUntil(parked);
  assert.equal((await transfers.get(jobId)).job.results[0].attempts, 2);
  now += day;
  assert.equal((await transfers.forceRetry(A)).scheduled, 0);
  transfers.resumeWaiting();
  await waitUntil(() => !transfers.runtime.has(jobId));
  assert.equal((await transfers.get(jobId)).job.results[0].code, 'TRANSFER_DEFERRED_EXPIRED');
  assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 2);
});

test('a refresh or permission check entering while Homey saves a retry never claims a receipt or loses a photo', async t => {
  for (const kind of ['refresh', 'permission']) {
    let injected = false, online = false;
    const gate = deferred(), f = fixture(t, { send() {
      if (!online) throw offlineBeforeSend();
      if (f.devices[0].operation) throw Object.assign(new Error(), {code:'BUSY'});
      return {confirmed: true, mediaId: '44'};
    }, onSave(key, snapshot) {
      if (!online || injected || key !== JOURNAL_KEY || snapshot.jobs[0]?.status !== 'running') return;
      injected = true;
      f.devices[0].operation = {kind, promise:gate.promise};
    } });
    const queue = f.app.transfers;
    const { jobId } = await queue.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg' });
    await waitUntil(() => queue.runtime.get(jobId)?.retryAt != null);
    online = true;
    await queue.forceRetry(A);
    await waitUntil(() => injected);
    assert.equal(queue.pendingCount(A), 1);
    assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 1);
    assert.deepEqual(f.events, []);
    f.devices[0].operation = null; gate.resolve();
    await waitUntil(() => !queue.runtime.has(jobId));
    assert.equal((await queue.get(jobId)).job.status, 'succeeded');
    assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 2);
    assert.equal(f.events.length, 1);
  }
});

test('a counter-triggered Flow cannot feed back into its own deferral and manual retry is immediate', async t => {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const f = fixture(t, { timing: { now: () => now }, send() { throw offlineBeforeSend(); } });
  const queue = f.app.transfers, events = [], clicks = [];
  f.devices[0].updatePendingCount = async () => {
    events.push(queue.pendingCount(A));
    if (queue.pendingCount(A) && events.length < 6) clicks.push(await queue.forceRetry(A, {fromFlow:true}));
  };
  const { jobId } = await queue.enqueueManual({ frameId: A, url: 'https://example.test/a.jpg' });
  const parked = () => queue.runtime.get(jobId)?.retryAt != null;
  await waitUntil(parked);
  assert.deepEqual(events, [1]);
  assert.deepEqual(clicks, [{scheduled:0}]);
  assert.deepEqual(await queue.forceRetry(A), {scheduled:1});
  queue.resumeWaiting();
  assert.equal(queue.pendingCount(A), 1);
  await waitUntil(parked);
  now += 120 * 60000; queue.resumeWaiting(); await waitUntil(parked);
  assert.deepEqual(events, [1]);
  assert.equal(queue.runtime.get(jobId).retryAt, now + 120 * 60000);
  assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 3);
  assert.deepEqual(f.events, []);
  await queue.cancelWaiting(jobId);
  assert.deepEqual(events, [1, 0]);
  assert.equal((await queue.get(jobId)).job.status, 'cancelled');
});

test('a cancelled destination is reported immediately and only once while its sibling receives the photo later', async t => {
  let online = false;
  const f = fixture(t, { send() { if (!online) throw offlineBeforeSend(); return {confirmed:true, mediaId:'8'}; } });
  const queue = f.app.transfers, reports = [];
  f.app.onBatchComplete = report => reports.push(report);
  const { id } = (await f.app.groups.save({name:'Trial', frameIds:[A, B]})).group;
  const { batchId } = await queue.start({groupId:id});
  const { jobId } = await queue.enqueueManual({batchId, url:'https://example.test/a.jpg'});
  await queue.finishBatch(batchId);
  await waitUntil(() => queue.runtime.get(jobId)?.retryAt != null);
  const { job } = await queue.cancelWaiting(jobId, A);
  assert.equal(job.batchId, batchId); assert.equal(job.batchIndex, 1);
  assert.deepEqual(f.events, [['cancelled', A, {reference:jobId}]]);
  assert.deepEqual(reports, []);
  online = true;
  await queue.forceRetry(B);
  await waitUntil(() => reports.length);
  assert.deepEqual(f.events.map(([kind,id]) => [kind,id]), [['cancelled', A], ['received', B]]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'partial');
  assert.deepEqual(reports[0].summary, {total:2, succeeded:1, cancelled:1, waiting:0, failed:0, uncertain:0});
});

test('expiry is derived from one 48-hour limit in Activity and Flow failure messages', async t => {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const f = fixture(t, { timing: { now: () => now }, send() { throw offlineBeforeSend(); } });
  const queue = f.app.transfers;
  const { jobId } = await queue.enqueueManual({ frameId:A, url:'https://example.test/a.jpg' });
  const parked = () => queue.runtime.get(jobId)?.retryAt != null;
  await waitUntil(parked);
  now += 48 * 3600000 - 60000;
  queue.resumeWaiting(); await waitUntil(parked);
  assert.equal(queue.pendingCount(A), 1);
  now += 60000; queue.resumeWaiting();
  await waitUntil(() => !queue.runtime.has(jobId));
  const {job} = await queue.get(jobId);
  assert.match(job.results[0].reason, /"hours":48/);
  assert.equal(f.events[0][2].reason, job.results[0].reason);
  assert.equal(f.calls.filter(([kind]) => kind === 'send').length, 2);
});

test('removing a frame cancels all its waiting photos, fences queued work and lets other frames continue', async t => {
  const gate = deferred();
  let online = false;
  const f = fixture(t, { send: id => {
    if (id === A && !online) throw offlineBeforeSend();
    if (id === B) return gate.promise;
    return { confirmed: true, mediaId: '44' };
  } });
  const transfers = f.app.transfers;
  const input = { frameId: A, url: 'https://example.test/a.jpg' };
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const { jobId } = await transfers.enqueueManual(input);
    ids.push(jobId);
    await waitUntil(() => transfers.runtime.get(jobId)?.retryAt != null);
  }
  const group = (await f.app.groups.save({ name: 'Family', frameIds: [B, A, C] })).group;
  const active = await transfers.enqueueManual({ groupId: group.id, url: input.url });
  await waitUntil(() => f.calls.some(([kind, id]) => kind === 'send' && id === B));
  const queued = await transfers.enqueueManual(input);
  const { batchId } = await transfers.start({ frameId: A });
  assert.deepEqual(await transfers.cancelFrame(A), { cancelled: 2 });
  assert.equal(transfers.pendingCount(A), 0);
  for (const id of ids) assert.equal((await transfers.get(id)).job.results[0].code, 'TRANSFER_CANCELLED');
  online = true;
  gate.resolve({ confirmed: true, mediaId: '45' });
  await waitUntil(() => !transfers.runtime.has(queued.jobId));
  assert.deepEqual((await transfers.get(active.jobId)).job.results.map(item => item.status), ['succeeded', 'failed', 'succeeded']);
  assert.equal((await transfers.get(queued.jobId)).job.results[0].code, 'FRAME_UNKNOWN');
  const lateUpload = await transfers.enqueueManual({ batchId, url: input.url });
  await transfers.finishBatch(batchId);
  await waitUntil(() => !transfers.runtime.has(lateUpload.jobId));
  assert.equal((await transfers.get(lateUpload.jobId)).job.results[0].code, 'FRAME_UNKNOWN');
  // Only new work may target a re-paired frame.
  await transfers.waitFor((await transfers.enqueueManual(input)).jobId);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'send').map(([, id]) => id), [A, A, B, C, A]);
});
