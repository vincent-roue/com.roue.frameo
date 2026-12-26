'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIRECTORY = path.resolve(__dirname, '../drivers/frameo');
const SOURCE = fs.readFileSync(path.join(DIRECTORY, 'driver.js'), 'utf8');
const PEER = 'ab'.repeat(32);
const OTHER_PEER = 'cd'.repeat(32);
const FIXTURE_SECRET = '11'.repeat(32); // Synthetic fixture only; never used by an engine.
const clone = value => JSON.parse(JSON.stringify(value));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture({ onPair, onInfo } = {}) {
  const loaded = { exports: {} };
  const localRequire = name => {
    if (name === 'homey') return { Driver: class {} };
    throw Error('Unexpected driver dependency: ' + name);
  };
  // Run the real driver with no SDK connection, process, or network implementation.
  new Function('require', 'module', 'exports', '__dirname', SOURCE)(localRequire, loaded, loaded.exports, DIRECTORY);
  const driver = new loaded.exports();
  const calls = [], devices = [];
  const defaultInfo = () => ({ peer: PEER, name: 'Frameo réel', width: 2000, height: 1200,
    mayView: false, mayManage: false, private_key: FIXTURE_SECRET });
  const app = {
    async waitUntilReady() { calls.push({ operation: 'ready' }); },
    async pairFrame(code, senderName, mode, options) {
      calls.push({ operation: 'pair', code, senderName, mode });
      if (onPair) return onPair(code, senderName, mode, options);
      options.onConfirmed?.({ ...defaultInfo(), protocolConfirmed: true });
      return { name: 'Family frame', data: { id: PEER.toUpperCase(), private: FIXTURE_SECRET },
        config: { private_key: FIXTURE_SECRET }, store: { private_key: FIXTURE_SECRET },
        settings: { internal: FIXTURE_SECRET } };
    },
    engine: {
      async info(peer, options) {
        calls.push({ operation: 'info', peer, ...(options ? { options: clone(options) } : {}) });
        return onInfo ? onInfo(peer, options) : defaultInfo();
      },
      async permission() { assert.fail('An onboarding information check must not request permissions'); },
      async sendUrl() { assert.fail('Onboarding must not send a photo'); },
      async sendImage() { assert.fail('Onboarding must not send a photo'); },
    },
  };
  driver.homey = { __: key => key, app };
  driver.getDevices = () => devices;
  function session() {
    const handlers = new Map();
    return {
      handlers,
      setHandler(event, handler) { assert(!handlers.has(event), 'A pairing handler was registered twice'); handlers.set(event, handler); },
      async emit(event, input) { assert(handlers.has(event), 'Pairing handler missing: ' + event); return handlers.get(event)(input); },
    };
  }
  function device({ peer = PEER, mode = 'send', senderName = 'Homey salon' } = {}) {
    const data = { id: peer };
    const settings = { sender_name: senderName, photo_access_mode: mode };
    const store = new Map([['peer', peer], ['access_mode_initialized', true]]);
    const settingWrites = [], storeWrites = [], modeWrites = [];
    const item = {
      settings, store, settingWrites, storeWrites, modeWrites, lastInfo: defaultInfo(),
      getData: () => data,
      getName: () => 'Cadre Homey existant',
      getSetting: key => settings[key],
      accessMode: () => settings.photo_access_mode,
      async setAccessMode(value) {
        assert(['send', 'view', 'manage'].includes(value));
        settings.photo_access_mode = value; modeWrites.push(value);
      },
      async setSettings(values) { Object.assign(settings, clone(values)); settingWrites.push(clone(values)); },
      async setStoreValue(key, value) { store.set(key, value); storeWrites.push({ key, value }); },
      async refreshInfo() { item.lastInfo = await app.engine.info(peer); return item.lastInfo; },
      async requestPermission() { assert.fail('The manual guide must not trigger an automatic request'); },
      async sendUrl() { assert.fail('Repair must not send a photo'); },
      async sendImage() { assert.fail('Repair must not send a photo'); },
    };
    return item;
  }
  return { driver, app, calls, devices, session, device };
}

