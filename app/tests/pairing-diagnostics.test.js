'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FrameoEngine } = require('../lib/frameo-engine');
const { EngineMetrics, CODES } = require('../lib/engine-metrics');
const { PairingDiagnostics } = require('../lib/pairing-diagnostics');
const { REASON_KEYS } = require('../lib/transfer-journal');
const spec = require('../settings/diagnostic-spec');
const { serialize } = require('../settings/diagnostic-report');
const api = require('../api');
const peer = 'ae'.repeat(32), secret = 'ba'.repeat(32), other = 'ef'.repeat(32);
const code = '9988112233', name = 'SECRET_FRIEND', marker = 'https://private.invalid:1234/debug';
const config = { private_key: secret, frames: { [peer]:{ peer_id:peer, name } } };
const frame = { peer, name, width: 1920, height: 1080, protocolConfirmed:true };
const trace = [
  {phase:'pair',outcome:'ok',ms:155,raw:secret},
  {phase:'mdns',outcome:'ok',ms:140,private:marker},
  {phase:'dial',route:'local',outcome:'ok',ms:88,ip:'192.0.2.1'},
  {phase:'getInfo',route:'local',outcome:'timeout',ms:6500,infoType:'none',dimensions:'unknown'},
  {phase:'dial',route:'relay',outcome:'ok',ms:510},
  {phase:'introduction',route:'relay',outcome:'ok',ms:30,name},
  {phase:'getInfo',route:'relay',outcome:'invalidDimensions',ms:208,infoType:'frameInfo',dimensions:'invalid',content:marker},
];
const partial = {ok:false, trace, error:{code:'PAIR_CONFIRMATION_FAILED',message:marker}, config,
  result:{paired:true,confirmed:false,peer}};
function fixture(t, runner, options = {}) {
  const calls = [], logs = [], saved = [];
  const homey = {settings:{ get:()=>saved.at(-1), set:(_key,value)=>saved.push(value) }};
  const engine = new FrameoEngine({ homey, runner: async ({request})=>{
    calls.push(request.operation);
    return runner(request);
  }, pairingLog:line=>logs.push(line), ...options });
  homey.app={engine,homey,getDevices:()=>[]};
  const report=async()=>JSON.parse(serialize((await api.diagnostics({homey})).report));
  t.after(()=>engine.close());
  return {engine, homey, logs, calls, saved, report};
}
function clean(value) {
  const text=JSON.stringify(value);
  for (const token of [peer,secret,other,code,marker,name,'192.0.2.1','private_key','PRIVATE_FLAG']) assert(!text.includes(token));
}

