'use strict';

const Homey = require('homey');

const ERROR_KEYS = Object.freeze({
  PAIRING_CODE_INVALID: 'errors.code_invalid',
  INVALID_CODE: 'errors.code_invalid',
  PAIRING_FAILED: 'errors.pair_failed',
  PAIRING_EXPIRED: 'errors.code_expired',
  FRAME_UNAVAILABLE: 'errors.frame_unavailable',
  ENGINE_NOT_READY: 'errors.not_ready',
  UNSUPPORTED_RUNTIME: 'errors.unsupported_runtime',
  TIMEOUT: 'errors.timeout',
  ETIMEDOUT: 'errors.timeout',
  BUSY: 'errors.busy',
  QUEUE_FULL: 'errors.busy',
  ABORTED: 'errors.aborted',
  FRAME_UNKNOWN: 'errors.frame_unavailable',
  PAIR_CONFIRMATION_FAILED: 'errors.pair_failed',
});

function normalizeInput(input, translate) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(translate('errors.code_invalid'));
  }
  const code = typeof input.code === 'string' && input.code.length <= 128
    ? input.code.replace(/[\s-]/g, '') : '';
  if (!/^\d{7,31}$/.test(code)) throw new Error(translate('errors.code_invalid'));
  const senderName = typeof input.senderName === 'string' ? input.senderName.trim() : 'Homey';
  if (!senderName || Array.from(senderName).length > 80 || /[\u0000-\u001f\u007f]/.test(senderName)) {
    throw new Error(translate('errors.sender_invalid'));
  }
  const mode = input.mode === undefined ? 'send' : input.mode;
  if (!['send', 'view', 'manage'].includes(mode)) throw new Error(translate('errors.access_mode_invalid'));
  return { code, senderName, mode };
}

function publicCandidate(candidate, senderName, mode, translate) {
  const peer = candidate?.data?.id;
  if (typeof peer !== 'string' || !/^[a-f0-9]{64}$/i.test(peer)) {
    throw new Error(translate('errors.pair_failed'));
  }
  const name = typeof candidate.name === 'string'
    ? candidate.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100)
    : '';
  // Deliberately reconstruct the public result: engine identities never reach a view.
  return {
    name: name || 'Frameo',
    data: { id: peer.toLowerCase() },
    store: { peer: peer.toLowerCase(), access_mode_initialized: true },
    settings: { sender_name: senderName, photo_access_mode: mode },
  };
}

class FrameoDriver extends Homey.Driver {
  async onPair(session) {
    this.registerPairingHandlers(session, null);
  }

  async onRepair(session, device) {
    this.registerPairingHandlers(session, device);
  }

