'use strict';

const { randomUUID } = require('node:crypto');
const { publicName, coded } = require('./frameo-groups');
const { TransferJournal, reasonCode, REASON_KEYS, summary, jobStatus } = require('./transfer-journal');
const { validateMediaId } = require('./frameo-engine');

const PEER = /^[a-f0-9]{64}$/i;
const MAX_MANUAL_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_MEMORY = 20 * 1024 * 1024;
const MAX_DEFERRED_JOBS = 4;
const MAX_DEFERRED_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_PHOTOS = 24;
const BATCH_IDLE_MS = 60 * 60 * 1000;
const DEFAULT_RETRY_MINUTES = 120;
const minutesOrDefault = value => Number.isInteger(value) && value >= 1 && value <= 1440 ? value : DEFAULT_RETRY_MINUTES;
// Keep even the longest supported cadence (1 440 min) eligible for a retry.
const DEFERRED_TTL_MS = 48 * 60 * 60 * 1000;
const OFFLINE_BEFORE_SEND = new Set(['FRAME_UNAVAILABLE', 'CONNECTION_FAILED', 'CONNECTION_REFUSED', 'TIMEOUT']);
function interruptible(promise, signal) {
  if (signal.aborted) return Promise.reject(coded('TRANSFER_CANCELLED'));
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(coded('TRANSFER_CANCELLED')); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

class FrameoTransfers {
  constructor(app, { now = () => Date.now(), flowTimeoutMs = 25000, retryMs, deferredTtlMs = DEFERRED_TTL_MS } = {}) {
    this.app = app; this.now = now; this.flowTimeoutMs = flowTimeoutMs;
    this.journal = new TransferJournal(app, { now }); this.ready = this.journal.ready;
    this.queue = []; this.runtime = new Map(); this.batches = new Map(); this.sourceMemory = 0;
    this.closed = false; this.draining = false; this.active = null;
    this.retryMs = retryMs; this.deferredTtlMs = deferredTtlMs; this.retryTimer = null;
    this.deferredCleanupFailed = false;
    this.app.transferQueue = this.queue;
  }
  stamp() { return new Date(this.now()).toISOString(); }
  devices() { return this.app.getDevices(); }
  assertOpen() { if (this.closed || this.app.stopping) throw coded('TRANSFER_CANCELLED'); }
  async targets({ frameId, groupId } = {}) {
    this.assertOpen();
    if (Boolean(frameId) === Boolean(groupId)) throw coded('TRANSFER_TARGET_INVALID');
    let ids, targetName;
    if (groupId) {
      const group = await this.app.groups.get(groupId);
      ids = group.frameIds; targetName = group.name;
      if (!ids.length) throw coded('GROUP_EMPTY');
    } else {
      if (typeof frameId !== 'string' || !PEER.test(frameId)) throw coded('TRANSFER_TARGET_INVALID');
      const device = this.devices().find(value => String(value.getData().id).toLowerCase() === frameId.toLowerCase());
      if (!device) throw coded('TRANSFER_TARGET_INVALID');
      ids = [frameId.toLowerCase()]; targetName = publicName(device.getName()) || 'Frameo';
    }
    const devices = this.devices();
    return { targetName, targets: [...new Set(ids)].map(frameId => {
      const device = devices.find(value => String(value.getData().id).toLowerCase() === frameId);
      return { frameId, name: publicName(device?.getName()) || 'Frameo' };
    }) };
  }
  async start(target) {
    await this.ready;
    const snapshot = await this.targets(target);
    for (const [id, batch] of this.batches) if (batch.expiresAt <= this.now()) await this.finishBatch(id);
    if (this.batches.size >= 8) throw coded('QUEUE_FULL');
    const batchId = randomUUID();
    const batch = { ...snapshot, id: batchId, closed: false, submitted: 0, pending: 0, results: [], removed: new Set() };
    this.batches.set(batchId, batch); this.touchBatch(batch);
    return { batchId, ...JSON.parse(JSON.stringify(snapshot)) };
  }
  touchBatch(batch) {
    if (batch.closed) return;
    clearTimeout(batch.timer);
    batch.expiresAt = this.now() + BATCH_IDLE_MS;
    batch.timer = setTimeout(() => { void this.finishBatch(batch.id); }, BATCH_IDLE_MS);
    batch.timer.unref?.();
  }
  async finishBatch(batchId) {
    const batch = this.batches.get(batchId);
    if (batch) {
      clearTimeout(batch.timer); this.batches.delete(batchId);
      batch.closed = true; this.completeBatch(batch);
    }
    return { closed: true };
  }
  completeBatch(batch) {
    if (batch.completed || !batch.closed || batch.pending || !batch.submitted || this.closed || this.app.stopping) return;
    batch.completed = true;
    const { id, targetName, results, initiator = 'manual' } = batch;
    const report = { id, targetName, initiator, completedAt: this.stamp(), photoCount: batch.submitted,
      results, summary: summary(results), status: jobStatus(results) };
    void Promise.resolve().then(() => {
      if (!this.closed && !this.app.stopping) return this.app.onBatchComplete?.(report);
    }).catch(() => this.app.log('Frameo batch completion Flow failed.'));
  }
  requireBatch(batchId) {
    this.assertOpen();
    const batch = typeof batchId === 'string' && this.batches.get(batchId);
    if (!batch || batch.expiresAt <= this.now()) throw coded('TRANSFER_BATCH_EXPIRED');
    if (!batch.targets.length) throw coded('GROUP_EMPTY');
    if (batch.submitted >= MAX_BATCH_PHOTOS) throw coded('QUEUE_FULL');
    this.touchBatch(batch);
    return batch;
  }
  enqueueUploadedFile(input, image, cleanup) {
    if (typeof image?.getStream !== 'function' || typeof cleanup !== 'function') return Promise.reject(coded('TRANSFER_SOURCE_INVALID'));
    return this.enqueue(input, { kind: 'upload', value: image, cleanup }, 'manual');
  }
  async enqueueManual(input = {}) {
    const hasUrl = typeof input.url === 'string';
    const hasData = typeof input.data === 'string';
    if (hasUrl === hasData) throw coded('TRANSFER_SOURCE_INVALID');
    if (hasData && (input.data.length > Math.ceil(MAX_MANUAL_BYTES / 3) * 4 || !['image/jpeg', 'image/png'].includes(input.mime))) throw coded('IMAGE_TOO_LARGE');
    return this.enqueue(input, hasUrl ? { kind: 'url', value: input.url } : { kind: 'base64', value: input.data, mime: input.mime }, 'manual');
  }
  async enqueueFlow(target, kind, source, options = {}) {
    if (!['url', 'image'].includes(kind) || (kind === 'url' && typeof source !== 'string') || (kind === 'image' && typeof source?.getStream !== 'function')) throw coded('TRANSFER_SOURCE_INVALID');
    return this.enqueue({ ...target, caption: options.caption, defer: options.defer ?? target?.defer,
      fit: options.scale ? options.scale !== 'fill' : options.fit === true }, { kind, value: source }, 'flow');
  }
  async enqueue(input, source, initiator) {
    await this.ready; this.assertOpen();
    let center;
    if (input.center !== undefined && input.fit !== true) {
      if (initiator !== 'manual' || source.kind === 'url' || !Array.isArray(input.center) || input.center.length !== 2
        || !Array.from(input.center).every(value => Number.isFinite(value) && value >= 0 && value <= 1)) throw coded('TRANSFER_SOURCE_INVALID');
      center = input.center.slice();
    }
    if (this.runtime.size >= 8) throw coded('QUEUE_FULL');
    let snapshot, batch;
    if (input.batchId) {
      batch = this.requireBatch(input.batchId);
      snapshot = { targetName: batch.targetName, targets: batch.targets.map(value => ({ ...value })) };
    } else snapshot = await this.targets(input);
    this.assertOpen();
    if (this.runtime.size >= 8) throw coded('QUEUE_FULL');
    const reserved = source.kind === 'base64' ? source.value.length : 0;
    if (this.sourceMemory + reserved > MAX_SOURCE_MEMORY) throw coded('QUEUE_FULL');
    this.sourceMemory += reserved;
    const job = { id: randomUUID(), initiator, source: source.kind === 'url' ? 'url' : 'image', createdAt: this.stamp(),
      targetName: snapshot.targetName, status: 'queued', phase: 'queued', results: snapshot.targets.map(value => ({ ...value, status: 'queued' })) };
    let resolve;
    const done = new Promise(value => { resolve = value; });
    const runtime = { job, source, caption: typeof input.caption === 'string' ? Array.from(input.caption).slice(0, 1000).join('') : '',
      fit: input.fit === true, center, reserved, controller: new AbortController(), done, resolve, notified: new Set(), batch,
      removed: batch?.removed || new Set(), defer: input.defer === undefined || input.defer === true, prepared: null, waitingBytes: 0, retryAt: null };
    if (batch) { batch.submitted++; batch.pending++; }
    this.runtime.set(job.id, runtime);
    try { await this.journal.create(job); }
    catch (error) {
      this.runtime.delete(job.id); this.sourceMemory -= reserved;
      if (batch) { batch.submitted--; batch.pending--; this.completeBatch(batch); }
      throw error;
    }
    if (this.closed || this.app.stopping) {
      await this.cancelRuntime(runtime); return { jobId: job.id };
    }
    this.queue.push(runtime); void this.drain();
    return { jobId: job.id };
  }
  async checkpoint(job) { await this.journal.update(job); }
  async drain() {
    if (this.draining || this.closed) return;
    this.draining = true; this.app.activeTransfer = true;
    try {
      while (this.queue.length && !this.closed) {
        const runtime = this.queue.shift(); this.active = runtime;
        try {
          await this.run(runtime);
          if (runtime.job.results.some(result => result.status === 'waiting')) {
            if (this.closed || this.app.stopping || runtime.controller.signal.aborted) throw coded('TRANSFER_CANCELLED');
            runtime.job.phase = 'waiting';
            await this.checkpoint(runtime.job);
            if (this.closed || this.app.stopping || runtime.controller.signal.aborted) throw coded('TRANSFER_CANCELLED');
            runtime.retryAt = this.nextDue(runtime);
            this.scheduleRetry();
          }
        } catch (error) {
          for (const result of runtime.job.results) {
            if (result.status === 'running') { result.status = 'uncertain'; result.code = 'SEND_UNVERIFIED'; }
            else if (['queued', 'waiting'].includes(result.status)) this.failPending(result, reasonCode(error));
            if (!result.completedAt) result.completedAt = this.stamp();
          }
        }
        if (runtime.retryAt === null) await this.settle(runtime);
        this.active = null;
      }
    } finally { this.draining = false; this.app.activeTransfer = false; this.scheduleRetry(); }
  }
  async run(runtime) {
    const { job, controller } = runtime;
    const resuming = runtime.prepared !== null;
    if (resuming) {
      if (this.app.permissionTask) await interruptible(this.app.permissionTask.catch(() => {}), controller.signal);
      if (this.expireWaiting(runtime)) return;
    }
    if (!resuming) {
      job.phase = 'preparing'; job.startedAt = this.stamp(); await this.checkpoint(job);
      if (this.app.permissionTask) await interruptible(this.app.permissionTask.catch(() => {}), controller.signal);
      if (controller.signal.aborted) throw coded('TRANSFER_CANCELLED');
      const source = runtime.source;
      try {
        if (source.kind === 'url') runtime.prepared = await this.app.engine.prepareUrl(source.value, { signal: controller.signal });
        else if (source.kind === 'base64') runtime.prepared = await this.app.engine.prepareBase64(source.value, source.mime, { signal: controller.signal });
        else runtime.prepared = await this.app.engine.prepareImage(source.value, { signal: controller.signal });
      } finally {
        await this.releaseSource(runtime);
      }
    }
    job.phase = 'sending';
    const results = resuming ? [this.retryRecipient(runtime)].filter(Boolean) : job.results;
    for (const result of results) {
      if (controller.signal.aborted || this.closed || this.app.stopping) throw coded('TRANSFER_CANCELLED');
      const device = this.devices().find(value => String(value.getData().id).toLowerCase() === result.frameId);
      if (!device || device.stopped || runtime.removed.has(result.frameId)) { this.failPending(result, 'FRAME_UNKNOWN'); await this.checkpoint(job); continue; }
      if (['refresh', 'permission'].includes(device.operation?.kind)) await interruptible(device.operation.promise.catch(() => {}), controller.signal);
      if (controller.signal.aborted) throw coded('TRANSFER_CANCELLED');
      // Cancellation or a settings change can happen during the device lock.
      if (resuming && (this.expireWaiting(runtime) || result.status !== 'waiting' || Date.parse(result.nextRetryAt) > this.now())) break;
      result.status = 'running';
      delete result.nextRetryAt; delete result.code;
      if (resuming) this.notifyPending(result.frameId);
      try { await this.checkpoint(job); }
      catch (error) { result.status = 'failed'; result.code = 'TRANSFER_JOURNAL_FAILED'; throw error; }
      if (resuming && this.now() >= runtime.expiresAt) {
        this.failPending(result, 'TRANSFER_DEFERRED_EXPIRED'); this.expireWaiting(runtime); break;
      }
      if (controller.signal.aborted || this.closed || this.app.stopping) {
        result.status = 'failed'; result.code = 'TRANSFER_CANCELLED'; throw coded('TRANSFER_CANCELLED');
      }
      if (runtime.removed.has(result.frameId) || device.stopped) {
        this.failPending(result, 'FRAME_UNKNOWN'); await this.checkpoint(job); continue;
      }
      let confirmedReceipt = null, acceptingReceipt = true;
      result.attempts = (result.attempts || 0) + 1;
      const onConfirmedReceipt = receipt => {
        // This closure belongs to this exact job, frame and sendPrepared call.
        // Never infer success from the device's unrelated historical receipt.
        if (!acceptingReceipt || receipt?.confirmed !== true) return;
        try {
          const mediaId = validateMediaId(receipt.mediaId);
          const at = typeof receipt.at === 'string' && receipt.at.length <= 40
            && Number.isFinite(Date.parse(receipt.at)) ? receipt.at : this.stamp();
          confirmedReceipt = { confirmed: true, mediaId, at };
        } catch { /* An incomplete callback cannot establish this exact receipt. */ }
      };
      const received = receipt => {
        result.status = 'succeeded'; result.completedAt = this.stamp(); delete result.code;
        try { if (receipt.mediaId) result.mediaId = validateMediaId(receipt.mediaId); } catch {}
        runtime.notified.add(result.frameId);
        this.emit(this.app.photoReceived, device, { received_at: receipt.at || this.stamp() });
      };
      try {
        const receipt = await interruptible(device.sendPrepared(runtime.prepared, { caption: runtime.caption,
          fit: runtime.fit, ...(runtime.center ? { center: runtime.center } : {}), signal: controller.signal, onConfirmedReceipt }), controller.signal);
        if (receipt?.confirmed !== true) throw coded('SEND_UNCONFIRMED');
        received(confirmedReceipt || receipt);
      } catch (error) {
        if (confirmedReceipt) received(confirmedReceipt);
        else {
          const canDefer = runtime.defer && !controller.signal.aborted && error?.beforeSend === true && OFFLINE_BEFORE_SEND.has(error.code);
          if (canDefer && await this.retain(runtime) && !runtime.removed.has(result.frameId)) {
            result.status = 'waiting'; result.code = reasonCode(error); delete result.completedAt;
            const delay = this.retryDelay(device);
            result.nextRetryAt = new Date(Math.min(this.now() + delay, runtime.expiresAt)).toISOString();
            this.notifyPending(result.frameId);
            this.expireWaiting(runtime);
          } else {
            result.code = controller.signal.aborted ? 'SEND_UNVERIFIED' : !canDefer ? reasonCode(error) :
              runtime.removed.has(result.frameId) ? 'FRAME_UNKNOWN' : 'TRANSFER_DEFERRED_LIMIT';
            result.status = ['SEND_UNVERIFIED', 'SEND_UNCONFIRMED'].includes(result.code) ? 'uncertain' : 'failed';
            result.completedAt = this.stamp();
            runtime.notified.add(result.frameId);
            if (!runtime.removed.has(result.frameId)) this.emit(this.app.photoFailed, device, { reason: this.app.homey.__(REASON_KEYS[result.code] || 'errors.send_failed') });
          }
        }
      } finally {
        // A receipt arriving after the terminal decision cannot rewrite it.
        acceptingReceipt = false;
      }
      await this.checkpoint(job);
    }
  }
  async retain(runtime) {
    if (runtime.waitingBytes) return true;
    if (this.deferredCleanupFailed) return false;
    const retained = [...this.runtime.values()].filter(value => value.waitingBytes);
    if (retained.length >= MAX_DEFERRED_JOBS) return false;
    let size;
    try { size = await this.app.engine.preparedSize(runtime.prepared); } catch { return false; }
    if (this.closed || this.app.stopping || !Number.isSafeInteger(size) || size < 1 || size > MAX_MANUAL_BYTES
      || retained.reduce((total, value) => total + value.waitingBytes, size) > MAX_DEFERRED_BYTES) return false;
    runtime.waitingBytes = size;
    runtime.expiresAt = Date.parse(runtime.job.createdAt) + this.deferredTtlMs;
    runtime.job.expiresAt = new Date(runtime.expiresAt).toISOString();
    return true;
  }
  retryDelay(device) {
    if (Number.isFinite(this.retryMs) && this.retryMs > 0) return this.retryMs;
    let minutes;
    try { minutes = device?.getSetting?.('retry_minutes'); } catch { /* Upgrade or device removal. */ }
    return minutesOrDefault(minutes) * 60000;
  }
  pendingCount(frameId) {
    if (frameId !== undefined && (typeof frameId !== 'string' || !PEER.test(frameId))) return 0;
    const id = frameId?.toLowerCase();
    let waiting = 0;
    for (const { job } of this.runtime.values()) {
      for (const item of job.results) if (item.status === 'waiting' && (!id || item.frameId === id)) waiting++;
    }
    return waiting;
  }
  deferredStats() {
    const retained = [...this.runtime.values()].filter(item => item.waitingBytes);
    return { jobs: retained.length, maxJobs: MAX_DEFERRED_JOBS, bytes: retained.reduce((n, item) => n + item.waitingBytes, 0),
      maxBytes: MAX_DEFERRED_BYTES, ttlMs: this.deferredTtlMs, waiting: this.pendingCount(), cleanupFailed: this.deferredCleanupFailed };
  }
  notifyPending(frameId) {
    // SDK writes and any UI consumers are best effort and must never block the queue.
    void Promise.resolve().then(() => {
      if (this.closed || this.app.stopping) return;
      const device = this.devices().find(value => !value.stopped && String(value.getData().id).toLowerCase() === frameId);
      return device?.updatePendingCount?.();
    }).catch(() => this.app.log('Frameo pending count update failed.'));
  }
  failPending(result, code) {
    const waiting = result.status === 'waiting';
    result.status = 'failed'; result.code = code; result.completedAt = this.stamp();
    delete result.nextRetryAt;
    if (waiting) this.notifyPending(result.frameId);
  }
  expireWaiting(runtime) {
    if (this.now() < runtime.expiresAt) return false;
    for (const result of runtime.job.results) if (result.status === 'waiting') {
      this.failPending(result, 'TRANSFER_DEFERRED_EXPIRED');
    }
    return true;
  }
  nextDue(runtime) {
    const times = runtime.job.results.filter(item => item.status === 'waiting').map(item => Date.parse(item.nextRetryAt));
    return times.length ? Math.min(runtime.expiresAt, ...times) : null;
  }
  retryRecipient(runtime) {
    // Claim one due recipient at a time. Other frames keep their own clocks.
    return runtime.job.results.filter(item => item.status === 'waiting' && Date.parse(item.nextRetryAt) <= this.now())
      .sort((a, b) => Date.parse(a.nextRetryAt) - Date.parse(b.nextRetryAt))[0];
  }
  scheduleRetry() {
    clearTimeout(this.retryTimer); this.retryTimer = null;
    if (this.closed || this.app.stopping) return;
    const busy = this.draining || this.queue.length;
    const due = Math.min(...[...this.runtime.values()].filter(value => value.retryAt !== null)
      .map(value => busy ? value.expiresAt : value.retryAt));
    if (!Number.isFinite(due)) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.resumeWaiting(); }, Math.max(0, due - this.now()));
    this.retryTimer.unref();
  }
  resumeWaiting() {
    if (this.closed || this.app.stopping) return;
    for (const runtime of this.runtime.values()) if (runtime.retryAt !== null && this.expireWaiting(runtime)) {
      runtime.retryAt = null;
      runtime.expiring = true;
      void this.settle(runtime);
    }
    if (this.draining || this.queue.length) { this.scheduleRetry(); return; }
    const now = this.now();
    const runtime = [...this.runtime.values()].filter(value => value.retryAt !== null && value.retryAt <= now)
      .sort((a, b) => a.retryAt - b.retryAt)[0];
    if (!runtime) { this.scheduleRetry(); return; }
    runtime.retryAt = null;
    this.queue.push(runtime);
    void this.drain();
  }
  reschedule(frameId, delay) {
    if (this.closed || this.app.stopping || typeof frameId !== 'string' || !PEER.test(frameId)) return 0;
    const now = this.now(), id = frameId.toLowerCase();
    let scheduled = 0;
    for (const runtime of this.runtime.values()) {
      const item = runtime.job.results.find(result => result.frameId === id && result.status === 'waiting');
      if (!item || runtime.expiresAt <= now || (delay === 0 && Date.parse(item.nextRetryAt) <= now)) continue;
      const next = new Date(Math.min(now + delay, runtime.expiresAt)).toISOString();
      if (next === item.nextRetryAt) continue;
      item.nextRetryAt = next; scheduled++;
      if (runtime.retryAt !== null) runtime.retryAt = this.nextDue(runtime);
      // A restart never replays this work. A write failure here changes only
      // the historical schedule, not the proof needed before each send.
      void this.checkpoint(runtime.job).catch(() => this.app.log('Frameo retry time could not be saved.'));
    }
    this.scheduleRetry();
    return scheduled;
  }
  frameReachable(frameId) { this.reschedule(frameId, 0); }
  retryIntervalChanged(frameId, minutes) { return this.reschedule(frameId, minutesOrDefault(minutes) * 60000); }
  async forceRetry(frameId) {
    this.assertOpen();
    if (typeof frameId !== 'string' || !PEER.test(frameId)) throw coded('TRANSFER_TARGET_INVALID');
    return { scheduled: this.reschedule(frameId, 0) };
  }
  async cancelFrame(frameId) {
    if (typeof frameId !== 'string' || !PEER.test(frameId)) throw coded('TRANSFER_TARGET_INVALID');
    const id = frameId.toLowerCase(), pending = [];
    // Fence already queued work too. A re-pair with the same ID must not
    // inherit an old photo. In-flight sends keep their own receipt handling.
    for (const batch of this.batches.values()) {
      if (batch.targets.some(target => target.frameId === id)) batch.removed.add(id);
    }
    for (const runtime of this.runtime.values()) {
      const item = runtime.job.results.find(result => result.frameId === id);
      if (!item) continue;
      runtime.removed.add(id);
      if (item.status === 'waiting' && !this.closed && !this.app.stopping) {
        pending.push(this.cancelWaiting(runtime.job.id, id));
      }
    }
    return { cancelled: (await Promise.all(pending)).reduce((count, result) => count + result.cancelled, 0) };
  }
  async cancelWaiting(jobId, frameId) {
    this.assertOpen();
    if (frameId !== undefined && (typeof frameId !== 'string' || !PEER.test(frameId))) throw coded('TRANSFER_TARGET_INVALID');
    const id = frameId?.toLowerCase();
    const runtime = this.runtime.get(jobId);
    let cancelled = 0;
    if (runtime) {
      for (const item of runtime.job.results) {
        if (item.status !== 'waiting' || (id && item.frameId !== id)) continue;
        this.failPending(item, 'TRANSFER_CANCELLED'); cancelled++;
      }
      if (cancelled) {
        // The active worker owns its source until it returns, including when
        // another member of this group is still sending.
        if (runtime.retryAt !== null) {
          runtime.retryAt = this.nextDue(runtime);
          if (runtime.retryAt === null) {
            runtime.expiring = true;
            await this.settle(runtime); this.scheduleRetry();
            return { cancelled, job: this.journal.public(runtime.job) };
          }
        }
        this.scheduleRetry();
        await this.checkpoint(runtime.job);
      }
    }
    return { cancelled, job: (await this.get(jobId)).job };
  }
  emit(card, device, tokens) {
    // Delivery is already confirmed; a consumer Flow must not change or delay
    // that receipt, including when its trigger Promise never settles.
    if (this.closed || this.app.stopping) return;
    void Promise.resolve().then(() => {
      if (!this.closed && !this.app.stopping) return card?.trigger(device, tokens);
    }).catch(() => this.app.log('Frameo transfer Flow trigger failed.'));
  }
  async releaseSource(runtime) {
    const source = runtime.source; runtime.source = null;
    this.sourceMemory -= runtime.reserved; runtime.reserved = 0;
    if (source?.cleanup) {
      try { await source.cleanup(); } catch { this.app.log('Frameo uploaded source cleanup failed.'); }
    }
  }
  async settle(runtime) {
    await this.releaseSource(runtime); runtime.caption = '';
    if (runtime.prepared) {
      try { await this.app.engine.disposePrepared(runtime.prepared); }
      catch {
        if (runtime.waitingBytes) this.deferredCleanupFailed = true;
        this.app.log('Frameo temporary source cleanup failed.');
      }
      runtime.prepared = null; runtime.waitingBytes = 0;
    }
    runtime.job.phase = 'done'; runtime.job.completedAt = this.stamp();
    try { await this.checkpoint(runtime.job); } catch { runtime.job.journalError = true; this.app.log('Frameo transfer journal could not be saved.'); }
    // Source preparation can fail before the per-frame loop. Preserve the
    // failure Flow for every affected frame without emitting it twice or
    // starting new consumer Flows during shutdown/restart recovery.
    if (!this.closed && !this.app.stopping) for (const result of runtime.job.results) {
      if (!['failed', 'uncertain'].includes(result.status) || runtime.notified.has(result.frameId) || runtime.removed.has(result.frameId)) continue;
      const device = this.devices().find(value => !value.stopped && String(value.getData().id).toLowerCase() === result.frameId);
      if (!device) continue;
      runtime.notified.add(result.frameId);
      this.emit(this.app.photoFailed, device, { reason: this.app.homey.__(REASON_KEYS[result.code] || 'errors.send_failed') });
    }
    this.runtime.delete(runtime.job.id);
    const { job } = runtime;
    // Retain only bounded, non-media outcome data (24 photos x 64 targets).
    const batch = runtime.batch || { id: job.id, targetName: job.targetName, initiator: job.initiator,
      pending: 1, submitted: 1, closed: true, results: [] };
    batch.results.push(...job.results.map(({ frameId, name, status, code }) => ({ frameId, name, status, ...(code ? { code } : {}) })));
    batch.pending--;
    if (batch.closed) this.completeBatch(batch);
    else this.touchBatch(batch);
    runtime.resolve(this.journal.public(runtime.job));
  }
  async cancelRuntime(runtime) {
    runtime.controller.abort();
    for (const result of runtime.job.results) {
      if (result.status === 'running') { result.status = 'uncertain'; result.code = 'SEND_UNVERIFIED'; }
      else if (['queued', 'waiting'].includes(result.status)) this.failPending(result, 'TRANSFER_CANCELLED');
    }
    await this.releaseSource(runtime);
    await this.settle(runtime);
  }
  get(jobId) { return this.journal.get(jobId); }
  async history() { return { ...await this.journal.history(), deferred: this.deferredStats() }; }
  clear() { return this.journal.clear(); }
  async waitFor(jobId, { timeoutMs = this.flowTimeoutMs } = {}) {
    const runtime = this.runtime.get(jobId);
    let timer;
    const finished = runtime ? runtime.done : this.get(jobId).then(value => value.job);
    const limit = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = coded('TRANSFER_STILL_RUNNING'); error.jobId = jobId;
        error.message = this.app.homey.__('errors.transfer_pending', { job: jobId.slice(0, 8) }); reject(error);
      }, timeoutMs);
    });
    let job;
    try { job = await Promise.race([finished, limit]); } finally { clearTimeout(timer); }
    if (job.status === 'succeeded') return job;
    const counts = summary(job.results);
    const failures = job.results.filter(value => value.status !== 'succeeded').slice(0, 3).map(value =>
      `${publicName(value.name, 32)}: ${this.app.homey.__(REASON_KEYS[value.code] || 'errors.send_failed')}`).join(' · ');
    const error = coded('TRANSFER_INCOMPLETE'); error.jobId = job.id;
    error.message = this.app.homey.__('errors.transfer_incomplete', { success: counts.succeeded, total: counts.total,
      failed: counts.failed, uncertain: counts.uncertain }) + ' ' + Array.from(failures).slice(0, 300).join('');
    throw error;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    if (this.active) this.active.controller.abort();
    const waiting = [...this.runtime.values()].filter(runtime => runtime.retryAt !== null);
    const expiring = [...this.runtime.values()].filter(runtime => runtime.expiring);
    for (const runtime of [...this.queue.splice(0), ...waiting]) await this.cancelRuntime(runtime);
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
    if (this.active) await this.active.done;
    await Promise.all(expiring.map(runtime => runtime.done));
  }
}

module.exports = { FrameoTransfers };
