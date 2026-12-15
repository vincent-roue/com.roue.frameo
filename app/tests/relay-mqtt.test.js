'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { isIPv4 } = require('node:net');
const { seal, open } = require('../lib/relay-wire');
const source = fs.readFileSync(path.resolve(__dirname, '../lib/relay-mqtt.js'), 'utf8');
const topicRoot = 'frameo/v1/' + '01'.repeat(16);
const subscribe = topicRoot + '/poll', publish = topicRoot + '/reply';
const connack = Buffer.from([0x20, 2, 0, 0]);
const suback = Buffer.from([0x90, 3, 0, 1, 0]);
const packet = { box: Buffer.alloc(40, 0x41).toString('base64') };

function publishFrame(topic, payload, type = 0x30) {
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const bodyLength = 2 + topic.length + data.length;
  const header = [type];
  for (let size = bodyLength; ; size = Math.floor(size / 128)) {
    header.push((size & 127) | (size > 127 ? 128 : 0));
    if (size <= 127) break;
  }
  return Buffer.concat([Buffer.from([...header, 0, topic.length]), Buffer.from(topic), data]);
}

class FakeSocket extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.writes = [];
    this.writable = true;
    this.destroyed = this.blocked = false;
  }
  write(bytes) { this.writes.push(Buffer.from(bytes)); return !this.blocked; }
  end(bytes) { this.write(bytes); this.destroy(); }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.writable = false;
    this.emit('close');
  }
  receive(bytes) { this.emit('data', bytes); }
  handshake() { this.emit('connect'); this.receive(Buffer.concat([connack, suback])); }
}

function harness() {
  const sockets = [], packets = [], timers = new Map();
  const fakeNet = { isIPv4, createConnection(options) {
    const socket = new FakeSocket(options);
    sockets.push(socket);
    return socket;
  } };
  const requireDouble = id => {
    if (id === 'node:net') return fakeNet;
    assert.equal(id, 'node:crypto');
    return require(id);
  };
  const local = { exports: {} };
  const timer = (fn, ms) => { const token = { fn, ms }; timers.set(token, true); return token; };
  new Function('module', 'require', 'setTimeout', 'clearTimeout', source)(local, requireDouble, timer, token => timers.delete(token));
  function runTimer() {
    assert.equal(timers.size, 1);
    const [next] = timers.keys();
    timers.delete(next);
    next.fn();
    return next.ms;
  }
  function start(options = {}) {
    return local.exports.startTransport({
      host: '192.168.3.8', subscribe, publish, onPacket: value => packets.push(value), ...options,
    });
  }
  return { start, runTimer, timers, sockets, packets };
}

test('invalid addresses, ports and topic pairs never reach the socket factory', () => {
  const f = harness();
  for (const host of ['', 'example.invalid', '127.0.0.1', '::1', '0.0.0.0', '169.254.1.1', '172.15.0.1',
    '172.32.0.1', '192.169.1.1', '100.64.0.1', '10.0.0.300', '10.0.00.1', '::ffff:10.1.2.3', '10.0.0.1\n']) {
    assert.throws(() => f.start({ host }), /RELAY_CONFIGURATION/);
  }
  for (const port of [null, 0, '1883', -1, 65536, 1.5]) assert.throws(() => f.start({ port }));
  for (const invalid of ['frameo/v1/+/poll', topicRoot + '/#', topicRoot + '/other', subscribe + '\n',
    'frameo/v1/' + 'AF'.repeat(16) + '/poll', 'frameo/v1/' + '02'.repeat(16) + '/poll', publish]) {
    assert.throws(() => f.start({ subscribe: invalid }));
  }
  assert.throws(() => f.start({ onPacket: null }));
  assert.equal(f.sockets.length, 0);
  for (const host of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.255.254']) f.start({ host }).close();
  assert.equal(f.sockets.length, 4);
  assert.equal(f.timers.size, 0);
});

test('clean MQTT 3.1.1 handshake and matching SUBACK gate all sends, with no queue or retained data', () => {
  const f = harness(), transport = f.start(), [socket] = f.sockets;
  assert.deepEqual(socket.options, { host: '192.168.3.8', port: 1883, family: 4 });
  assert.equal(transport.send(packet), false);
  assert.deepEqual(socket.writes, []);
  socket.emit('connect');
  const [connect] = socket.writes;
  assert.equal(connect[0], 0x10);
  assert.equal(connect[1], connect.length - 2);
  assert.deepEqual([...connect.subarray(2, 12)], [0, 4, 77, 81, 84, 84, 4, 2, 0, 30]);
  assert.match(connect.subarray(14).toString(), /^fr[a-f0-9]{20}$/);
  assert.equal(transport.send(packet), false);
  for (const byte of connack) socket.receive(Buffer.from([byte]));
  const subscription = socket.writes[1];
  assert.deepEqual([...subscription.subarray(0, 6)], [0x82, subscribe.length + 5, 0, 1, 0, subscribe.length]);
  assert.equal(subscription.subarray(6, -1).toString(), subscribe);
  assert.equal(subscription.at(-1), 0);
  socket.receive(publishFrame(subscribe, packet, 0x31));
  assert.equal(transport.send(packet), false);
  socket.receive(suback);
  assert.equal(transport.send(packet), true);
  assert.deepEqual(socket.writes[2], publishFrame(publish, packet));
  socket.blocked = true;
  assert.equal(transport.send(packet), true);
  assert.equal(transport.send(packet), false);
  socket.blocked = false;
  socket.emit('drain');
  assert.equal(transport.send(packet), true);
  assert.equal(socket.writes.length, 5);
  transport.close();
  transport.close();
  assert.equal(transport.send(packet), false);
  assert.deepEqual([...socket.writes.at(-1)], [0xe0, 0]);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.packets, []);
});