test('ordinary onboarding defaults to send and returns only the public candidate with an initialized mode', async () => {
  const f = fixture(), session = f.session(); await f.driver.onPair(session);
  const candidate = await session.emit('pair_frame', { code: '12 34-56 78 90', senderName: '  Maison é😀  ' });
  assert.deepEqual(candidate, { name: 'Family frame', data: { id: PEER },
    store: { peer: PEER, access_mode_initialized: true },
    settings: { sender_name: 'Maison é😀', photo_access_mode: 'send' } });
  assert.deepEqual(f.calls, [{ operation: 'ready' }, { operation: 'pair', code: '1234567890', senderName: 'Maison é😀', mode: 'send' }]);
  assert(!JSON.stringify(candidate).includes(FIXTURE_SECRET));
  assert(!Object.hasOwn(candidate, 'mayView') && !Object.hasOwn(candidate, 'mayManage'));
});

test('repair reads settings locally and binds the expected peer before pairing', async () => {
  const f = fixture({ onPair: (code, sender, mode, options) => {
    assert.equal(options.expectedPeer, PEER);
    assert.equal(options.isLinked(PEER), true);
    assert.equal(options.isLinked(OTHER_PEER), false);
    return { data: { id:PEER } };
  } });
  const session = f.session(), dev = f.device({mode:'manage',senderName:'Ancien nom'}); f.devices.push(dev);
  await f.driver.onRepair(session,dev);
  assert.deepEqual(await session.emit('repair_preferences'), { name:dev.getName(),senderName:'Ancien nom',mode:'manage' });
  assert.deepEqual(f.calls, []);
  await session.emit('pair_frame',{code:'1234567890'});
  assert.equal(dev.getSetting('sender_name'),'Ancien nom');
  assert.equal(dev.accessMode(),'manage');
});

test('unused links require an explicit confirmation, stale offers and a pending pairing are protected', async () => {
  const f = fixture({ onPair: () => { throw partialPairing(OTHER_PEER); } });
  const owner = f.session(), maintenance = f.session();
  await f.driver.onPair(owner); await f.driver.onPair(maintenance);
  let forgotten = 0;
  f.app.engine.unusedPairings = async linked => linked(OTHER_PEER) || forgotten ? [] :
    [{ name:'Frameo', pairedAt:null, forget:async () => { forgotten++; } }];
  await owner.emit('pair_frame',{code:'1234567890'});
  assert.deepEqual(await maintenance.emit('list_unused_pairings'),[]);
  await owner.emit('disconnect');
  const [offer] = await maintenance.emit('list_unused_pairings');
  assert(!JSON.stringify(offer).includes(OTHER_PEER));
  await assert.rejects(maintenance.emit('forget_unused_pairing',{key:offer.key}));
  const [next] = await maintenance.emit('list_unused_pairings');
  await assert.rejects(maintenance.emit('forget_unused_pairing',{key:offer.key,confirmation:'forget-local'}));
  assert.equal(forgotten,0);
  await maintenance.emit('forget_unused_pairing',{key:next.key,confirmation:'forget-local'});
  assert.equal(forgotten,1);
});

test('manage onboarding records local intent without an automatic popup, information request, or image', async () => {
  const f = fixture(), session = f.session(); await f.driver.onPair(session);
  const candidate = await session.emit('pair_frame', { code: '1234567890', senderName: 'Homey', mode: 'manage' });
  assert.equal(candidate.settings.photo_access_mode, 'manage');
  assert.equal(candidate.store.access_mode_initialized, true);
  assert.deepEqual(f.calls.filter(call => call.operation !== 'ready'),
    [{ operation: 'pair', code: '1234567890', senderName: 'Homey', mode: 'manage' }]);
});

test('invalid mode, code, or sender is rejected before readiness checks or engine pairing', async () => {
  const f = fixture(), session = f.session(); await f.driver.onPair(session);
  for (const mode of ['', 'gallery', 'MANAGE', false, null, {}]) {
    await assert.rejects(session.emit('pair_frame', { code: '1234567890', senderName: 'Homey', mode }),
      { message: 'errors.access_mode_invalid' });
  }
  for (const input of [null, [], {}, { code: 'bad' }, { code: '1234567890', senderName: 'Homey\ninvalid' }]) {
    await assert.rejects(session.emit('pair_frame', input));
  }
  assert.deepEqual(f.calls, []);
});

