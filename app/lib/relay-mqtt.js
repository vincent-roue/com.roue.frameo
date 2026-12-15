'use strict';

const net = require('node:net');
const { randomBytes } = require('node:crypto');

const MAX_PACKET = 24 * 1024;
const TOPIC = /^frameo\/v1\/([a-f0-9]{32})\/(poll|reply)$/;
const KEEP_ALIVE = 30;
const decoder = new TextDecoder('utf-8', { fatal: true });

function privateHost(host) {
  if (typeof host !== 'string' || !net.isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function field(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function frame(type, body) {
  const header = [type];
  let length = body.length;
  do {
    const digit = length % 128;
    length = Math.floor(length / 128);
    header.push(length ? digit | 128 : digit);
  } while (length);
  return Buffer.concat([Buffer.from(header), body]);
}

// Only the encrypted wire envelope belongs on this channel. Authentication
// and replay checks are performed by the recipient, independently of MQTT.
function envelope(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet) || Object.keys(packet).length !== 1) return null;
  const box = packet.box;
  if (typeof box !== 'string' || box.length < 40 || box.length > 22000 || box.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(box)) return null;
  return { box };
}

function startTransport({ host, port = 1883, subscribe, publish, onPacket } = {}) {
  const sub = typeof subscribe === 'string' && TOPIC.exec(subscribe);
  const pub = typeof publish === 'string' && TOPIC.exec(publish);
  if (!privateHost(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !sub || !pub || sub[1] !== pub[1] || sub[2] === pub[2] || typeof onPacket !== 'function') {
    throw new Error('RELAY_CONFIGURATION');
  }
  const receiveTopic = field(subscribe), sendTopic = field(publish);
  const clientId = 'fr' + randomBytes(10).toString('hex');
  const connectFrame = frame(0x10, Buffer.concat([
    field('MQTT'), Buffer.from([4, 2, 0, KEEP_ALIVE]), field(clientId),
  ]));
  const subscribeFrame = frame(0x82, Buffer.concat([Buffer.from([0, 1]), receiveTopic, Buffer.from([0])]));
  let current = null, closed = false, retryTimer, backoff = 1000;

  function later(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }

  function reconnect() {
    if (closed || retryTimer) return;
    retryTimer = later(() => { retryTimer = undefined; connect(); }, backoff);
    backoff = Math.min(30000, backoff * 2);
  }

  function connect() {
    if (closed || current) return;
    let socket;
    try { socket = net.createConnection({ host, port, family: 4 }); }
    catch { reconnect(); return; }
    const session = { socket, ready: false, blocked: false };
    current = session;
    let phase = 'connect', timer, pingOutstanding = false;

    function drop() {
      if (current !== session) return;
      current = null;
      clearTimeout(timer);
      socket.destroy();
      reconnect();
    }
    function write(bytes) {
      if (current !== session || socket.destroyed || !socket.writable || session.blocked) return false;
      try {
        // A false write result means these bytes were queued, not rejected.
        session.blocked = !socket.write(bytes);
        return true;
      } catch { drop(); return false; }
    }
    function ping() {
      if (current !== session) return;
      pingOutstanding = true;
      if (!write(Buffer.from([0xc0, 0]))) return drop();
      timer = later(drop, 10000);
    }
    function pingLater() {
      clearTimeout(timer);
      timer = later(ping, KEEP_ALIVE * 500);
    }

    session.send = packet => {
      if (!session.ready || session.blocked) return false;
      try {
        const payload = envelope(packet);
        if (!payload) return false;
        const data = frame(0x30, Buffer.concat([sendTopic, Buffer.from(JSON.stringify(payload))]));
        return data.length <= MAX_PACKET && write(data);
      } catch { return false; }
    };
    session.stop = () => {
      clearTimeout(timer);
      if (!session.ready || !socket.writable || socket.destroyed) return socket.destroy();
      const deadline = later(() => socket.destroy(), 1000);
      socket.once('close', () => clearTimeout(deadline));
      try { socket.end(Buffer.from([0xe0, 0])); }
      catch { clearTimeout(deadline); socket.destroy(); }
    };

    function receive(type, body) {
      if (phase === 'connack') {
        if (type !== 0x20 || body.length !== 2 || body[0] !== 0 || body[1] !== 0) return drop();
        phase = 'suback';
        if (!write(subscribeFrame)) drop();
        return;
      }
      if (phase === 'suback') {
        // MQTT permits early publications. Do not process any until the
        // broker has granted this exact subscription and QoS.
        if ((type & 0xf0) === 0x30) return;
        if (type !== 0x90 || body.length !== 3 || body.readUInt16BE() !== 1 || body[2] !== 0) return drop();
        phase = 'ready';
        session.ready = true;
        backoff = 1000;
        pingLater();
        return;
      }
      if (!session.ready) return drop();
      if (type === 0xd0 && !body.length && pingOutstanding) {
        pingOutstanding = false;
        pingLater();
        return;
      }
      // Exact flags enforce QoS 0, no duplicate and no retained publication.
      if ((type & 0xf0) !== 0x30) return drop();
      if (type !== 0x30 || body.length <= receiveTopic.length ||
          !body.subarray(0, receiveTopic.length).equals(receiveTopic)) return;
      try {
        const packet = envelope(JSON.parse(decoder.decode(body.subarray(receiveTopic.length))));
        if (packet) Promise.resolve(onPacket(packet)).catch(() => {});
      } catch { /* Invalid payloads and consumer errors stay local. */ }
    }

    // One bounded receive buffer per connection. Header and body can be split
    // at any byte, and a single TCP chunk can contain many complete packets.
    const input = Buffer.allocUnsafe(MAX_PACKET);
    let used = 0, remaining = 0, multiplier = 1, total = 0;
    socket.on('data', chunk => {
      let offset = 0;
      while (offset < chunk.length && current === session) {
        if (used === 0) input[used++] = chunk[offset++];
        if (!total) {
          if (offset >= chunk.length) return;
          const byte = chunk[offset++];
          input[used++] = byte;
          remaining += (byte & 127) * multiplier;
          if (remaining + used > MAX_PACKET) return drop();
          if (byte & 128) {
            if (used >= 4) return drop();
            multiplier *= 128;
            continue;
          }
          if (used > 2 && byte === 0) return drop();
          total = used + remaining;
        }
        const take = Math.min(total - used, chunk.length - offset);
        chunk.copy(input, used, offset, offset + take);
        used += take;
        offset += take;
        if (used === total) {
          const type = input[0], body = input.subarray(total - remaining, total);
          used = remaining = total = 0;
          multiplier = 1;
          receive(type, body);
        }
      }
    });
    timer = later(drop, 8000);
    socket.once('connect', () => {
      if (current !== session) return;
      phase = 'connack';
      if (!write(connectFrame)) drop();
    });
    socket.on('drain', () => { session.blocked = false; });
    socket.on('error', drop);
    socket.once('end', drop);
    socket.once('close', drop);
  }

  connect();
  return {
    send(packet) { return current?.send(packet) ?? false; },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      const session = current;
      current = null;
      session?.stop();
    },
  };
}

module.exports = { startTransport };