test('fragmented and coalesced traffic accepts only exact-topic nonretained QoS 0 encrypted envelopes', () => {
  const f = harness(), transport = f.start(), [socket] = f.sockets;
  socket.handshake();
  const invalid = [
    publishFrame(subscribe, packet, 0x31), publishFrame(subscribe, packet, 0x32), publishFrame(subscribe, packet, 0x38),
    publishFrame(publish, packet), publishFrame(subscribe + '/extra', packet), publishFrame(subscribe, '{'),
    publishFrame(subscribe, { message: 'plaintext' }), publishFrame(subscribe, { ...packet, extra: true }),
    publishFrame(subscribe, { box: 'a'.repeat(22004) }),
  ];
  socket.receive(Buffer.concat([...invalid, publishFrame(subscribe, packet), publishFrame(subscribe, packet)]));
  assert.deepEqual(f.packets, [packet, packet]);
  const key = require('node:crypto').randomBytes(32).toString('hex');
  const value = { test: 'q'.repeat(16350) };
  const encrypted = seal(key, 'poll', value);
  const bytes = publishFrame(subscribe, encrypted);
  assert(bytes.length > 16384);
  for (let i = 0; i < bytes.length;) {
    const size = i < 10 ? 1 : 113;
    socket.receive(bytes.subarray(i, i + size));
    i += size;
  }
  assert.deepEqual(open(key, 'poll', f.packets[2]), value);
  assert.equal(transport.send(encrypted), true);
  assert.deepEqual(socket.writes.at(-1), publishFrame(publish, encrypted));
  for (const invalidPacket of [null, {}, false, { data: 'plain' }, { ...packet, extra: true }, { box: 'a'.repeat(22004) }]) {
    assert.equal(transport.send(invalidPacket), false);
  }
  transport.close();
});

test('bad broker acknowledgements and oversize or malformed headers close the socket without queuing a publication', () => {
  for (const bad of [[0x20, 2, 0, 5], [0x20, 2, 1, 0], [...connack, 0x90, 3, 0, 2, 0],
    [...connack, 0x90, 3, 0, 1, 128], [...connack, ...suback, 0x30, 0x80, 0x80, 0x80],
    [...connack, ...suback, 0x30, 0x80, 0xc0, 1], [...connack, ...suback, 0x30, 0x80, 0]]) {
    const f = harness(), transport = f.start(), [socket] = f.sockets;
    socket.emit('connect');
    socket.receive(Buffer.from(bad));
    assert(socket.destroyed);
    assert.equal(transport.send(packet), false);
    assert.equal(f.timers.size, 1);
    transport.close();
    assert.equal(f.timers.size, 0);
  }
});

test('timeouts, pings and socket errors use one capped reconnect timer and stale sessions cannot inject or send', () => {
  const f = harness(), transport = f.start(), [first] = f.sockets;
  assert.equal(f.runTimer(), 8000);
  assert(first.destroyed);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    assert.equal(f.runTimer(), delay);
    f.sockets.at(-1).emit('error', Error('unavailable'));
  }
  f.runTimer();
  const active = f.sockets.at(-1);
  active.handshake();
  first.receive(publishFrame(subscribe, packet));
  assert.deepEqual(f.packets, []);
  assert.equal(f.runTimer(), 15000);
  assert.deepEqual([...active.writes.at(-1)], [0xc0, 0]);
  active.receive(Buffer.from([0xd0, 0]));
  assert.equal(f.runTimer(), 15000);
  assert.equal(f.runTimer(), 10000);
  assert(active.destroyed);
  assert.equal(transport.send(packet), false);
  assert.equal(f.runTimer(), 1000);
  const last = f.sockets.at(-1);
  last.handshake();
  assert.equal(transport.send(packet), true);
  transport.close();
  last.emit('error', Error('already closed'));
  assert.equal(f.timers.size, 0);
});

test('reverse direction uses only configured topics and consumer failures never stop the parser', async () => {
  const f = harness();
  let calls = 0;
  const transport = f.start({ subscribe: publish, publish: subscribe, port: 2123, onPacket: () => {
    if (++calls === 1) throw Error('failed');
    if (calls === 2) return Promise.reject(Error('failed'));
  } });
  const [socket] = f.sockets;
  socket.handshake();
  socket.receive(Buffer.concat(Array(3).fill(publishFrame(publish, packet))));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
  assert.equal(transport.send(packet), true);
  assert.deepEqual(socket.writes.at(-1), publishFrame(subscribe, packet));
  transport.close();
});