  registerPairingHandlers(session, repairDevice) {
    let busy = false;
    let closed = false;
    let pairedPeer = null;
    let pairedSender = 'Homey';
    let pairedMode = 'send';
    let pendingConfirmation = null;
    const translate = (key) => this.homey.__(key);
    session.setHandler('disconnect', async () => { closed = true; pendingConfirmation = null; });
    const accessState = async (input = {}, enableView = false) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
      if (busy || closed || pendingConfirmation) throw new Error(translate('errors.busy'));
      const peer = repairDevice?.getData().id || pairedPeer;
      if (!peer || (input.peer !== undefined && input.peer !== peer)) throw new Error(translate('errors.wrong_frame'));
      if (enableView && (!repairDevice || input.peer !== peer)) throw new Error(translate('errors.wrong_frame'));
      busy = true;
      try {
        const device = repairDevice || this.getDevices().find(item => item.getData().id === peer);
        // Reading permissions never changes local access, even if an old view
        // still sends { mode: 'manage' }. Only an explicit repair action can opt in.
        if (enableView && device.accessMode() === 'send') await device.setAccessMode('view');
        const senderName = device?.getSetting('sender_name') || pairedSender;
        let info;
        if (device) { info = await device.refreshInfo(); }
        else {
          await this.homey.app.waitUntilReady();
          info = await this.homey.app.engine.info(peer, { name: senderName });
        }
        if (info?.peer !== undefined && info.peer !== peer) throw new Error(translate('errors.wrong_frame'));
        return { peer, name: info?.name || device?.getName() || 'Frameo', senderName,
          mode: device?.accessMode() || pairedMode, mayView: info?.mayView === true, mayManage: info?.mayManage === true };
      } catch (error) {
        throw new Error(translate(ERROR_KEYS[error?.code] || 'errors.refresh_failed'));
      } finally { busy = false; }
    };
    session.setHandler('get_access_state', async input => accessState(input));
    session.setHandler('check_permissions', async input => accessState(input));
    if (repairDevice) {
      session.setHandler('enable_view', async input => accessState(input, true));
      session.setHandler('refresh_frame', async () => {
        await accessState();
        return { refreshed: true };
      });
    }
    const checkIdentity = peer => {
      if (closed) throw new Error(translate('errors.session_closed'));
      if (repairDevice) {
        if (peer !== String(repairDevice.getData().id || '').toLowerCase()) throw new Error(translate('errors.wrong_frame'));
      } else if (this.getDevices().some(device => String(device.getData().id).toLowerCase() === peer)) {
        throw new Error(translate('errors.already_added'));
      }
    };
    const pairing = async (input, resume) => {
      if (busy || closed || (!resume && pendingConfirmation)) throw new Error(translate('errors.busy'));
      if (resume && (!pendingConfirmation || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length)) {
        throw new Error(translate('errors.pair_failed'));
      }
      const request = resume ? pendingConfirmation : normalizeInput(input, translate);
      const { senderName, mode } = request;
      busy = true;
      try {
        if (typeof this.homey.app.waitUntilReady === 'function') await this.homey.app.waitUntilReady();
        if (closed) throw new Error(translate('errors.session_closed'));
        let raw, info;
        if (resume) {
          // Only the engine's partial pairing proof in this session identifies
          // the saved peer. The consumed code is never stored or submitted again.
          checkIdentity(request.peer);
          info = await this.homey.app.engine.info(request.peer, { name: senderName });
          if (info?.peer !== request.peer) throw new Error(translate('errors.wrong_frame'));
          if (info.protocolConfirmed !== true) throw new Error(translate('errors.pair_failed'));
          raw = { data: { id: request.peer }, name: info.name };
        } else {
          try { raw = await this.homey.app.pairFrame(request.code, senderName, mode); }
          catch (error) {
            const details = error?.details;
            if (error?.code !== 'PAIR_CONFIRMATION_FAILED' || details?.paired !== true || details.confirmed !== false
              || typeof details.peer !== 'string' || !/^[a-f0-9]{64}$/i.test(details.peer)) throw error;
            const peer = details.peer.toLowerCase();
            checkIdentity(peer);
            pendingConfirmation = { peer, senderName, mode };
            return { pendingConfirmation: true };
          }
        }
        const candidate = publicCandidate(raw, senderName, mode, translate);
        checkIdentity(candidate.data.id);
        pairedPeer = candidate.data.id; pairedSender = senderName; pairedMode = mode;
        if (repairDevice) {
          await repairDevice.setStoreValue('peer', candidate.data.id);
          await repairDevice.setSettings({ sender_name: senderName, photo_access_mode: mode });
          await repairDevice.setAccessMode?.(mode);
          if (info) await repairDevice.recordInfo?.(info);
          else info = await repairDevice.refreshInfo() || repairDevice.lastInfo;
          pendingConfirmation = null;
          return { repaired: true, peer: candidate.data.id, senderName, mode, name: repairDevice.getName(),
            mayView: info?.mayView === true, mayManage: info?.mayManage === true };
        }
        pendingConfirmation = null;
        return candidate;
      } catch (error) {
        // Known local validation messages contain no protocol output or credentials.
        const localKeys = ['errors.session_closed', 'errors.wrong_frame', 'errors.already_added', 'errors.pair_failed'];
        if (localKeys.some((key) => error?.message === translate(key))) throw new Error(error.message);
        throw new Error(translate(ERROR_KEYS[error?.code] || 'errors.pair_failed'));
      } finally {
        busy = false;
      }
    };
    session.setHandler('pair_frame', input => pairing(input, false));
    session.setHandler('resume_pairing', (input = {}) => pairing(input, true));
  }
}

module.exports = FrameoDriver;
