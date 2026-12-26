'use strict';

// Homey serves /userdata over HTTP. Never put plaintext, a caption, a key,
// a public job identifier or an enumerable filename in that directory.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');

const KEY = 'frameo_deferred_secret_v1';
const OWN = /^frameo-deferred-v1-[a-f0-9]{64}\.(bin|ok)$/;
const HEADER = 12 + 16; // nonce + GCM tag
const OPTIONS_LIMIT = 8192;
const RESERVE = 16 * 1024 * 1024;
const invalid = () => new Error('Deferred storage unavailable');

class DeferredStorage {
  #key;
  #nameKey;
  constructor(app, { root, maxBytes }) {
    this.app = app;
    this.root = root || (app.homey.platform === 'local' && process.platform === 'linux' ? '/userdata' : null);
    this.maxBytes = maxBytes;
    this.disabled = !this.root;
  }

  async #open(create = false) {
    if (this.disabled) throw invalid();
    if (this.#key) return;
    const directory = await fs.lstat(this.root);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw invalid();
    let value = await this.app.homey.settings.get(KEY);
    if (value == null && create) {
      value = randomBytes(32).toString('hex');
      await this.app.homey.settings.set(KEY, value);
      if (value !== await this.app.homey.settings.get(KEY)) throw invalid();
    }
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalid();
    const secret = Buffer.from(value, 'hex');
    this.#key = createHmac('sha256', secret).update('frameo-deferred-v1/media').digest();
    this.#nameKey = createHmac('sha256', secret).update('frameo-deferred-v1/filename').digest();
    secret.fill(0);
  }

  #filename(kind, binding) {
    const id = createHmac('sha256', this.#nameKey).update(kind).update(binding).digest('hex');
    return path.join(this.root, 'frameo-deferred-v1-' + id + '.' + kind);
  }

  #binding(job) { return JSON.stringify([job.id, job.batchId, job.createdAt, job.expiresAt]); }

  // This one-use authorization covers only proven unsent recipients. It
  // changes on every new attempt. Clocks may change without changing proof.
  #permit(job) {
    const pending = job.results.filter(item => item.status === 'waiting');
    if (!pending.length || pending.length !== new Set(pending.map(item => item.frameId)).size) throw invalid();
    return this.#filename('ok', JSON.stringify([this.#binding(job),
      pending.map(item => [item.frameId, item.attempts, item.code])]));
  }

  async #syncDirectory() {
    // Homey Pro runs Linux. Windows test fixtures cannot open directory FDs.
    if (process.platform !== 'linux') return;
    const directory = await fs.open(this.root, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }

  async #write(filename, parts) {
    const file = await fs.open(filename, 'wx', 0o600);
    try {
      for (const part of parts) await file.writeFile(part);
      await file.sync();
    } finally { await file.close(); }
    await this.#syncDirectory();
  }

  async #ensureCapacity(bytes) {
    const stats = await fs.statfs(this.root);
    const available = stats.bavail * stats.bsize;
    if (!Number.isFinite(available) || available < bytes + RESERVE) throw invalid();
  }

  async save(runtime) {
    await this.#open(true);
    if (!runtime.ciphertext) {
      const binding = this.#binding(runtime.job);
      const filename = this.#filename('bin', binding);
      const metadata = Buffer.from(JSON.stringify({ caption: runtime.caption, fit: runtime.fit, center: runtime.center }));
      if (metadata.length > OPTIONS_LIMIT || runtime.waitingBytes > this.maxBytes) throw invalid();
      await this.#ensureCapacity(runtime.waitingBytes + OPTIONS_LIMIT + HEADER + 4096);
      const image = await this.app.engine.readPrepared(runtime.prepared);
      if (!Buffer.isBuffer(image) || !image.length || image.length !== runtime.waitingBytes) throw invalid();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
      cipher.setAAD(Buffer.from(binding));
      const size = Buffer.alloc(2);
      size.writeUInt16BE(metadata.length);
      const parts = [cipher.update(size), cipher.update(metadata), cipher.update(image), cipher.final()];
      // Retain a path even on partial writes so the caller can clean up.
      runtime.ciphertext = filename;
      image.fill(0);
      metadata.fill(0);
      await this.#write(filename, [nonce, cipher.getAuthTag(), ...parts]);
    }
    await this.#ensureCapacity(4096);
    runtime.permit = this.#permit(runtime.job);
    await this.#write(runtime.permit, []);
  }

  async restore(job, remaining) {
    await this.#open();
    const binding = this.#binding(job);
    const ciphertext = this.#filename('bin', binding), permit = this.#permit(job);
    const token = await fs.lstat(permit), info = await fs.lstat(ciphertext);
    if (!token.isFile() || token.size !== 0 || !info.isFile() ||
      info.size <= HEADER + 2 || info.size > HEADER + 2 + OPTIONS_LIMIT + Math.min(this.maxBytes, remaining)) throw invalid();
    const data = await fs.readFile(ciphertext);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(data.subarray(12, HEADER));
    const clear = decipher.update(data.subarray(HEADER));
    try {
      decipher.final(); // Authenticate before parsing or handing any data to the engine.
      const size = clear.readUInt16BE();
      if (size > OPTIONS_LIMIT || size + 2 >= clear.length) throw invalid();
      const { caption, fit, center } = JSON.parse(clear.toString('utf8', 2, 2 + size));
      const bytes = clear.subarray(2 + size);
      if (bytes.length > this.maxBytes || bytes.length > remaining) throw invalid();
      const prepared = await this.app.engine.prepareImage({ contentType: bytes[0] === 137 ? 'image/png' : 'image/jpeg',
        getStream: async () => Readable.from([bytes]) });
      return { prepared, ciphertext, permit, waitingBytes: bytes.length, caption, fit, center };
    } finally { clear.fill(0); }
  }

  // Consume the authority before starting a send, even if an old Homey
  // settings snapshot later resurfaces. Failure to unlink/sync is fatal.
  async disarm(runtime) {
    if (!runtime.permit) return;
    await fs.unlink(runtime.permit);
    await this.#syncDirectory();
    runtime.permit = null;
  }

  async remove(runtime) {
    for (const field of ['permit', 'ciphertext']) if (runtime[field]) {
      await fs.unlink(runtime[field]).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await this.#syncDirectory();
      runtime[field] = null;
    }
  }

  async sweep(live) {
    if (this.disabled) return;
    const root = await fs.lstat(this.root);
    if (!root.isDirectory() || root.isSymbolicLink()) throw invalid();
    const keep = new Set([...live].flatMap(runtime => [runtime.permit, runtime.ciphertext]));
    const directory = await fs.opendir(this.root);
    let count = 0;
    for await (const item of directory) {
      if (!item.isFile() || !OWN.test(item.name)) continue;
      const filename = path.join(this.root, item.name);
      if (keep.has(filename)) continue;
      if (++count > 32) throw invalid();
      await fs.unlink(filename);
    }
    await this.#syncDirectory();
    await this.#ensureCapacity(0);
  }
}

module.exports = { DeferredStorage };