test('a pairing view cannot inspect an arbitrary frame before or after its own pairing', async () => {
  const f = fixture(), session = f.session(); await f.driver.onPair(session);
  await assert.rejects(session.emit('check_permissions', { peer: PEER }), { message: 'errors.wrong_frame' });
  await assert.rejects(session.emit('get_access_state', { peer: PEER }), { message: 'errors.wrong_frame' });
  assert.deepEqual(f.calls, []);
  await session.emit('pair_frame', { code: '1234567890', senderName: 'Homey', mode: 'manage' });
  const before = f.calls.length;
  await assert.rejects(session.emit('check_permissions', { peer: OTHER_PEER }), { message: 'errors.wrong_frame' });
  await assert.rejects(session.emit('get_access_state', { peer: OTHER_PEER, mode: 'manage' }), { message: 'errors.wrong_frame' });
  assert.equal(f.calls.length, before);
});

test('checking the paired candidate uses only info and never coerces absent or string permissions into grants', async () => {
  const f = fixture({ onInfo: async () => ({ name: 'Frameo réel', mayView: true, mayManage: 'true', private_key: FIXTURE_SECRET }) });
  const session = f.session(); await f.driver.onPair(session);
  await session.emit('pair_frame', { code: '1234567890', senderName: 'Homey famille', mode: 'manage' });
  const before = f.calls.length;
  const state = await session.emit('check_permissions', { peer: PEER });
  assert.deepEqual(f.calls.slice(before), [{ operation: 'ready' }, { operation: 'info', peer: PEER, options: { name: 'Homey famille' } }]);
  assert.deepEqual(state, { peer: PEER, name: 'Frameo réel', senderName: 'Homey famille', mode: 'manage', mayView: true, mayManage: false });
  assert(!JSON.stringify(state).includes(FIXTURE_SECRET));
});

test('after device creation the permission guide refreshes that same device without changing its settings', async () => {
  const f = fixture(), session = f.session(); await f.driver.onPair(session);
  await session.emit('pair_frame', { code: '1234567890', senderName: 'Homey salon', mode: 'manage' });
  const device = f.device({ mode: 'manage' }); f.devices.push(device);
  const before = f.calls.length;
  const state = await session.emit('check_permissions', { peer: PEER });
  assert.deepEqual(f.calls.slice(before), [{ operation: 'info', peer: PEER }]);
  assert.equal(state.peer, device.getData().id);
  assert.equal(state.mayView, false); assert.equal(state.mayManage, false);
  assert.deepEqual(device.settingWrites, []); assert.deepEqual(device.storeWrites, []); assert.deepEqual(device.modeWrites, []);
});

test('repair can open the manual guide without changing mode, even with a legacy manage request', async () => {
  const f = fixture(), session = f.session(), device = f.device(); f.devices.push(device);
  await f.driver.onRepair(session, device);
  const originalPeer = device.getData().id;
  const state = await session.emit('get_access_state', { mode: 'manage' });
  assert.equal(state.peer, originalPeer); assert.equal(device.getData().id, originalPeer);
  assert.equal(state.senderName, 'Homey salon'); assert.equal(state.mode, 'send');
  assert.equal(state.mayView, false); assert.equal(state.mayManage, false);
  assert.deepEqual(device.modeWrites, []);
  assert.deepEqual(device.storeWrites, []); assert.deepEqual(device.settingWrites, []);
  assert.deepEqual(f.calls, [{ operation: 'info', peer: PEER }]);
  const count = f.calls.length;
  await assert.rejects(session.emit('check_permissions', { peer: OTHER_PEER }), { message: 'errors.wrong_frame' });
  assert.equal(f.calls.length, count);
});

