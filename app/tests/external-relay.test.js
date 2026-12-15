'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const {ExternalQueues}=require('../lib/relay');
const {seal,open}=require('../lib/relay-wire');
function fixture(t) {
  const key=randomBytes(32).toString('hex'),id='ab'.repeat(32);
  let at=100000;
  const app={homey:{drivers:{getDriver:()=>({getDevices:()=>[]})},settings:{get:()=>({key,host:"192.168.0.10"}),unset:()=>{},set:()=>{}}}};
  const relay=new ExternalQueues(app,()=>at);
  relay.connect=(k,host)=>{assert.equal(host,"192.168.0.10");relay.key=k;};
  const poll=(additional={})=>seal(key,'poll',{ref:randomUUID(),at:++at,targets:[{name:'Living room',waiting:2,id,intervalMinutes:120}],ready:false,...additional});
  t.after(()=>relay.close());
  return {key,id,relay,poll};
}
test('disabled by default, signature and freshness required, stale, forged and replayed packets rejected',async t=>{
  const {key,relay,poll}=fixture(t);
  const p=poll();
  assert.deepEqual(relay.poll(p),{});
  await relay.start();
  assert.deepEqual(relay.poll({box:'abc'}),{});
  assert.deepEqual(relay.poll(poll({at:1})),{});
  assert.deepEqual(relay.poll(seal('7'.repeat(64),'poll',open(key,'poll',p))),{});
  assert.equal(relay.list().length,0);
  assert.equal(open(key,'reply',relay.poll(p)).command,null);
  assert.deepEqual(relay.poll(p),{});
  assert.equal(relay.list()[0].waiting,2);
  assert.equal(relay.list()[0].ready,false);
  await relay.configure(null);assert.equal(relay.list().length,0);
});
test('a command can be issued only once to the configured target and must be acknowledged',async t=>{
  const {key,id,relay,poll}=fixture(t);
  await relay.start();relay.poll(poll());
  await assert.rejects(relay.retry('cd'.repeat(32)));
  await assert.rejects(relay.setIntervalMinutes(id,0));
  for(const kind of ['interval','retry']){
    const pending=kind==='retry'?relay.retry(id):relay.setIntervalMinutes(id,60);
    const cmd=open(key,'reply',relay.poll(poll())).command;
    assert.equal(cmd.kind,kind);assert.equal(cmd.id,id);
    assert.equal(open(key,'reply',relay.poll(poll())).command,null);
    relay.poll(poll({done:{ref:cmd.ref,ok:true,scheduled:2}}));
    assert.deepEqual(await pending,{scheduled:2});
  }
});


test('unconfigured Homey never starts an external transport and rejects invalid settings',async t=>{
  const relay=new ExternalQueues({homey:{settings:{get:()=>null}}});
  t.after(()=>relay.close());
  relay.connect=()=>assert.fail('unconfigured network');
  await relay.start();
  assert.equal(relay.list().length,0);
  await assert.rejects(relay.configure('bad','192.168.0.10'));
  assert.deepEqual(relay.poll({}),{});
});