test('Activity and Homey logs separate the initial link, LAN read and relay with zero devices', async t=>{
  const f=fixture(t, request=>{
    if(request.operation==='pair')return partial;
    assert.equal(request.peer,peer);
    assert.equal(request.config.private_key,secret);
    assert(!('code' in request || 'pairingConfirmation' in request));
    return {ok:true,result:frame,trace:[{phase:'getInfo',route:'relay',outcome:'ok',ms:7,dimensions:'valid',infoType:'frameInfo'}]};
  });
  await assert.rejects(f.engine.pair(code,{name}),{code:'PAIR_CONFIRMATION_FAILED'});
  const report=await f.report();
  assert.equal(report.schemaVersion,3);
  assert.equal(report.counts.frames,0);
  assert.equal(report.pairing[0].status,'partial');
  assert.equal(report.pairing[0].steps[3].outcome,'timeout');
  assert.equal(report.pairing[0].steps.at(-1).dimensions,'invalid');
  assert.deepEqual(report.errors.counts,[{code:'PAIR_CONFIRMATION_FAILED',count:1}]);
  assert.match(f.logs[0],/pair partial PAIR_CONFIRMATION_FAILED .*getInfo\/local\/timeout.*getInfo\/relay\/invalidDimensions/);
  await f.engine.info(peer,{name,pairingConfirmation:true});
  await f.engine.info(peer);
  assert.deepEqual(f.calls,['pair','info','info']);
  assert.equal(f.saved.length,1);
  assert.equal(f.logs.length,2);
  assert.deepEqual((await f.report()).pairing.map(a=>[a.action,a.status]),[['pair','partial'],['resume','confirmed']]);
  clean([report,await f.report(),f.logs]);
});
test('a wrong peer or invalid dimensions cannot be promoted on first pairing or a resumed read', async t=>{
  for (const [change,expected] of [[{peer:other},'WRONG_FRAME'],[{height:0},'INVALID_FRAME_RESPONSE'],
      [{width:16385},'INVALID_FRAME_RESPONSE'],[{height:2.5},'INVALID_FRAME_RESPONSE'],
      [{protocolConfirmed:false},'PAIR_CONFIRMATION_FAILED'],[{confirmed:false},'PAIR_CONFIRMATION_FAILED']]) {
    const reply = {ok:true,config,result:{...frame,...change}};
    const f=fixture(t,()=>reply);
    await assert.rejects(f.engine.pair(code,{expectedPeer:peer}),{code:expected});
    assert.equal(f.saved.length,0);
    const r=fixture(t,request=>request.operation==='pair'?partial:reply);
    await assert.rejects(r.engine.pair(code),{code:'PAIR_CONFIRMATION_FAILED'});
    await assert.rejects(r.engine.info(peer,{pairingConfirmation:true}),{code:expected});
    assert.equal(r.saved.length,1);
    assert.equal((await r.report()).pairing.at(-1).errorCode,expected);
    assert.equal((await r.report()).pairing.at(-1).status,'failed');
  }
});
test('repair transmits the expected peer and rejects an unverified configuration write',async t=>{
  const f=fixture(t,r=>{assert.equal(r.peer,peer);return partial;});
  f.homey.settings.set=()=>{throw Error(marker);};
  await assert.rejects(f.engine.pair(code,{expectedPeer:peer}),{code:'CONFIG_WRITE_FAILED'});
  assert.equal((await f.report()).pairing[0].status,'failed');
  clean(f.logs);
});
test('unexpected engine errors, traces and report fields fail closed without losing known error codes',async t=>{
  let value='INVALID_CODE';
  const f=fixture(t,()=>({ok:false,error:{code:value,message:marker},trace:[
    {phase:'mdns',outcome:'notFound',route:marker,ms:21,dimensions:peer,infoType:name},
    {phase:name,outcome:'ok',ms:1},{phase:'pair',outcome:'ok',ms:9988112233},
    {phase:'getInfo',outcome:marker,ms:12}]}));
  for (let i=0;i<7;i++) {
    await assert.rejects(f.engine.pair(code));
    value='PRIVATE_FLAG';
  }
  const r=await f.report();
  assert.equal(r.pairing.length,4);
  assert.equal(r.pairing[0].steps.length,1);
  assert.equal(r.pairing[0].steps[0].route,null);
  assert.equal(r.pairing[0].errorCode,'UNKNOWN_ERROR');
  assert(r.errors.counts.some(e=>e.code==='INVALID_CODE'));
  clean([r,f.logs]);
  for(const field of ['phase','outcome','route','infoType','dimensions','name','ms']){
    const altered=structuredClone(r);
    altered.pairing[0].steps[0][field]=marker;
    assert.throws(()=>serialize(altered),/DIAGNOSTIC_INVALID/);
  }
  Object.defineProperty(r.pairing[0],'toJSON',{value:()=>({secret})});
  assert.throws(()=>serialize(r),/DIAGNOSTIC_INVALID/);
});
test('native error codes and transfer codes survive the metrics and browser allowlists',async t=>{
  const go=fs.readFileSync(path.join(__dirname,'../../vendor/unframeo/cmd/homey-frameo/main.go'),'utf8');
  const native=[...go.matchAll(/failure\("([A-Z_]+)"/g)].map(m=>m[1]);
  assert(native.includes('INVALID_CODE') && native.includes('PAIR_CONFIRMATION_FAILED'));
  for(const code of [...native,...Object.keys(REASON_KEYS)])assert(CODES.includes(code),code);
  const f=fixture(t,()=>assert.fail('export must not call engine'));
  for(const code of CODES) {
    const metrics=new EngineMetrics();
    metrics.record('pair',12,code);
    f.engine.performanceStats=()=>metrics.snapshot();
    assert.equal((await f.report()).errors.counts[0].code,code);
  }
});
test('diagnostic memory is bounded and returned rows are detached from internal state',()=>{
  const store=new PairingDiagnostics();
  store.record('resume',120,'TIMEOUT',false,Array(52).fill(trace[3]));
  const snapshot=store.snapshot();
  assert.equal(snapshot[0].steps.length,spec.maxSteps);
  snapshot[0].steps[0].ms=1;
  assert.equal(store.snapshot()[0].steps[0].ms,6500);
});
test('invalid input, queue saturation and a missing saved frame replace stale diagnostic results',async t=>{
  const f=fixture(t,()=>assert.fail('never launch'),{maxQueued:0});
  await assert.rejects(f.engine.pair('invalid'),{code:'PAIRING_CODE_INVALID'});
  await assert.rejects(f.engine.pair(code),{code:'QUEUE_FULL'});
  assert.deepEqual((await f.report()).pairing.map(i=>i.errorCode),['PAIRING_CODE_INVALID','QUEUE_FULL']);
  const g=fixture(t,()=>assert.fail('never connect'));
  await assert.rejects(g.engine.info(peer,{pairingConfirmation:true}),{code:'FRAME_UNKNOWN'});
  const [last]=(await g.report()).pairing;
  assert.equal(last.action,'resume');
  assert.equal(last.errorCode,'FRAME_UNKNOWN');
  assert.deepEqual(last.steps,[]);
  clean([f.logs,g.logs]);
});
test('all fixed device errors have a matching diagnostic enumeration',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../drivers/frameo/device.js'),'utf8');
  const keys=src.split('const ERROR_KEYS = Object.freeze({')[1].split('});')[0];
  const codes=[...keys.matchAll(/([A-Z][A-Z_]+):/g)].map(m=>m[1]);
  assert(codes.includes('INVALID_FRAME_RESPONSE'));
  for(const key of codes)assert(CODES.includes(key),key);
});
test('a logging failure cannot prevent a confirmed pairing',async t=>{
  const f=fixture(t,()=>({ok:true,config,result:frame}),{pairingLog:()=>{throw Error(marker);}});
  assert.equal((await f.engine.pair(code)).peer,peer);
  assert.equal(f.saved.length,1);
});