test('a repair re-pairs only the existing frame and stores the chosen mode without replacing the device', async () => {
  const f = fixture(), session = f.session(), device = f.device(); f.devices.push(device);
  await f.driver.onRepair(session, device);
  const originalData = device.getData();
  const result = await session.emit('pair_frame', { code: '1234567890', senderName: 'Nouvel expéditeur', mode: 'manage' });
  assert.equal(device.getData(), originalData);
  assert.equal(f.devices.length, 1);
  assert.deepEqual(device.settingWrites, [{ sender_name: 'Nouvel expéditeur', photo_access_mode: 'manage' }]);
  assert.deepEqual(device.storeWrites, [{ key: 'peer', value: PEER }]);
  assert.deepEqual(result, { repaired: true, peer: PEER, senderName: 'Nouvel expéditeur', mode: 'manage',
    name: 'Cadre Homey existant', mayView: false, mayManage: false });
  assert.deepEqual(f.calls.filter(call => call.operation !== 'ready').map(call => call.operation), ['pair']);
});

test('repairing with a code for another frame cannot change the existing device or its mode', async () => {
  const f = fixture({ onPair: async () => ({ name: 'Different frame', data: { id: OTHER_PEER } }) });
  const session = f.session(), device = f.device(); f.devices.push(device);
  await f.driver.onRepair(session, device);
  await assert.rejects(session.emit('pair_frame', { code: '1234567890', mode: 'manage' }), { message: 'errors.wrong_frame' });
  assert.equal(device.getData().id, PEER); assert.equal(device.accessMode(), 'send');
  assert.deepEqual(device.settingWrites, []); assert.deepEqual(device.storeWrites, []); assert.deepEqual(device.modeWrites, []);
  assert.equal(f.calls.filter(call => call.operation === 'info').length, 0);
});

test('an in-flight info request locks all session operations and a disconnected view cannot do more work', async () => {
  const gate = deferred();
  const f = fixture({ onInfo: () => gate.promise }), session = f.session(); await f.driver.onPair(session);
  await session.emit('pair_frame', { code: '1234567890', mode: 'manage' });
  const pending = session.emit('check_permissions', { peer: PEER });
  await assert.rejects(session.emit('check_permissions', { peer: PEER }), { message: 'errors.busy' });
  await assert.rejects(session.emit('pair_frame', { code: '1234567890' }), { message: 'errors.busy' });
  gate.resolve({ name: 'Frameo', mayView: true, mayManage: true }); await pending;
  assert.equal(f.calls.filter(call => call.operation === 'info').length, 1);
  await session.emit('disconnect');
  const count = f.calls.length;
  await assert.rejects(session.emit('get_access_state', { peer: PEER }), { message: 'errors.busy' });
  await assert.rejects(session.emit('pair_frame', { code: '1234567890' }), { message: 'errors.busy' });
  assert.equal(f.calls.length, count);
});

test('a failed read exposes only a translated error and releases the session lock for retry', async () => {
  let attempt = 0;
  const f = fixture({ onInfo: async () => {
    if (++attempt === 1) throw Object.assign(Error('private native trace ' + FIXTURE_SECRET), { code: 'TIMEOUT' });
    return { name: 'Frameo', mayView: true, mayManage: true };
  } });
  const session = f.session(); await f.driver.onPair(session);
  await session.emit('pair_frame', { code: '1234567890', mode: 'manage' });
  await assert.rejects(session.emit('check_permissions', { peer: PEER }), { message: 'errors.timeout' });
  const result = await session.emit('check_permissions', { peer: PEER });
  assert.equal(result.mayView, true); assert.equal(result.mayManage, true);
  assert(!JSON.stringify(result).includes(FIXTURE_SECRET));
});

