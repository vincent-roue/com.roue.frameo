'use strict';

const Homey = require('homey');

const MAX_CONFIRMATIONS = 2;
const CONFIRMATION_WINDOW_MS = 5 * 60 * 1000;

const ERROR_KEYS = Object.freeze({
  PAIRING_CODE_INVALID: 'errors.code_invalid',
  INVALID_CODE: 'errors.code_invalid',
  PAIRING_FAILED: 'errors.pair_failed',
  PAIRING_EXPIRED: 'errors.code_expired',
  FRAME_UNAVAILABLE: 'errors.frame_unavailable',
  CONNECTION_FAILED: 'errors.frame_unavailable',
  CONNECTION_REFUSED: 'errors.frame_refused',
  ENGINE_NOT_READY: 'errors.not_ready',
  UNSUPPORTED_RUNTIME: 'errors.unsupported_runtime',
  TIMEOUT: 'errors.timeout',
  ETIMEDOUT: 'errors.timeout',
  BUSY: 'errors.busy',
  QUEUE_FULL: 'errors.busy',
  ABORTED: 'errors.aborted',
  FRAME_UNKNOWN: 'errors.frame_unavailable',
  FRAME_LIMIT: 'errors.frame_limit',
  WRONG_FRAME: 'errors.wrong_frame',
  IDENTITY_CONFLICT: 'errors.identity_conflict',
  ALREADY_ADDED: 'errors.already_added',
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
    let completedPairing = null;
    let unused = [], listVersion = 0;
    this.pairingSessions ??= new Map();
    const translate = (key) => this.homey.__(key);
    const hasDevice = peer => this.getDevices().some(item => String(item.getData().id).toLowerCase() === peer);
    const currentRepair = peer => repairDevice && this.getDevices().includes(repairDevice)
      && String(repairDevice.getData().id || '').toLowerCase() === peer;
    const reserved = peer => [...this.pairingSessions].some(([owner, proof]) =>
      owner !== session && proof.peer === peer && proof.expiresAt > Date.now());
    const linked = peer => hasDevice(peer) || reserved(peer);
    const stopConfirmation = () => {
      closed = true;
      pendingConfirmation = null;
      this.pairingSessions.delete(session);
      return { confirmationStopped: true };
    };
    session.setHandler('disconnect', async () => {
      closed = true; pendingConfirmation = null; completedPairing = null; unused = []; this.pairingSessions.delete(session);
    });
    const listUnused = async () => {
      unused = await this.homey.app.engine.unusedPairings(linked);
      listVersion++;
      return unused.map(({ name, pairedAt }, index) => ({ name, pairedAt, key: listVersion + '-' + index }));
    };
    const maintain = async task => {
      if (busy || closed || pendingConfirmation || pairedPeer) throw new Error(translate('errors.busy'));
      busy = true;
      try {
        await this.homey.app.waitUntilReady();
        if (closed) throw new Error();
        return await task();
      } catch (error) {
        throw new Error(translate(ERROR_KEYS[error?.code] || 'errors.refresh_failed'));
      } finally { busy = false; }
    };
    session.setHandler('list_unused_pairings', () => maintain(listUnused));
    session.setHandler('forget_unused_pairing', input => maintain(async () => {
      const item = unused.find((_, index) => input?.key === listVersion + '-' + index);
      if (!item || input?.confirmation !== 'forget-local') throw new Error();
      unused = [];
      await item.forget();
      return listUnused();
    }));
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
      session.setHandler('repair_preferences', async () => {
        if (closed) throw new Error(translate('errors.session_closed'));
        return { name: this.homey.app.displayName?.(repairDevice) || repairDevice.getName(), senderName: repairDevice.getSetting('sender_name') || 'Homey',
          mode: repairDevice.accessMode() };
      });
      session.setHandler('enable_view', async input => accessState(input, true));
      session.setHandler('refresh_frame', async () => {
        await accessState();
        return { refreshed: true };
      });
    }
    const checkIdentity = peer => {
      if (closed) throw new Error(translate('errors.session_closed'));
      if (repairDevice) {
        if (!currentRepair(peer)) throw new Error(translate('errors.wrong_frame'));
      } else if (hasDevice(peer)) {
        throw new Error(translate('errors.already_added'));
      }
      if (reserved(peer)) throw new Error(translate('errors.busy'));
    };
    const validProof = request => !closed && pendingConfirmation === request && this.pairingSessions.get(session) === request
      && request.expiresAt > Date.now() && !reserved(request.peer)
      && (repairDevice ? currentRepair(request.peer) : !hasDevice(request.peer));
    const validConfirmation = () => !closed && pairedPeer && completedPairing
      && this.pairingSessions.get(session)?.peer === pairedPeer && completedPairing.expiresAt > Date.now()
      && !reserved(pairedPeer) && (!repairDevice || currentRepair(pairedPeer));
    const remember = result => {
      completedPairing = { result, expiresAt: Date.now() + CONFIRMATION_WINDOW_MS };
      this.pairingSessions.set(session, { peer: pairedPeer, expiresAt: completedPairing.expiresAt });
      return result;
    };
    // If an SDK response was lost, recover only this session's own proof.
    // No pairing, network read, settings write or permission request here.
    session.setHandler('pairing_state', async (input = {}) => {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
        throw new Error(translate('errors.pair_failed'));
      }
      if (busy) return { checking: true };
      if (pendingConfirmation && validProof(pendingConfirmation)) {
        return { pendingConfirmation: true, lastAttempt: pendingConfirmation.remaining === 1 };
      }
      if (!validConfirmation()) return { confirmationStopped: true };
      return { result: completedPairing.result, added: !repairDevice && hasDevice(pairedPeer) };
    });
    // A createDevice reply can be lost after Homey created the device. Only
    // check the active session's own confirmed peer before retrying creation.
    if (!repairDevice) session.setHandler('addition_state', async (input = {}) => {
      if (busy || closed || !pairedPeer || pendingConfirmation || !input || typeof input !== 'object'
        || Array.isArray(input) || Object.keys(input).length) throw new Error(translate('errors.busy'));
      if (!validConfirmation()) return { confirmationStopped: true };
      return { added: hasDevice(pairedPeer) };
    });
    const pairing = async (input, resume) => {
      if (busy || closed || (!resume && (pendingConfirmation || pairedPeer))) throw new Error(translate('errors.busy'));
      if (resume && (!pendingConfirmation || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length)) {
        throw new Error(translate('errors.pair_failed'));
      }
      const request = resume ? pendingConfirmation : normalizeInput(repairDevice && input && !Array.isArray(input)
        ? { senderName: repairDevice.getSetting('sender_name') || 'Homey', mode: repairDevice.accessMode(), ...input }
        : input, translate);
      const { senderName, mode } = request;
      const expectedPeer = repairDevice ? String(repairDevice.getData().id).toLowerCase() : undefined;
      if (resume && (!validProof(request) || request.remaining <= 0)) return stopConfirmation();
      busy = true;
      try {
        if (typeof this.homey.app.waitUntilReady === 'function') await this.homey.app.waitUntilReady();
        if (closed) throw new Error(translate('errors.session_closed'));
        let raw, info;
        if (resume) {
          // Only the engine's partial pairing proof in this session identifies
          // the saved peer. The consumed code is never stored or submitted again.
          if (!validProof(request)) return stopConfirmation();
          request.remaining--;
          try {
            info = await this.homey.app.engine.info(request.peer, { name: senderName, pairingConfirmation: true });
          } catch (error) {
            if (closed) throw new Error(translate('errors.session_closed'));
            const stopCodes = ['FRAME_UNKNOWN', 'UNKNOWN_FRAME', 'WRONG_FRAME', 'IDENTITY_CONFLICT',
              'ENGINE_CONFIG_INVALID', 'INVALID_CONFIG', 'MISSING_CONFIG', 'AUTHENTICATION_FAILED', 'CONNECTION_REFUSED'];
            if (!validProof(request) || !request.remaining || stopCodes.includes(error?.code)) {
              return stopConfirmation();
            }
            return { pendingConfirmation: true, lastAttempt: true };
          }
          if (closed) throw new Error(translate('errors.session_closed'));
          if (!validProof(request) || info?.peer !== request.peer) return stopConfirmation();
          if (info.protocolConfirmed !== true) {
            return request.remaining ? { pendingConfirmation: true, lastAttempt: true } : stopConfirmation();
          }
          raw = { data: { id: request.peer }, name: info.name };
        } else {
          // Reserve repairs before any code is consumed. For new frames, the
          // engine also checks isLinked at commit, once it knows the peer.
          if (repairDevice) {
            checkIdentity(expectedPeer);
            this.pairingSessions.set(session, { peer: expectedPeer, expiresAt: Infinity });
          }
          try {
            raw = await this.homey.app.pairFrame(request.code, senderName, mode, {
              expectedPeer, isLinked: linked,
              onConfirmed: repairDevice ? frame => { info = frame; } : undefined,
            });
          }
          catch (error) {
            const details = error?.details;
            if (error?.code !== 'PAIR_CONFIRMATION_FAILED' || details?.paired !== true || details.confirmed !== false
              || typeof details.peer !== 'string' || !/^[a-f0-9]{64}$/i.test(details.peer)) throw error;
            const peer = details.peer.toLowerCase();
            checkIdentity(peer);
            pendingConfirmation = { peer, senderName, mode, remaining: MAX_CONFIRMATIONS, expiresAt: Date.now() + CONFIRMATION_WINDOW_MS };
            this.pairingSessions.set(session, pendingConfirmation);
            return { pendingConfirmation: true };
          }
        }
        const candidate = publicCandidate(raw, senderName, mode, translate);
        checkIdentity(candidate.data.id);
        if (info && (info.peer !== candidate.data.id || info.protocolConfirmed !== true)) return stopConfirmation();
        // A confirmed peer is terminal for this session, even if a subsequent
        // Homey settings write fails. A consumed code must never be resubmitted.
        pairedPeer = candidate.data.id; pairedSender = senderName; pairedMode = mode;
        pendingConfirmation = null;
        this.pairingSessions.set(session, { peer: pairedPeer, expiresAt: Infinity });
        if (repairDevice) {
          await repairDevice.setStoreValue('peer', candidate.data.id);
          await repairDevice.setSettings({ sender_name: senderName, photo_access_mode: mode });
          await repairDevice.setAccessMode?.(mode);
          // Use the verified info, not another network request that can time
          // out after the pairing and its settings were already committed.
          if (info) await repairDevice.recordInfo?.(info);
          if (closed) throw new Error(translate('errors.session_closed'));
          return remember({ repaired: true, peer: candidate.data.id, senderName, mode, name: repairDevice.getName(),
            mayView: info?.mayView === true, mayManage: info?.mayManage === true });
        }
        return remember(candidate);
      } catch (error) {
        // Known local validation messages contain no protocol output or credentials.
        if (repairDevice && pairedPeer && !closed) return remember({ repairFailed: true });
        const localKeys = ['errors.session_closed', 'errors.wrong_frame', 'errors.already_added', 'errors.pair_failed', 'errors.busy'];
        if (localKeys.some((key) => error?.message === translate(key))) throw new Error(error.message);
        throw new Error(translate(ERROR_KEYS[error?.code] || 'errors.pair_failed'));
      } finally {
        if (!pendingConfirmation && !pairedPeer) this.pairingSessions.delete(session);
        busy = false;
      }
    };
    session.setHandler('pair_frame', input => pairing(input, false));
    session.setHandler('resume_pairing', (input = {}) => pairing(input, true));
  }
}

module.exports = FrameoDriver;
