'use strict';
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
function seal(key, purpose, value) {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  c.setAAD(Buffer.from('frameo-relay:1:' + purpose));
  const message = Buffer.from(JSON.stringify(value));
  if (message.length > 16384) throw Error('SIZE');
  return { box: Buffer.concat([nonce, c.update(message), c.final(), c.getAuthTag()]).toString('base64') };
}
function open(key, purpose, packet) {
  if (typeof packet?.box !== 'string' || packet.box.length > 22000 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(packet.box)) throw Error('PACKET');
  const bytes = Buffer.from(packet.box, 'base64');
  if (bytes.length < 30) throw Error('PACKET');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), bytes.subarray(0,12));
  d.setAAD(Buffer.from('frameo-relay:1:' + purpose));
  d.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]).toString('utf8'));
}
module.exports = { seal, open };