test('view is a distinct local mode for pairing and repair, with no automatic upgrade to manage', async () => {
  const f = fixture({ onInfo: async () => ({ peer: PEER, mayView: true, mayManage: true }) });
  const pair = f.session(); await f.driver.onPair(pair);
  const candidate = await pair.emit('pair_frame', { code: '1234567890', mode: 'view' });
  assert.equal(candidate.settings.photo_access_mode, 'view');
  assert.equal(f.calls[1].mode, 'view');
  await pair.emit('disconnect');
  const repair = f.session(), device = f.device(); f.devices.push(device);
  await f.driver.onRepair(repair, device);
  await assert.rejects(repair.emit('enable_view', {}), { message: 'errors.wrong_frame' });
  await assert.rejects(repair.emit('enable_view', { peer: OTHER_PEER }), { message: 'errors.wrong_frame' });
  assert.equal(device.accessMode(), 'send');
  assert.equal((await repair.emit('enable_view', { peer: PEER })).mode, 'view');
  for (const event of ['get_access_state', 'check_permissions']) {
    const state = await repair.emit(event, { mode: 'manage', peer: PEER });
    assert.equal(state.mode, 'view');
  }
  assert.deepEqual(device.modeWrites, ['view']);
  assert.equal((await repair.emit('pair_frame', { code: '1234567890', mode: 'view' })).mode, 'view');
  assert.deepEqual(device.modeWrites, ['view', 'view']);
});

function partialPairing(peer = PEER) {
  return Object.assign(Error('private native trace ' + FIXTURE_SECRET), {
    code: 'PAIR_CONFIRMATION_FAILED', details: { paired: true, confirmed: false, peer, private_key: FIXTURE_SECRET } });
}

test('partial pairing resumes only by confirming the stored peer, without a second code or leaked identity', async () => {
  let attempts = 0;
  const f = fixture({ onPair: () => { throw partialPairing(); }, onInfo: () => {
    attempts++;
    if (attempts === 1) throw Object.assign(Error(FIXTURE_SECRET), { code: 'TIMEOUT' });
    return { peer: PEER, name: ' Salon ', protocolConfirmed: true, private_key: FIXTURE_SECRET };
  } });
  const session = f.session(); await f.driver.onPair(session);
  await assert.rejects(session.emit('resume_pairing', {}), { message: 'errors.pair_failed' });
  const response = await session.emit('pair_frame', { code: '1234567890', senderName: 'Maison', mode: 'view' });
  assert.deepEqual(response, { pendingConfirmation: true });
  await assert.rejects(session.emit('resume_pairing', { peer: OTHER_PEER }), { message: 'errors.pair_failed' });
  await assert.rejects(session.emit('pair_frame', { code: '1234567890' }), { message: 'errors.busy' });
  await assert.rejects(session.emit('get_access_state', {}), { message: 'errors.busy' });
  assert.deepEqual(await session.emit('resume_pairing', {}), { pendingConfirmation: true, lastAttempt: true });
  const candidate = await session.emit('resume_pairing', {});
  assert.deepEqual(candidate, { name: 'Salon', data: { id: PEER }, store: { peer: PEER, access_mode_initialized: true },
    settings: { sender_name: 'Maison', photo_access_mode: 'view' } });
  assert.equal(f.calls.filter(call => call.operation === 'pair').length, 1);
  assert.deepEqual(f.calls.filter(call => call.operation === 'info'), Array(2).fill({ operation: 'info', peer: PEER, options: { name: 'Maison', pairingConfirmation:true } }));
  await assert.rejects(session.emit('resume_pairing', {}), { message: 'errors.pair_failed' });
});

test('repair never accepts another peer or changes settings until the exact partial pairing is confirmed', async () => {
  for (const peer of [PEER, OTHER_PEER]) {
    const f = fixture({ onPair: () => { throw partialPairing(peer); }, onInfo: () => ({ peer, protocolConfirmed: true, mayView: true }) });
    const session = f.session(), device = f.device(); f.devices.push(device);
    await f.driver.onRepair(session, device);
    const pending = session.emit('pair_frame', { code: '1234567890', mode: 'view' });
    if (peer === PEER) assert.deepEqual(await pending, { pendingConfirmation: true });
    else await assert.rejects(pending, { message: 'errors.wrong_frame' });
    assert.deepEqual(device.settingWrites, []); assert.deepEqual(device.storeWrites, []); assert.deepEqual(device.modeWrites, []);
    if (peer === PEER) {
      const repaired = await session.emit('resume_pairing', {});
      assert.equal(repaired.repaired, true);
      assert.equal(repaired.mayView, true);
      assert.deepEqual(device.modeWrites, ['view']);
      assert.equal(f.calls.filter(call => call.operation === 'info').length, 1);
    } else await assert.rejects(session.emit('resume_pairing', {}), { message: 'errors.pair_failed' });
  }
});

