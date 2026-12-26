'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { FrameoEngine } = require('../lib/frameo-engine');
const { FrameoTransfers } = require('../lib/frameo-transfers');
const { JOURNAL_KEY } = require('../lib/transfer-journal');

const A = 'ab'.repeat(32), B = 'bc'.repeat(32), C = 'cd'.repeat(32);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nvAAAAAASUVORK5CYII=', 'base64');
const caption = 'private test caption';
const center = [0.2, 0.7];

async function eventually(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Simulated transfer did not settle');
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deferred-test-'));
  const saved = new Map(), attempts = [], reports = [], events = [], logs = [], online = new Set();
  const homey = { settings: { get: key => saved.get(key), set: (key, value) => saved.set(key, structuredClone(value)) }, __: key => key };
  let now = Date.parse('2026-12-01T10:00:00Z');
  const state = { root, attempts, saved, reports, events, online, logs, frames:[A], advance(ms) { now += ms; },
    async stop() {
      if (!this.queue) return;
      await this.queue.close();
      await this.engine.close();
    },
    async start() {
      const app = {
        log: message => logs.push(message),
        homey,
        onBatchComplete: report => reports.push(report),
        photoReceived: { trigger: device => events.push(['received', device.getData().id]) },
        photoFailed: { trigger: device => events.push(['failed', device.getData().id]) },
        groups: { get: () => ({ name:'Test', frameIds:this.frames }) },
        getDevices: () => this.frames.map(id => ({ getData: () => ({id}), getName: () => id.slice(0, 3),
          sendPrepared: async (handle, options) => {
            attempts.push(id);
            assert.deepEqual(await app.engine.readPrepared(handle), PNG);
            assert.equal(options.caption, caption);
            assert.deepEqual(options.center, center);
            if (state.onAttempt) await state.onAttempt(id);
            if (!online.has(id)) throw Object.assign(new Error('Asleep'), {beforeSend:true, code:'CONNECTION_REFUSED'});
            return {confirmed:true, mediaId:'23'};
          } }))
      };
      this.engine = app.engine = new FrameoEngine({ homey, runner: () => { throw new Error('No native calls expected'); } });
      this.queue = app.transfers = new FrameoTransfers(app, { storageRoot:root, now:() => now });
      await this.queue.ready;
      this.queue.scheduleRetry();
    },
    async submit(persist = true) {
      const { batchId } = await this.queue.start({ groupId:'test', persist });
      const { jobId } = await this.queue.enqueueManual({ batchId, data:PNG.toString('base64'), mime:'image/png', caption, center });
      await this.queue.finishBatch(batchId);
      await eventually(() => this.queue.runtime.get(jobId)?.retryAt != null);
      return jobId;
    },
    async files() { return fs.readdir(root); },
    async job(id) { return (await this.queue.get(id)).job; }
  };
  t.after(async () => { await state.stop(); await fs.rm(root, { recursive:true, force:true }); });
  await state.start();
  return state;
}

test('recovery requires explicit per-batch consent and a local store with spare capacity', async t => {
  const f = await fixture(t);
  const id = await f.submit(false);
  assert.deepEqual(await f.files(), []);
  assert.equal(f.saved.size, 1);
  await f.stop(); await f.start();
  assert.equal((await f.job(id)).status, 'failed');
  const statfs = fs.statfs;
  t.mock.method(fs, 'statfs', async root => root === f.root ? {bavail:1,bsize:1} : statfs(root));
  const pending = await f.submit();
  assert.equal((await f.job(pending)).persistent, false);
  assert.equal(f.queue.pendingCount(A), 1);
  assert.deepEqual(await f.files(), []);
  await f.stop(); await f.start();
  assert.equal(f.queue.pendingCount(A), 0);
});

test('one encrypted copy restores framing, honours removed recipients and only emits the outstanding receipt and one batch', async t => {
  const f = await fixture(t);
  f.frames = [A, B, C]; f.online.add(A);
  const id = await f.submit();
  const initial = await f.job(id);
  assert.equal(initial.persistent, true);
  assert.equal(initial.summary.succeeded, 1);
  assert.equal((await f.queue.cancelWaiting(id, B)).cancelled, 1);
  assert.equal((await f.job(id)).persistent, true);
  const files = await f.files();
  assert.equal(files.length, 2);
  const blob = await fs.readFile(path.join(f.root, files.find(name => name.endsWith('.bin'))));
  assert.equal(blob.includes(PNG), false);
  assert.equal(blob.includes(caption), false);
  assert.equal(blob.includes(C), false);
  assert.equal(JSON.stringify(files).includes(id), false);
  const metadata = JSON.stringify([f.saved.get(JOURNAL_KEY), await f.queue.history(), f.logs]);
  assert.equal(metadata.includes(PNG.toString('base64')), false);
  assert.equal(metadata.includes(caption), false);
  assert.equal(metadata.includes(f.saved.get('frameo_deferred_secret_v1')), false);
  await f.stop();
  assert.equal(f.reports.length, 0);
  await f.start();
  assert.equal((await f.job(id)).recovered, true);
  assert.equal(f.queue.pendingCount(C), 1);
  assert.equal(f.queue.pendingCount(B), 0);
  f.online.add(C);
  f.advance(120 * 60000); f.queue.resumeWaiting();
  await eventually(() => f.reports.length > 0);
  assert.deepEqual(f.attempts, [A, B, C, C]);
  assert.deepEqual(f.events, [['received',A], ['received',C]]);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].id, initial.batchId);
  assert.equal(f.reports[0].summary.cancelled, 1);
  assert.equal(f.reports[0].summary.succeeded, 2);
  assert.deepEqual(await f.files(), []);
  await f.stop(); await f.start();
  assert.equal(f.queue.pendingCount(), 0);
  assert.equal(f.reports.length, 1);
});

