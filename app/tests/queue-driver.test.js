'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const directory = path.resolve(__dirname, '../drivers/queue');
const A = '10'.repeat(32), B = '12'.repeat(32);
const queue = { id: A, name: 'Photos', intervalMinutes: 120, waiting: 3, ready: true };
const tick = () => new Promise(resolve => setImmediate(resolve));

function load(filename) {
  const local = { exports: {} };
  const requireSdk = name => {
    assert.equal(name, 'homey');
    return { Driver: class {}, Device: class {} };
  };
  new Function('module', 'require', fs.readFileSync(path.join(directory, filename), 'utf8'))(local, requireSdk);
  return local.exports;
}
const Driver = load('driver.js');
const Device = load('device.js');

function fixture(initial = queue) {
  const state = { queue: initial && { ...initial } }, settings = { retry_minutes: 120 };
  const calls = [], events = [], listeners = {}, capabilities = {}, availability = [], logs = [];
  const device = new Device();
  const relay = {
    get(id) { assert.equal(id, A); return state.queue; },
    async retry(id) { calls.push(['retry', id]); return { scheduled: 2 }; },
    async setIntervalMinutes(id, minutes) {
      calls.push(['interval', id, minutes]); state.queue.intervalMinutes = minutes;
      await device.syncStatus();
    },
  };
  const card = name => ({ async trigger(target, tokens) {
    assert.equal(target, device); events.push([name, tokens]);
  } });
  const app = { relay, externalPendingChanged: card('count'), relayStatusChanged: card('service') };
  Object.assign(device, {
    homey: { app, __: key => key },
    getData: () => ({ id: A }),
    getSetting: key => settings[key],
    async setSettings(values) { calls.push(['settings', values]); Object.assign(settings, values); },
    registerCapabilityListener(name, handler) { listeners[name] = handler; },
    async setCapabilityValue(id, value) { capabilities[id] = value; },
    async setAvailable() { availability.push(true); },
    async setUnavailable(message) { availability.push(message); },
    error(message) { logs.push(message); },
  });
  return { app, device, state, settings, relay, calls, events, listeners, capabilities, availability, logs };
}

test('external queue driver pairs through standard SDK templates and exposes only queue controls', async () => {
  const manifest = require('../drivers/queue/driver.compose.json');
  assert.equal(manifest.name.fr, 'File externe');
  assert.deepEqual(manifest.pair.map(step => step.template), ['list_devices', 'add_devices']);
  assert.deepEqual(manifest.capabilities, ['measure_frameo_pending', 'frameo_frame_status', 'frameo_retry']);
  for (const id of manifest.capabilities) assert(fs.existsSync(path.resolve(directory, '../../.homeycompose/capabilities', id + '.json')));
  assert(fs.existsSync(path.join(directory, 'assets/icon.svg')));
  for (const asset of Object.values(manifest.images)) assert(fs.existsSync(path.join(directory, '../..', asset)));
  const [interval] = manifest.settings;
  assert.equal(interval.id, 'retry_minutes');
  assert.deepEqual([interval.min, interval.max, interval.step, interval.value], [1, 1440, 1, 120]);
  const driver = new Driver();
  driver.getDevices = () => [{ getData: () => ({ id: B }) }];
  driver.homey = { app: {} };
  assert.deepEqual(await driver.onPairListDevices(), []);
  driver.homey.app.relay = { list: () => [
    { ...queue, id: B }, { ...queue, id: 'invalid' }, { ...queue, name: '' },
    { ...queue, intervalMinutes: 0 }, { ...queue, ready: false, extra: 'internal' }, queue,
  ] };
  assert.deepEqual(await driver.onPairListDevices(), [{ name: 'Photos', data: { id: A }, settings: { retry_minutes: 120 } }]);
});

