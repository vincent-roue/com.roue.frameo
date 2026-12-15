'use strict';
const { randomUUID, createHmac } = require('node:crypto');
const { seal, open } = require('./relay-wire');
const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const interval = n => Number.isInteger(n) && n >= 1 && n <= 1440;
const KEY = 'frameo_external_queue_secret';
class ExternalQueues {
  constructor(app, now = Date.now) {
    this.app=app; this.now=now; this.queues=new Map(); this.commands=new Map(); this.last=0; this.live=false;
    this.key=null;this.closed=false;
  }
  async start() {
    const saved=await this.app.homey.settings.get(KEY);
    if(validId(saved?.key)) this.connect(saved.key,saved.host);
  }
  connect(key,host) {
    const prefix='frameo/v1/'+createHmac('sha256',key).update('transport').digest('hex').slice(0,32);
    const client=require('./relay-mqtt').startTransport({host, subscribe:prefix+'/poll', publish:prefix+'/reply',
      onPacket:packet=>{
        if(this.client!==client)return;
        const reply=this.poll(packet);
        if(reply.box)client.send(reply);
      }});
    this.client?.close();this.disconnect();
    this.client=client;this.key=key;this.last=0;
  }
  async configure(key,host) {
    if(this.closed || (key !== null && !validId(key)) || (this.key && key && this.key!==key)) throw Error('RELAY_CONFIGURATION');
    if(key) {
      this.connect(key,host);
      try { await this.app.homey.settings.set(KEY,{key,host}); }
      catch (error) { this.client.close();this.disconnect();this.key=null; throw error; }
    } else {
      await this.app.homey.settings.unset(KEY);
      this.client?.close();this.disconnect();this.key=null;this.last=0;
    }
    return { enabled: !!key };
  }
  list() { return this.live && this.now()-this.last<20000 ? [...this.queues.values()].map(q=>({...q})) : []; }
  get(id) { return this.list().find(q=>q.id===id) || null; }
  notify() {
    try {
      for(const device of this.app.homey.drivers.getDriver('queue').getDevices()) {
        void Promise.resolve().then(()=>device.syncStatus()).catch(()=>{});
      }
    } catch { /* Drivers may be initializing. */ }
  }
  disconnect(){
    clearTimeout(this.timer);
    const changed=this.live;
    this.live=false;
    this.queues.clear();
    for(const c of this.commands.values()){clearTimeout(c.timer);c.reject(Error('RELAY_OFFLINE'));}
    this.commands.clear();
    if(changed&&!this.closed)this.notify();
  }
  close(){this.closed=true;this.client?.close();this.disconnect();this.key=null;}
  poll(body) {
    // No pairing, media operations or API credentials on the MQTT channel.
    // Only the configured relay can decrypt a reply to its fresh request.
    if(!this.key || this.closed || this.app.stopping)return {};
    try {
      const r=open(this.key,'poll',body);
      const now=this.now();
      if(!Number.isSafeInteger(r.at)||Math.abs(r.at-now)>12000||r.at<=this.last||
        typeof r.ref!=='string'||!/^[a-f0-9-]{36}$/.test(r.ref)||typeof r.ready!=='boolean'||!Array.isArray(r.targets)||r.targets.length>64)return {};
      const next=new Map();
      for(const t of r.targets){
        if(!validId(t.id)||next.has(t.id)||!interval(t.intervalMinutes)||!Number.isSafeInteger(t.waiting)||t.waiting<0||
          typeof t.name!=='string'||!t.name.trim()||t.name.length>100||/[\x00-\x1f\x7f]/.test(t.name))return {};
        next.set(t.id,{id:t.id,name:t.name.trim(),waiting:t.waiting,intervalMinutes:t.intervalMinutes,ready:r.ready});
      }
      const changed=!this.live||JSON.stringify([...next.values()])!==JSON.stringify([...this.queues.values()]);
      this.last=r.at;this.live=true;this.queues=next;
      clearTimeout(this.timer);this.timer=setTimeout(()=>this.disconnect(),20000);this.timer.unref?.();
      if(changed)this.notify();
      const a=this.commands.get(r.done?.ref);
      if(a?.offered){
        clearTimeout(a.timer);this.commands.delete(a.message.ref);
        if(r.done.ok===true&&Number.isSafeInteger(r.done.scheduled)&&r.done.scheduled>=0) a.resolve({scheduled:r.done.scheduled});
        else a.reject(Error('RELAY_COMMAND'));
      }
      const c=[...this.commands.values()].find(c=>!c.offered && next.has(c.message.id) && c.message.until>now);
      if(c)c.offered=true;
      return seal(this.key,'reply',{ref:r.ref,command:c?.message||null});
    }catch { return {}; }
  }
  command(id,kind,minutes) {
    if(!this.get(id)||this.closed||this.commands.size>=8||[...this.commands.values()].some(c=>c.message.id===id))return Promise.reject(Error('RELAY_BUSY'));
    const ref=randomUUID(),message={ref,id,kind,minutes,until:this.now()+6500};
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.commands.delete(ref);reject(Error('RELAY_TIMEOUT'));},7500);
      timer.unref?.(); this.commands.set(ref,{message,timer,resolve,reject,offered:false});
    });
  }
  retry(id) { return this.command(id,'retry'); }
  setIntervalMinutes(id,minutes) {
    if(!interval(minutes))return Promise.reject(Error('RELAY_INTERVAL'));
    return this.command(id,'interval',minutes);
  }
}
module.exports={ExternalQueues};