test('an ambiguous attempt consumes the authorization before transport and even stale settings cannot replay it', async t => {
  const f = await fixture(t);
  const id = await f.submit();
  const stale = structuredClone(f.saved.get(JOURNAL_KEY));
  await f.stop(); await f.start();
  let atAttempt;
  f.onAttempt = async () => {
    atAttempt = await f.files();
    throw Object.assign(new Error(), {code:'SEND_UNVERIFIED'});
  };
  await f.queue.forceRetry(A);
  await eventually(() => !f.queue.runtime.has(id));
  assert.equal(atAttempt.length, 1);
  assert.equal(atAttempt[0].endsWith('.bin'), true);
  assert.equal((await f.job(id)).status, 'uncertain');
  await f.stop();
  f.saved.set(JOURNAL_KEY, stale);
  await f.start();
  assert.equal(f.queue.pendingCount(), 0);
  assert.equal((await f.job(id)).status, 'failed');
  assert.equal(f.attempts.length, 2);
});

test('another pre-send refusal renews only its current authorization, and expiry cannot be extended by restarting', async t => {
  const f = await fixture(t);
  const id = await f.submit();
  const first = await f.files();
  await f.queue.forceRetry(A);
  await eventually(() => f.attempts.length === 2 && f.queue.runtime.get(id)?.retryAt != null);
  const second = await f.files();
  assert.equal(second.length, 2);
  assert.equal(second.filter(item => first.includes(item)).length, 1);
  await f.stop(); f.advance(48 * 3600000);
  await f.start();
  assert.equal((await f.job(id)).results[0].code, 'TRANSFER_DEFERRED_EXPIRED');
  assert.equal(f.queue.pendingCount(), 0);
  assert.deepEqual(await f.files(), []);
});

test('four independent waiting photos survive a restart and concurrent cancellations release every file', async t => {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await f.submit());
  const { batchId } = await f.queue.start({groupId:'test', persist:true});
  const {jobId} = await f.queue.enqueueManual({batchId, data:PNG.toString('base64'), mime:'image/png', caption, center});
  await eventually(() => !f.queue.runtime.has(jobId));
  assert.equal((await f.job(jobId)).results[0].code, 'TRANSFER_DEFERRED_LIMIT');
  assert.equal((await f.files()).length, 8);
  await f.stop(); await f.start();
  assert.equal(f.queue.pendingCount(A), 4);
  const responses = await Promise.all(ids.flatMap(id => [f.queue.cancelWaiting(id,A), f.queue.cancelWaiting(id,A)]));
  assert.equal(responses.reduce((count, result) => count + result.cancelled, 0), 4);
  assert.equal(f.queue.pendingCount(A), 0);
  assert.deepEqual(await f.files(), []);
  await f.stop(); await f.start();
  assert.equal(f.queue.pendingCount(A), 0);
});

test('a restart with an overdue photo can be followed immediately by a manual retry', async t => {
  const f = await fixture(t);
  const id = await f.submit();
  await f.stop();
  f.advance(121 * 60000);
  f.online.add(A);
  await f.start();
  assert.equal((await f.queue.forceRetry(A)).scheduled, 1);
  await eventually(() => !f.queue.runtime.has(id));
  assert.equal((await f.job(id)).status, 'succeeded');
  assert.deepEqual(f.attempts, [A, A]);
});

test('expiry during an in-progress cancellation cannot double-settle or leave a stale permission', async t => {
  const f = await fixture(t);
  f.frames = [A, B];
  const id = await f.submit();
  let release, blocked = false;
  const gate = new Promise(resolve => { release = resolve; });
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async name => {
    if (!blocked && name.endsWith('.ok')) { blocked = true; await gate; }
    return unlink(name);
  });
  const cancellation = f.queue.cancelWaiting(id, A);
  await eventually(() => blocked);
  f.advance(48 * 3600000);
  f.queue.resumeWaiting();
  release();
  await cancellation;
  await eventually(() => !f.queue.runtime.has(id));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].summary.cancelled, 1);
  assert.equal(f.reports[0].summary.failed, 1);
  assert.deepEqual(await f.files(), []);
  assert.deepEqual(f.attempts, [A,B]);
});

for (const damage of ['image','target','key','interruption','authorization']) {
  test('ineligible recovery (' + damage + ') cleans only owned files and never sends', async t => {
    const f = await fixture(t);
    const id = await f.submit();
    await f.stop();
    const files = await f.files(), job = f.saved.get(JOURNAL_KEY).jobs[0];
    const blob = path.join(f.root, files.find(name => name.endsWith('.bin')));
    if (damage === 'image') {
      const data = await fs.readFile(blob); data[32] ^= 1; await fs.writeFile(blob, data);
    } else if (damage === 'target') {
      job.results[0].frameId = B; f.frames = [B];
    } else if (damage === 'key') {
      f.saved.delete('frameo_deferred_secret_v1');
    } else if (damage === 'interruption') {
      job.results[0].status = 'running';
    } else {
      await fs.unlink(path.join(f.root, files.find(name => name.endsWith('.ok'))));
    }
    await fs.writeFile(path.join(f.root, 'unrelated.bin'), 'do not remove');
    await f.start();
    assert.equal(f.queue.pendingCount(), 0);
    assert.equal((await f.job(id)).status, damage === 'interruption' ? 'uncertain' : 'failed');
    assert.equal(f.attempts.length, 1);
    assert.deepEqual(await f.files(), ['unrelated.bin']);
  });
}
