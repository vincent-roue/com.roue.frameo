'use strict';

const Homey = require('homey');

const validInterval = value => Number.isInteger(value) && value >= 1 && value <= 1440;
const validCount = value => Number.isSafeInteger(value) && value >= 0;

class QueueDevice extends Homey.Device {
  async onInit() {
    this.stopped = false;
    this.publication = Promise.resolve();
    this.lastCount = undefined;
    this.lastReady = undefined;
    this.lastLive = undefined;
    this.lastStatus = undefined;
    this.registerCapabilityListener('frameo_retry', async () => {
      await this.retryPending();
      return true;
    });
    await this.syncStatus();
  }

  currentQueue() {
    if (this.stopped || this.homey.app.stopping) return null;
    const id = this.getData().id;
    const queue = this.homey.app.relay?.get(id);
    return queue?.id === id ? queue : null;
  }

  pendingCount() {
    const waiting = this.currentQueue()?.waiting;
    return validCount(waiting) ? waiting : 0;
  }

  async retryPending() {
    const queue = this.currentQueue();
    if (!queue) throw new Error(this.homey.__('relay.unavailable'));
    if (!this.retryTask) {
      this.retryTask = Promise.resolve().then(() => this.homey.app.relay.retry(queue.id))
        .catch(() => { throw new Error(this.homey.__('relay.failed')); })
        .finally(() => { this.retryTask = null; });
    }
    return this.retryTask;
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys && !changedKeys.includes('retry_minutes')) return;
    const minutes = newSettings.retry_minutes;
    if (!validInterval(minutes)) throw new Error(this.homey.__('errors.retry_invalid'));
    const queue = this.currentQueue();
    if (!queue) throw new Error(this.homey.__('relay.unavailable'));
    if (queue.intervalMinutes === minutes) return;
    // The relay can publish a fresh snapshot while this SDK write is pending.
    this.changingInterval = true;
    try { await this.homey.app.relay.setIntervalMinutes(queue.id, minutes); }
    catch { throw new Error(this.homey.__('relay.failed')); }
    finally { this.changingInterval = false; }
  }

  notify(card, tokens) {
    // A consumer Flow must not delay publication or relay communication.
    void Promise.resolve().then(() => {
      if (!this.stopped && !this.homey.app.stopping) return card?.trigger(this, tokens);
    }).catch(() => this.error('Queue Flow notification failed.'));
  }

  async syncStatus() {
    if (this.stopped || this.homey.app.stopping) return;
    const queue = this.currentQueue();
    // Capture each transition before queuing SDK writes, even for a burst of
    // events. A missing relay says nothing about the previous queue length.
    const snapshot = { live: Boolean(queue), ready: queue?.ready === true,
      waiting: queue?.waiting, minutes: queue?.intervalMinutes };
    this.publication = (this.publication || Promise.resolve()).catch(() => {})
      .then(() => this.publishStatus(snapshot));
    return this.publication;
  }

  async publishStatus({ live, ready, waiting, minutes }) {
    if (this.stopped || this.homey.app.stopping) return;
    const status = this.homey.__(!live ? 'relay.unavailable' : ready ? 'relay.ready' : 'relay.offline');
    // Keep retry and settings available as long as the relay itself is live.
    if (this.lastLive !== live) {
      if (live) await this.setAvailable();
      else await this.setUnavailable(status);
      this.lastLive = live;
    }
    if (this.lastStatus !== status) {
      await this.setCapabilityValue('frameo_frame_status', status);
      this.lastStatus = status;
    }
    if (this.lastReady !== undefined && this.lastReady !== ready) {
      this.notify(this.homey.app.relayStatusChanged, { ready });
    }
    this.lastReady = ready;
    if (live && validCount(waiting) && this.lastCount !== waiting) {
      await this.setCapabilityValue('measure_frameo_pending', waiting);
      if (this.lastCount !== undefined) this.notify(this.homey.app.externalPendingChanged, { count: waiting });
      this.lastCount = waiting;
    }
    if (live && validInterval(minutes) && !this.changingInterval && this.getSetting('retry_minutes') !== minutes) {
      await this.setSettings({ retry_minutes: minutes });
    }
  }

  async onDeleted() { this.stopped = true; }
  async onUninit() { this.stopped = true; }
}

module.exports = QueueDevice;