test('pairing proof cannot survive disconnection, switch sessions or bypass a duplicate check', async () => {
  const f = fixture({ onPair: () => { throw partialPairing(); } });
  const session = f.session(), second = f.session(); await f.driver.onPair(session); await f.driver.onPair(second);
  await session.emit('pair_frame', { code: '1234567890' });
  await assert.rejects(second.emit('resume_pairing', {}), { message: 'errors.pair_failed' });
  f.devices.push(f.device());
  assert.deepEqual(await session.emit('resume_pairing', {}), { confirmationStopped: true });
  await session.emit('disconnect');
  await assert.rejects(session.emit('resume_pairing', {}), { message: 'errors.busy' });
  assert.equal(f.calls.filter(call => call.operation === 'info').length, 0);
});

test('confirmation stops after two failed checks, with no reuse of the friend code', async () => {
  for (const badInfo of [() => ({peer:PEER,protocolConfirmed:false}), () => { throw Error(FIXTURE_SECRET); }]) {
    const f = fixture({ onPair: () => { throw partialPairing(); }, onInfo:badInfo });
    const s = f.session(); await f.driver.onPair(s);
    await s.emit('pair_frame',{code:'1234567890'});
    assert.deepEqual(await s.emit('resume_pairing',{}),{pendingConfirmation:true,lastAttempt:true});
    assert.deepEqual(await s.emit('resume_pairing',{}),{confirmationStopped:true});
    await assert.rejects(s.emit('resume_pairing',{}));
    await assert.rejects(s.emit('pair_frame',{code:'1234567890'}));
    assert.deepEqual(f.calls.filter(call => call.operation !== 'ready').map(call => call.operation),['pair','info','info']);
    assert.equal(f.driver.pairingSessions.size,0);
  }
});

test('expired confirmation, wrong peer and disconnect during confirmation cannot authorize creation or repair', async () => {
  for (const repair of [false,true]) for (const reason of ['expired','late','wrong','disconnect','duplicate',...(repair?['removed']:[])]) {
    const began=deferred(), finish=deferred();
    const f=fixture({onPair:()=>{throw partialPairing();},onInfo:()=>{began.resolve();return finish.promise;}});
    const s=f.session(), dev=f.device();
    if(repair){ f.devices.push(dev); await f.driver.onRepair(s,dev); }
    else await f.driver.onPair(s);
    await s.emit('pair_frame',{code:'1234567890',mode:'manage'});
    if(reason==='expired') f.driver.pairingSessions.get(s).expiresAt=Date.now()-1;
    const pending=s.emit('resume_pairing',{});
    if(reason!=='expired'){
      await began.promise;
      await assert.rejects(s.emit('resume_pairing',{}),{message:'errors.busy'});
      if(reason==='late') f.driver.pairingSessions.get(s).expiresAt=Date.now()-1;
      if(reason==='disconnect') await s.emit('disconnect');
      if(reason==='removed') f.devices.splice(0,1);
      if(reason==='duplicate'){
        if(repair) dev.getData().id=OTHER_PEER;
        else f.devices.push(dev);
      }
      finish.resolve({peer:reason==='wrong'?OTHER_PEER:PEER,protocolConfirmed:true});
    }
    if(reason==='disconnect') await assert.rejects(pending,{message:'errors.session_closed'});
    else assert.deepEqual(await pending,{confirmationStopped:true});
    assert.equal(f.calls.filter(c=>c.operation==='info').length,reason==='expired'?0:1);
    assert.deepEqual(dev.settingWrites,[]); assert.deepEqual(dev.storeWrites,[]); assert.deepEqual(dev.modeWrites,[]);
    assert.equal(f.driver.pairingSessions.size,0);
  }
});