test('delivery service outage keeps the relay available, and pending counts and availability fire on changes only', async () => {
  const f = fixture();
  await f.device.onInit();
  await f.device.syncStatus();
  assert.equal(f.device.pendingCount(), 3);
  assert.deepEqual(f.availability, [true]);
  assert.deepEqual(f.capabilities, { frameo_frame_status: 'relay.ready', measure_frameo_pending: 3 });
  assert.deepEqual(f.events, []);
  f.state.queue.ready = false;
  await f.device.syncStatus();
  await f.device.syncStatus();
  assert.deepEqual(f.availability, [true]);
  assert.equal(f.capabilities.frameo_frame_status, 'relay.offline');
  assert.equal(await f.listeners.frameo_retry(), true);
  assert.deepEqual(f.calls, [['retry', A]]);
  f.state.queue.waiting = 1;
  await f.device.syncStatus();
  await f.device.syncStatus();
  assert.equal(f.capabilities.measure_frameo_pending, 1);
  assert.deepEqual(f.events, [['service', { ready: false }], ['count', { count: 1 }]]);
  f.state.queue.ready = true;
  const first = f.device.syncStatus();
  f.state.queue = null;
  const second = f.device.syncStatus();
  await Promise.all([first, second]);
  assert.deepEqual(f.events.slice(2), [['service', { ready: true }], ['service', { ready: false }]]);
  assert.deepEqual(f.availability, [true, 'relay.unavailable']);
  assert.equal(f.capabilities.measure_frameo_pending, 1);
  await assert.rejects(f.device.retryPending(), { message: 'relay.unavailable' });
  assert.equal(f.device.pendingCount(), 0);
  await f.device.syncStatus();
  assert.equal(f.events.length, 4);
  f.state.queue = { ...queue, waiting: 0 };
  await f.device.syncStatus();
  assert.deepEqual(f.availability, [true, 'relay.unavailable', true]);
  assert.deepEqual(f.events.slice(4), [['service', { ready: true }], ['count', { count: 0 }]]);
});

test('an absent relay starts unavailable without assuming a zero count, and reconnects even when delivery is offline', async () => {
  const f = fixture(null);
  await f.device.onInit();
  assert.deepEqual(f.availability, ['relay.unavailable']);
  assert.deepEqual(f.events, []);
  await assert.rejects(f.device.onSettings({ newSettings: { retry_minutes: 10 } }), { message: 'relay.unavailable' });
  f.state.queue = { ...queue, ready: false, intervalMinutes: 75 };
  await f.device.syncStatus();
  assert.deepEqual(f.availability, ['relay.unavailable', true]);
  assert.equal(f.settings.retry_minutes, 75);
  assert.equal(f.device.pendingCount(), 3);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.calls, [['settings', { retry_minutes: 75 }]]);
});

test('queue interval changes are validated, propagated once and never echo, with safe error messages', async () => {
  const f = fixture();
  await f.device.onInit();
  const set = retry_minutes => f.device.onSettings({ newSettings: { retry_minutes }, changedKeys: ['retry_minutes'] });
  for (const value of [-1, 0, 0.1, 3.2, 1441, '120', null]) {
    await assert.rejects(set(value), { message: 'errors.retry_invalid' });
  }
  await set(120); await set(1); await set(1440);
  assert.deepEqual(f.calls, [['interval', A, 1], ['interval', A, 1440]]);
  f.relay.retry = f.relay.setIntervalMinutes = async () => { throw Error('internal detail'); };
  await assert.rejects(set(12), { message: 'relay.failed' });
  await assert.rejects(f.listeners.frameo_retry(), { message: 'relay.failed' });
});

test('duplicate taps share a pending retry, consumer failures do not block updates and removed devices stay silent', async () => {
  const f = fixture();
  await f.device.onInit();
  const responses = await Promise.all([f.device.retryPending(), f.device.retryPending()]);
  assert.deepEqual(responses, [{ scheduled: 2 }, { scheduled: 2 }]);
  assert.deepEqual(f.calls, [['retry', A]]);
  f.app.relayStatusChanged.trigger = async () => { throw Error('internal detail'); };
  f.app.externalPendingChanged.trigger = () => new Promise(() => {});
  f.state.queue = { ...queue, ready: false, waiting: 7 };
  await f.device.syncStatus();
  await tick();
  assert.equal(f.logs.length, 1);
  assert(!f.logs[0].includes('internal detail'));
  await f.device.onDeleted();
  f.state.queue = { ...queue };
  await f.device.syncStatus();
  assert.equal(f.capabilities.measure_frameo_pending, 7);
  assert.equal(f.capabilities.frameo_frame_status, 'relay.offline');
  await assert.rejects(f.device.retryPending(), { message: 'relay.unavailable' });
  await f.device.onUninit();
});
