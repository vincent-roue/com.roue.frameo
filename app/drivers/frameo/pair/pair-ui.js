(function () {
  'use strict';
  var repair = document.body.dataset.mode === 'repair';
  var form = document.getElementById('pair-form');
  var codeInput = document.getElementById('code');
  var senderInput = document.getElementById('sender');
  var submit = document.getElementById('submit');
  var status = document.getElementById('status');
  var errorBox = document.getElementById('error');
  var scanButton = document.getElementById('scan');
  var refreshButton = document.getElementById('refresh');
  var manageAccessButton = document.getElementById('manage-access');
  var modeSend = document.getElementById('access-mode-send');
  var modeView = document.getElementById('access-mode-view');
  var modeManage = document.getElementById('access-mode-manage');
  var connectionContent = document.getElementById('connection-content');
  var accessGuide = document.getElementById('access-guide');
  var accessSender = document.getElementById('access-sender');
  var accessStatus = document.getElementById('access-status');
  var accessError = document.getElementById('access-error');
  var verifyButton = document.getElementById('access-verify');
  var enableViewButton = document.getElementById('access-enable-view');
  var laterButton = document.getElementById('access-later');
  var backButton = document.getElementById('access-back');
  var pendingCandidate = null;
  var pendingConfirmation = false;
  var recovering = false;
  var stopped = false;
  var diagnosticHint = document.getElementById('diagnostic-hint');
  var pairOptions = document.getElementById('pair-options');
  var friendInputs = document.getElementById('friend-inputs');
  var unusedOptions = document.getElementById('unused-options');
  var pendingMode = 'send';
  var createdCandidate = null;
  var activeAccessState = null;
  var completed = false;
  var busy = false;
  var summary = document.getElementById('pair-summary');
  var unusedList = document.getElementById('unused-list');
  var findUnused = document.getElementById('find-unused');
  var original = null, preferencesReady = !repair;
  function t(key) { return Homey.__(key); }
  // Homey errors can contain technical or private values. Only show exact
  // translations we expect from our driver, even for createDevice failures.
  function readableError(error, fallback) {
    var allowed = ['code_invalid', 'sender_invalid', 'code_expired', 'frame_unavailable', 'frame_refused',
      'not_ready', 'unsupported_runtime', 'timeout', 'busy', 'session_closed', 'already_added', 'wrong_frame', 'pair_failed',
      'refresh_failed', 'aborted', 'access_mode_invalid', 'frame_limit', 'identity_conflict'];
    for (var i = 0; i < allowed.length; i++) {
      var safe = t('errors.' + allowed[i]);
      if (safe && error && error.message === safe) return safe;
    }
    return fallback ? t(fallback) : '';
  }
  function stopPairing(message) {
    stopped = true;
    pendingConfirmation = false;
    codeInput.value = '';
    status.textContent = '';
    errorBox.textContent = t(message);
    diagnosticHint.hidden = false;
    submit.hidden = true;
  }
  var language = '';
  try { language = String(t('pair.language')).toLowerCase().split(/[-_]/)[0]; } catch (_) {}
  if (!['fr', 'en', 'nl', 'de'].includes(language)) language = String(navigator.language || 'en').toLowerCase().split(/[-_]/)[0];
  if (!['fr', 'en', 'nl', 'de'].includes(language)) language = 'en';
  if (document.documentElement) document.documentElement.lang = language;
  function selectedMode() { return modeManage.checked ? 'manage' : (modeView && modeView.checked ? 'view' : 'send'); }
  function summarize() {
    if (!summary || !preferencesReady) return;
    var mode = selectedMode(), sender = senderInput.value.trim();
    var label = function (name, value) { return name + ' · ' + t('access.' + value + '_title'); };
    var changed = original && (original.senderName !== sender || original.mode !== mode);
    summary.textContent = (original ? original.name + '\n' : '') +
      (changed ? t('repair.previous') + ' · ' + label(original.senderName, original.mode) + '\n' : '') +
      t('pair.summary') + ' · ' + label(sender, mode);
  }
  function setPreferences(value) {
    if (!value || typeof value.senderName !== 'string' || !value.senderName.trim() || !['view', 'manage', 'send'].includes(value.mode)) {
      throw new Error(t('repair.preferences_failed'));
    }
    original = value;
    senderInput.value = value.senderName;
    modeSend.checked = value.mode === 'send';
    modeView.checked = value.mode === 'view';
    modeManage.checked = value.mode === 'manage';
    preferencesReady = true; summarize();
  }
  function needsManagement() { return activeAccessState.mode === 'manage'; }
  function accessSatisfied(state) { return state.mode !== 'send' && state.mayView && (!needsManagement() || state.mayManage); }
  document.querySelectorAll('[data-i18n]').forEach(function (element) { element.textContent = t(element.dataset.i18n); });
  Homey.setTitle(t(repair ? 'repair.title' : 'pair.title'));
  var mobile = Boolean(navigator.userAgentData && navigator.userAgentData.mobile) || /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  scanButton.hidden = !mobile;
  document.getElementById('manual-divider').hidden = !mobile;
  var scanner = FrameoScanner.create({
    button: scanButton, fileInput: document.getElementById('qr-file'), overlay: document.getElementById('scanner-overlay'),
    video: document.getElementById('scanner-video'), canvas: document.getElementById('scanner-canvas'),
    closeButton: document.getElementById('scanner-close'), photoButton: document.getElementById('scanner-photo'),
    returnFocusElement: codeInput, previewElement: document.getElementById('scanner-video').parentElement,
    status: document.getElementById('scanner-status'), translate: t, parseCode: FrameoQr.parse,
    decode: function (image) { return jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' }); },
    onCode: function (code) {
      if (busy || stopped || pendingConfirmation || pendingCandidate || createdCandidate || activeAccessState || completed) return;
      codeInput.value = code.length === 10 ? code.match(/.{1,2}/g).join(' ') : code;
      codeInput.removeAttribute('aria-invalid'); errorBox.textContent = ''; status.textContent = t('qr.scanned');
      submit.focus();
    }
  });
  function setBusy(value) {
    busy = value;
    var locked = Boolean(stopped || pendingConfirmation || pendingCandidate || createdCandidate);
    pairOptions.hidden = friendInputs.hidden = unusedOptions.hidden = locked;
    if (findUnused) findUnused.disabled = value || locked || completed;
    submit.disabled = value || stopped || Boolean(createdCandidate) || completed || !preferencesReady;
    if (refreshButton) refreshButton.disabled = value || locked || completed;
    if (manageAccessButton) manageAccessButton.disabled = value || locked || completed;
    locked = locked || !preferencesReady;
    codeInput.disabled = senderInput.disabled = modeSend.disabled = modeManage.disabled = value || locked || completed;
    if (modeView) modeView.disabled = value || locked || completed;
    if (enableViewButton) enableViewButton.disabled = value || completed;
    verifyButton.disabled = laterButton.disabled = value || completed;
    if (backButton) backButton.disabled = value || completed;
    scanner.setDisabled(value || locked || Boolean(activeAccessState) || completed);
  }
  async function unused(key) {
    if (busy || stopped || completed || pendingConfirmation || pendingCandidate || createdCandidate || activeAccessState) return;
    setBusy(true); unusedList.replaceChildren();
    try {
      var links = key ? await Homey.emit('forget_unused_pairing', { key: key, confirmation: 'forget-local' })
        : await Homey.emit('list_unused_pairings', {});
      if (!Array.isArray(links)) throw Error();
      if (!links.length) unusedList.textContent = t('pair.no_unused');
      links.forEach(function (item) {
        var row = document.createElement('div'), label = document.createElement('p');
        label.textContent = item.name + (item.pairedAt ? ' · ' + new Date(item.pairedAt).toLocaleString(language) : '');
        var button = function (text, handler) {
          var action = document.createElement('button');
          action.type = 'button'; action.className = 'secondary-button'; action.textContent = t(text);
          action.addEventListener('click', handler);
          return action;
        };
        var remove = button('pair.forget', function () {
          var keep = button('pair.keep', function () { row.replaceChildren(label, remove); remove.focus(); });
          row.replaceChildren(label, keep, button('pair.confirm_forget', function () { return unused(item.key); }));
          keep.focus();
        });
        row.append(label, remove); unusedList.append(row);
      });
    } catch (_) { unusedList.textContent = t('errors.refresh_failed'); }
    finally { setBusy(false); }
  }
  if (findUnused) findUnused.addEventListener('click', function () { return unused(); });
  senderInput.addEventListener('input', summarize);
  [modeSend, modeView, modeManage].forEach(function (field) { field.addEventListener('change', summarize); });
  // Local values only. A frame need not be online to restore the user's choices.
  var loadingPreferences;
  if (repair) {
    setBusy(false);
    loadingPreferences = Homey.emit('repair_preferences', {}).then(setPreferences).catch(function () {
      errorBox.textContent = t('repair.preferences_failed');
    }).finally(function () { setBusy(busy); });
  } else summarize();
  function finish() {
    if (completed) return;
    completed = true;
    setBusy(false);
    Homey.done();
  }
  function accessState(value, fallback) {
    value = value || {}; fallback = fallback || {};
    var peer = value.peer || (value.data && value.data.id) || fallback.peer;
    if (typeof peer !== 'string' || !peer) throw new Error(t('access.error'));
    var settings = value.settings || {};
    return {
      peer: peer,
      senderName: value.senderName || settings.sender_name || fallback.senderName || senderInput.value.trim() || 'Homey',
      mode: value.mode || settings.photo_access_mode || fallback.mode || 'send',
      mayView: value.mayView === true,
      mayManage: value.mayManage === true
    };
  }
  function showAccessGuide(value, fallback) {
    activeAccessState = accessState(value, fallback);
    connectionContent.hidden = true;
    accessGuide.hidden = false;
    // Sender names are user-controlled. Never render them as HTML.
    accessSender.textContent = activeAccessState.senderName;
    var enableCopy = document.getElementById('access-enable-copy');
    if (enableCopy) enableCopy.textContent = t(needsManagement() ? 'access.guide_enable' : 'access.guide_enable_view');
    accessStatus.textContent = accessSatisfied(activeAccessState) ? t(needsManagement() ? 'access.verified' : 'access.verified_view') : '';
    accessError.textContent = '';
    if (typeof scanner.stop === 'function') scanner.stop();
    setBusy(false);
    var offerView = enableViewButton && activeAccessState.mode === 'send';
    if (enableViewButton) enableViewButton.hidden = !offerView;
    verifyButton.hidden = Boolean(offerView);
    (offerView ? enableViewButton : verifyButton).focus();
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  }
  codeInput.addEventListener('input', function () { codeInput.removeAttribute('aria-invalid'); errorBox.textContent = ''; status.textContent = ''; });
  codeInput.addEventListener('blur', function () {
    var code = codeInput.value.replace(/[\s-]/g, '');
    if (/^\d{10}$/.test(code)) codeInput.value = code.match(/.{1,2}/g).join(' ');
  });
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (!preferencesReady) await loadingPreferences;
    if (!preferencesReady) return;
    if (busy || stopped || completed || createdCandidate || activeAccessState) return;
    var code, senderName = senderInput.value.trim(), mode = pendingCandidate || pendingConfirmation ? pendingMode : selectedMode();
    if (!pendingCandidate && !pendingConfirmation) {
      try { code = FrameoQr.parse(codeInput.value); }
      catch (_) { errorBox.textContent = t('errors.code_invalid'); codeInput.setAttribute('aria-invalid', 'true'); codeInput.focus(); return; }
      if (!senderName || Array.from(senderName).length > 80 || /[\u0000-\u001f\u007f]/.test(senderName)) {
        errorBox.textContent = t('errors.sender_invalid'); senderInput.closest('details').open = true; senderInput.focus(); return;
      }
    }
    var retryCreate = Boolean(pendingCandidate), alreadyAdded = false;
    diagnosticHint.hidden = true;
    setBusy(true); errorBox.textContent = ''; status.textContent = t(pendingCandidate ? 'pair.adding' : (repair || pendingConfirmation ? 'repair.connecting' : 'pair.connecting'));
    try {
      if (!pendingCandidate) {
        var result;
        if (recovering) {
          var saved = await Homey.emit('pairing_state', {});
          if (saved && saved.checking === true) {
            status.textContent = t('pair.recovering');
            return;
          }
          recovering = false;
          alreadyAdded = Boolean(saved && saved.added === true);
          result = saved && (saved.result || saved);
        } else {
          result = pendingConfirmation ? await Homey.emit('resume_pairing', {}) :
            await Homey.emit('pair_frame', { code: code, senderName: senderName, mode: mode });
        }
        pendingMode = mode;
        codeInput.value = '';
        if (!result || result.confirmationStopped === true) return stopPairing('pair.confirmation_stopped');
        if (result.repairFailed === true) return stopPairing('pair.repair_failed');
        pendingConfirmation = result.pendingConfirmation === true;
        if (pendingConfirmation) {
          status.textContent = t(result.lastAttempt === true ? 'pair.last_attempt' : 'pair.pending_confirmation');
          submit.textContent = t('pair.resume');
          diagnosticHint.hidden = result.lastAttempt !== true;
          return;
        }
        // Never offer Homey a malformed success response or a different mode.
        var id = repair ? result.peer : result.data && result.data.id;
        var confirmedMode = repair ? result.mode : result.settings && result.settings.photo_access_mode;
        if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || (repair && result.repaired !== true)
          || (confirmedMode !== undefined && confirmedMode !== mode)) return stopPairing('pair.confirmation_stopped');
        if (!repair) pendingCandidate = result;
      }
      if (repair) {
        var repaired = result;
        status.textContent = t('repair.success');
        if (mode !== 'send') {
          if (backButton) backButton.hidden = true;
          showAccessGuide(repaired, { senderName: senderName, mode: mode });
          return;
        }
      } else {
        status.textContent = t('pair.adding');
        var addition = retryCreate ? await Homey.emit('addition_state', {}) : { added: alreadyAdded };
        if (addition && addition.confirmationStopped === true) return stopPairing('pair.confirmation_stopped');
        if (!addition || typeof addition.added !== 'boolean') throw Error();
        if (!addition.added) await Homey.createDevice(pendingCandidate);
        createdCandidate = pendingCandidate;
        pendingCandidate = null;
        status.textContent = t('pair.success');
        if (mode !== 'send') {
          showAccessGuide(createdCandidate, { senderName: senderName, mode: mode });
          return;
        }
      }
      finish();
    } catch (error) {
      var safe = readableError(error);
      if (!pendingCandidate && !createdCandidate && (!safe || recovering)) {
        // An unknown transport error may hide a successful operation. Query
        // only this session on the next tap. Never send the same code again.
        if (recovering) return stopPairing('pair.confirmation_stopped');
        pendingMode = mode;
        codeInput.value = '';
        recovering = pendingConfirmation = true;
        status.textContent = t('pair.recovering');
      } else {
        status.textContent = pendingConfirmation ? t('pair.pending_confirmation') : '';
        errorBox.textContent = pendingCandidate ? t('pair.add_failed') : safe || t('errors.pair_failed');
      }
      diagnosticHint.hidden = false;
      submit.textContent = t(pendingConfirmation ? 'pair.resume' : (pendingCandidate ? 'pair.retry_add' : (repair ? 'repair.submit' : 'pair.submit')));
    } finally {
      setBusy(false);
      if (stopped) diagnosticHint.focus();
      else if (pendingConfirmation || pendingCandidate) submit.focus();
      else if (!completed && !activeAccessState && !createdCandidate) codeInput.focus();
    }
  });
  if (enableViewButton) enableViewButton.addEventListener('click', async function () {
    if (busy || completed || !activeAccessState || activeAccessState.mode !== 'send') return;
    setBusy(true); accessError.textContent = ''; accessStatus.textContent = t('access.verifying');
    try {
      var state = await Homey.emit('enable_view', { peer: activeAccessState.peer });
      if (!state || state.peer !== activeAccessState.peer || state.mode === 'send') throw new Error(t('access.error'));
      if (state.senderName) setPreferences(state);
      showAccessGuide(state, activeAccessState);
    } catch (error) {
      accessStatus.textContent = '';
      accessError.textContent = readableError(error, 'access.error');
    } finally { setBusy(false); }
  });
  verifyButton.addEventListener('click', async function () {
    if (busy || completed || !activeAccessState) return;
    setBusy(true); accessError.textContent = ''; accessStatus.textContent = t('access.verifying');
    try {
      var result = await Homey.emit('check_permissions', { peer: activeAccessState.peer });
      if (result && result.peer && result.peer !== activeAccessState.peer) throw new Error(t('access.error'));
      activeAccessState = accessState(result, activeAccessState);
      if (accessSatisfied(activeAccessState)) {
        accessStatus.textContent = t(needsManagement() ? 'access.verified' : 'access.verified_view');
        finish();
      } else {
        accessStatus.textContent = t(needsManagement() ? 'access.pending' : 'access.pending_view');
      }
    } catch (error) {
      accessStatus.textContent = '';
      accessError.textContent = readableError(error, 'access.error');
    } finally { setBusy(false); }
  });
  laterButton.addEventListener('click', function () {
    if (busy || completed || !activeAccessState) return;
    finish();
  });
  if (backButton) backButton.addEventListener('click', function () {
    if (busy || completed) return;
    activeAccessState = null;
    accessGuide.hidden = true;
    connectionContent.hidden = false;
    accessStatus.textContent = accessError.textContent = '';
    setBusy(false);
    if (manageAccessButton) manageAccessButton.focus();
  });
  if (manageAccessButton) manageAccessButton.addEventListener('click', async function () {
    if (busy || stopped || completed || pendingConfirmation || activeAccessState) return;
    setBusy(true); status.textContent = t('access.verifying'); errorBox.textContent = '';
    try {
      var state = await Homey.emit('get_access_state', {});
      showAccessGuide(state);
      status.textContent = '';
    } catch (error) {
      status.textContent = ''; errorBox.textContent = readableError(error, 'access.error');
    } finally { setBusy(false); }
  });
  if (refreshButton) refreshButton.addEventListener('click', async function () {
    if (busy || stopped || completed || pendingConfirmation || activeAccessState) return;
    setBusy(true); status.textContent = t('repair.connecting'); errorBox.textContent = '';
    try { await Homey.emit('refresh_frame', {}); status.textContent = t('repair.success'); finish(); }
    catch (error) { status.textContent = ''; errorBox.textContent = readableError(error, 'errors.refresh_failed'); }
    finally { setBusy(false); }
  });
}());