test('a session may only check its own confirmed device and cannot resubmit a consumed code', async () => {
  const f=fixture(), s=f.session(), other=f.session();
  await f.driver.onPair(s); await f.driver.onPair(other);
  await assert.rejects(s.emit('addition_state',{}));
  await s.emit('pair_frame',{code:'1234567890'});
  await assert.rejects(s.emit('pair_frame',{code:'1234567890'}));
  await assert.rejects(other.emit('addition_state',{}));
  await assert.rejects(s.emit('addition_state',{peer:OTHER_PEER}));
  await assert.rejects(other.emit('pair_frame',{code:'1234567890'}),{message:'errors.busy'});
  assert.deepEqual(await s.emit('addition_state',{}),{added:false});
  f.devices.push(f.device());
  assert.deepEqual(await s.emit('addition_state',{}),{added:true});
  await s.emit('disconnect');
  await assert.rejects(s.emit('addition_state',{}));
});

test('concurrent repairs are serialized and a settings failure cannot be retried with a consumed code',async()=>{
  const lock=deferred(), entered=deferred();
  const f=fixture({onPair:()=>{entered.resolve();return lock.promise;}});
  const dev=f.device(), s=f.session(), second=f.session();
  f.devices.push(dev); await f.driver.onRepair(s,dev); await f.driver.onRepair(second,dev);
  dev.setSettings=async()=>{throw Error(FIXTURE_SECRET);};
  const pending=s.emit('pair_frame',{code:'1234567890'});
  await entered.promise;
  await assert.rejects(second.emit('pair_frame',{code:'1234567890'}),{message:'errors.busy'});
  lock.resolve({data:{id:PEER}});
  assert.deepEqual(await pending,{repairFailed:true});
  await assert.rejects(s.emit('pair_frame',{code:'1234567890'}));
  assert.equal(f.calls.filter(c=>c.operation==='pair').length,1);
});

test('recovery of a lost response discloses only this session’s current public result, without any second operation',async()=>{
  const ready=deferred(), finish=deferred();
  const f=fixture({onPair:()=>{throw partialPairing();},onInfo:()=>{ready.resolve();return finish.promise;}});
  const s=f.session(), other=f.session(); await f.driver.onPair(s); await f.driver.onPair(other);
  await s.emit('pair_frame',{code:'1234567890'});
  assert.deepEqual(await s.emit('pairing_state',{}),{pendingConfirmation:true,lastAttempt:false});
  assert.deepEqual(await other.emit('pairing_state',{}),{confirmationStopped:true});
  await assert.rejects(s.emit('pairing_state',{peer:OTHER_PEER}));
  const pending=s.emit('resume_pairing',{});
  await ready.promise;
  assert.deepEqual(await s.emit('pairing_state',{}),{checking:true});
  finish.resolve({peer:PEER,protocolConfirmed:true,name:'Frame',private_key:FIXTURE_SECRET});
  const result=await pending, count=f.calls.length;
  assert.deepEqual(await s.emit('pairing_state',{}),{result,added:false});
  assert(!JSON.stringify(await s.emit('pairing_state',{})).includes(FIXTURE_SECRET));
  assert.deepEqual(await other.emit('pairing_state',{}),{confirmationStopped:true});
  f.devices.push(f.device());
  assert.deepEqual(await s.emit('pairing_state',{}),{result,added:true});
  await s.emit('disconnect');
  assert.deepEqual(await s.emit('pairing_state',{}),{confirmationStopped:true});
  assert.equal(f.calls.length,count);
});

test('a refused, unauthenticated or missing link stops the current confirmation session', async () => {
  for (const code of ['AUTHENTICATION_FAILED', 'CONNECTION_REFUSED', 'UNKNOWN_FRAME', 'IDENTITY_CONFLICT']) {
    let calls = 0;
    const f = fixture({ onPair: () => { throw partialPairing(); }, onInfo: () => {
      calls++; throw Object.assign(Error(FIXTURE_SECRET), { code });
    } });
    const s = f.session();
    await f.driver.onPair(s);
    await s.emit('pair_frame', { code:'1234567890' });
    assert.deepEqual(await s.emit('resume_pairing', {}), { confirmationStopped:true });
    await assert.rejects(s.emit('resume_pairing', {}));
    assert.equal(calls, 1);
  }
});
