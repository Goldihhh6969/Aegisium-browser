'use strict';

// Aegisium popup: unlock/lock the vault, save credentials for the active tab's
// exact domain, customize appearance/custom CSS, and export encrypted backups.
// Talks only to the background service worker and chrome.storage.local.

const $ = (id) => document.getElementById(id);
const THEME = globalThis.AegisiumTheme;
const SHORTCUT_KEY = 'AegisiumCommandShortcut';
const DEFAULT_SHORTCUT = 'Ctrl+Shift+K';

const el = {
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  settingsBtn: $('settingsBtn'),
  settingsPanel: $('settingsPanel'),
  themePreset: $('themePreset'),
  accentColor: $('accentColor'),
  accentResetBtn: $('accentResetBtn'),
  fontScale: $('fontScale'),
  fontScaleValue: $('fontScaleValue'),
  themeNote: $('themeNote'),
  packInfo: $('packInfo'),
  packImportFileBtn: $('packImportFileBtn'),
  packExportBtn: $('packExportBtn'),
  packFileInput: $('packFileInput'),
  packUrl: $('packUrl'),
  packUrlBtn: $('packUrlBtn'),
  packMsg: $('packMsg'),
  shortcutInput: $('shortcutInput'),
  shortcutResetBtn: $('shortcutResetBtn'),
  shortcutMsg: $('shortcutMsg'),
  identitySelect: $('identitySelect'),
  identityMsg: $('identityMsg'),
  cssDomain: $('cssDomain'),
  cssSavedCount: $('cssSavedCount'),
  siteCss: $('siteCss'),
  saveCssBtn: $('saveCssBtn'),
  clearCssBtn: $('clearCssBtn'),
  siteCssMsg: $('siteCssMsg'),
  currentDomain: $('currentDomain'),
  domainWarning: $('domainWarning'),
  lockedView: $('lockedView'),
  passphrase: $('passphrase'),
  unlockBtn: $('unlockBtn'),
  lockedMsg: $('lockedMsg'),
  unlockedView: $('unlockedView'),
  vaultSummary: $('vaultSummary'),
  lockBtn: $('lockBtn'),
  username: $('username'),
  password: $('password'),
  totpSecret: $('totpSecret'),
  saveBtn: $('saveBtn'),
  saveMsg: $('saveMsg'),
  exportBtn: $('exportBtn'),
  backupMsg: $('backupMsg'),
  syncBookmarksBtn: $('syncBookmarksBtn'),
  syncBookmarksMsg: $('syncBookmarksMsg'),
};

let currentDomain = null;
let isLocked = true;
let activeTheme = null;
let shortcutRecording = false;

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, locked: true, error: err && err.message ? err.message : 'Extension messaging failed' };
  }
}

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
}

async function getActiveDomain() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.url !== 'string') return null;
    const parsed = new URL(tab.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return normalizeHost(parsed.hostname) || null;
  } catch (_) {
    return null;
  }
}

function setMsg(node, text, kind) {
  node.textContent = text || '';
  node.className = `msg${kind ? ` ${kind}` : ''}`;
}

// ---------------------------------------------------------------------------
// Appearance / theme controls
// ---------------------------------------------------------------------------

function populateThemePresets() {
  el.themePreset.textContent = '';
  for (const [key, preset] of Object.entries(THEME.PRESETS)) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = preset.label;
    el.themePreset.appendChild(option);
  }
}

function syncThemeControls(theme) {
  activeTheme = theme;
  el.themePreset.value = theme.preset;
  el.accentColor.value = theme.vars['--accent'];
  el.accentResetBtn.disabled = !theme.accent;
  el.accentResetBtn.title = theme.accent ? 'Use the preset accent color' : 'Using the preset accent color';
  const percent = Math.round(theme.fontScale * 100);
  el.fontScale.value = String(percent);
  el.fontScaleValue.textContent = `${percent}%`;
  el.themeNote.textContent = `${theme.description}${theme.accent ? ' Custom accent applied.' : ''}`;
}

async function saveThemeChange(partial) {
  const resolved = await THEME.save(partial);
  THEME.apply(resolved);
  syncThemeControls(resolved);
}

function previewTheme(partial) {
  if (!activeTheme) return null;
  const preview = THEME.resolveTheme({ ...activeTheme, ...partial });
  THEME.apply(preview);
  return preview;
}

async function initTheme() {
  populateThemePresets();
  activeTheme = await THEME.initPageTheme(document);
  syncThemeControls(activeTheme);
  THEME.onChange((theme) => {
    THEME.apply(theme, document);
    syncThemeControls(theme);
  }, { immediate: false });

  el.themePreset.addEventListener('change', () => {
    // Selecting a preset returns to that preset's own accent color.
    saveThemeChange({ preset: el.themePreset.value, accent: '' });
  });

  el.accentColor.addEventListener('input', () => {
    const preview = previewTheme({ accent: el.accentColor.value });
    if (preview) {
      el.accentResetBtn.disabled = false;
      el.accentResetBtn.title = 'Use the preset accent color';
    }
  });
  el.accentColor.addEventListener('change', () => {
    saveThemeChange({ accent: el.accentColor.value });
  });
  el.accentResetBtn.addEventListener('click', () => {
    saveThemeChange({ accent: '' });
  });

  el.fontScale.addEventListener('input', () => {
    const percent = Number(el.fontScale.value) || 100;
    el.fontScaleValue.textContent = `${percent}%`;
    previewTheme({ fontScale: percent / 100 });
  });
  el.fontScale.addEventListener('change', () => {
    const percent = Number(el.fontScale.value) || 100;
    saveThemeChange({ fontScale: percent / 100 });
  });
}

// ---------------------------------------------------------------------------
// Declarative .Aegisium.json theme packs
// ---------------------------------------------------------------------------

const PACK_MAX_CHARS = 3_000_000;

function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'Aegisium-pack.Aegisium.json';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {
      // ignore
    }
  }, 1500);
}

async function refreshPackInfo() {
  const res = await send({ type: 'getThemePack' });
  if (!res || !res.ok || !res.pack) {
    el.packInfo.textContent = 'Default Aegisium appearance (no pack installed)';
    return;
  }
  const parts = [res.pack.name || 'Unnamed pack'];
  if (res.pack.author) parts.push(`by ${res.pack.author}`);
  if (res.pack.version) parts.push(`v${res.pack.version}`);
  if (res.pack.customIconBase64) parts.push('custom icon');
  el.packInfo.textContent = `Installed: ${parts.join(' Â· ')}`;
}

async function applyImportedPack(result, sourceLabel) {
  if (!result || !result.ok) {
    setMsg(el.packMsg, (result && result.error) || 'Could not import pack.', 'error');
    return false;
  }
  const theme = await THEME.load();
  THEME.apply(theme, document);
  syncThemeControls(theme);
  await refreshPackInfo();
  const iconNote = result.pack && result.pack.customIconBase64 ? ' Custom icon applied.' : '';
  const styles = result.importedStyles
    ? ` ${result.importedStyles} site style${result.importedStyles === 1 ? '' : 's'} applied.`
    : '';
  const name = (result.pack && result.pack.name) || sourceLabel || 'pack';
  setMsg(el.packMsg, `Imported ${name}.${iconNote}${styles}`, 'ok');
  return true;
}

async function importPackJsonText(text, sourceLabel) {
  if (typeof text !== 'string' || text.length > PACK_MAX_CHARS) {
    setMsg(el.packMsg, 'Pack file is too large or empty.', 'error');
    return;
  }
  setMsg(el.packMsg, 'Validating and importing packâ€¦');
  const result = await send({ type: 'importThemePack', json: text });
  await applyImportedPack(result, sourceLabel);
}

async function importPackFromFile(file) {
  if (!file) return;
  if (file.size > PACK_MAX_CHARS) {
    setMsg(el.packMsg, 'Pack file is too large.', 'error');
    return;
  }
  try {
    const text = await file.text();
    await importPackJsonText(text, file.name);
  } catch (err) {
    setMsg(el.packMsg, err && err.message ? err.message : 'Could not read pack file.', 'error');
  }
}

async function importPackFromUrl() {
  const raw = String(el.packUrl.value || '').trim();
  if (!raw) {
    setMsg(el.packMsg, 'Enter a raw .Aegisium.json URL first.', 'error');
    el.packUrl.focus();
    return;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    setMsg(el.packMsg, 'Enter a valid http(s) URL.', 'error');
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    setMsg(el.packMsg, 'Only http:// and https:// URLs are supported.', 'error');
    return;
  }

  el.packUrlBtn.disabled = true;
  setMsg(el.packMsg, 'Fetching pack JSONâ€¦');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(parsed.href, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Request failed with HTTP ${response.status}`);
    }
    const text = await response.text();
    if (text.length > PACK_MAX_CHARS) {
      throw new Error('Pack file is too large');
    }
    await importPackJsonText(text, parsed.hostname);
  } catch (err) {
    const message = err && err.name === 'AbortError' ? 'Request timed out.' : (err && err.message) || 'Could not fetch pack URL.';
    setMsg(el.packMsg, message, 'error');
  } finally {
    clearTimeout(timer);
    el.packUrlBtn.disabled = false;
  }
}

async function exportPack() {
  el.packExportBtn.disabled = true;
  setMsg(el.packMsg, 'Building .Aegisium.json packâ€¦');
  const res = await send({ type: 'exportThemePack' });
  el.packExportBtn.disabled = false;
  if (!res || !res.ok) {
    setMsg(el.packMsg, (res && res.error) || 'Could not export pack.', 'error');
    return;
  }
  const text = res.json || JSON.stringify(res.pack, null, 2);
  const filename = res.filename || 'Aegisium-pack.Aegisium.json';
  downloadTextFile(filename, text);
  setMsg(el.packMsg, `Exported ${filename}.`, 'ok');
}

async function initThemePacks() {
  await refreshPackInfo();

  el.packImportFileBtn.addEventListener('click', () => {
    el.packFileInput.value = '';
    el.packFileInput.click();
  });
  el.packFileInput.addEventListener('change', () => {
    const file = el.packFileInput.files && el.packFileInput.files[0];
    importPackFromFile(file);
  });
  el.packUrlBtn.addEventListener('click', importPackFromUrl);
  el.packUrl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      importPackFromUrl();
    }
  });
  el.packExportBtn.addEventListener('click', exportPack);
}

// ---------------------------------------------------------------------------
// Keyboard shortcut capture
// ---------------------------------------------------------------------------

function keyNameFromEvent(event) {
  const code = event.code || '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  const map = {
    Space: 'Space',
    Enter: 'Enter',
    Tab: 'Tab',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backquote: '`',
  };
  return map[code] || '';
}

function comboFromEvent(event) {
  const key = keyNameFromEvent(event);
  if (!key) return null;
  const parts = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Meta');
  return { key, modifiers: parts, combo: [...parts, key].join('+'), hasPrimary: event.ctrlKey || event.altKey || event.metaKey };
}

async function loadShortcut() {
  try {
    const stored = await chrome.storage.local.get(SHORTCUT_KEY);
    const value = stored && stored[SHORTCUT_KEY];
    if (typeof value === 'string' && value) return value;
  } catch (_) {
    // fall back
  }
  return DEFAULT_SHORTCUT;
}

async function initShortcut() {
  el.shortcutInput.value = await loadShortcut();

  const stopRecording = () => {
    shortcutRecording = false;
    el.shortcutInput.classList.remove('recording');
  };

  el.shortcutInput.addEventListener('focus', () => {
    shortcutRecording = true;
    el.shortcutInput.classList.add('recording');
    setMsg(el.shortcutMsg, 'Press a shortcut with Ctrl, Alt, or Metaâ€¦');
  });
  el.shortcutInput.addEventListener('blur', stopRecording);

  el.shortcutInput.addEventListener('keydown', async (event) => {
    if (!shortcutRecording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      el.shortcutInput.blur();
      setMsg(el.shortcutMsg, '');
      return;
    }
    const parsed = comboFromEvent(event);
    if (!parsed) {
      if (event.key === 'Backspace' || event.key === 'Delete') {
        el.shortcutInput.value = DEFAULT_SHORTCUT;
        await chrome.storage.local.set({ [SHORTCUT_KEY]: DEFAULT_SHORTCUT });
        setMsg(el.shortcutMsg, 'Shortcut reset to default.', 'ok');
      }
      return;
    }
    if (!parsed.hasPrimary) {
      setMsg(el.shortcutMsg, 'Include Ctrl, Alt, or Meta so typing does not trigger the palette.', 'error');
      return;
    }
    const combo = parsed.combo;
    try {
      await chrome.storage.local.set({ [SHORTCUT_KEY]: combo });
      el.shortcutInput.value = combo;
      setMsg(el.shortcutMsg, `Command palette shortcut set to ${combo}.`, 'ok');
      el.shortcutInput.blur();
    } catch (err) {
      setMsg(el.shortcutMsg, err && err.message ? err.message : 'Could not save shortcut.', 'error');
    }
  });

  el.shortcutResetBtn.addEventListener('click', async () => {
    try {
      await chrome.storage.local.set({ [SHORTCUT_KEY]: DEFAULT_SHORTCUT });
      el.shortcutInput.value = DEFAULT_SHORTCUT;
      setMsg(el.shortcutMsg, `Shortcut reset to ${DEFAULT_SHORTCUT}.`, 'ok');
    } catch (err) {
      setMsg(el.shortcutMsg, err && err.message ? err.message : 'Could not reset shortcut.', 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Browser identity mode
// ---------------------------------------------------------------------------

async function initIdentity() {
  const res = await send({ type: 'getIdentityMode' });
  el.identitySelect.value = res && res.mode === 'firefox' ? 'firefox' : 'chrome';

  el.identitySelect.addEventListener('change', async () => {
    const mode = el.identitySelect.value === 'firefox' ? 'firefox' : 'chrome';
    el.identitySelect.disabled = true;
    setMsg(el.identityMsg, 'Updating browser identityâ€¦');
    const result = await send({ type: 'setIdentityMode', mode });
    el.identitySelect.disabled = false;
    if (!result || !result.ok) {
      setMsg(el.identityMsg, (result && result.error) || 'Could not change browser identity.', 'error');
      return;
    }
    const label = result.mode === 'firefox' ? 'Firefox' : 'Google Chrome';
    setMsg(el.identityMsg, `Identity set to ${label}. Reload open tabs.`, 'ok');
  });
}

// ---------------------------------------------------------------------------
// Per-site custom CSS
// ---------------------------------------------------------------------------

function setSiteCssEnabled(enabled) {
  el.siteCss.disabled = !enabled;
  el.saveCssBtn.disabled = !enabled;
  el.clearCssBtn.disabled = !enabled;
}

async function loadSiteCss(domain) {
  if (!domain) {
    el.cssDomain.textContent = 'no http(s) domain';
    el.cssSavedCount.textContent = '';
    el.siteCss.value = '';
    setSiteCssEnabled(false);
    return;
  }
  el.cssDomain.textContent = domain;
  setSiteCssEnabled(true);
  const res = await send({ type: 'getSiteCss', domain });
  if (!res || !res.ok) {
    setMsg(el.siteCssMsg, (res && res.error) || 'Could not load custom CSS.', 'error');
    return;
  }
  el.siteCss.value = res.css || '';
  el.cssSavedCount.textContent = `${res.total || 0} saved rule${res.total === 1 ? '' : 's'}`;
}

async function initSiteCss() {
  await loadSiteCss(currentDomain);
  if (!currentDomain) return;

  el.saveCssBtn.addEventListener('click', async () => {
    el.saveCssBtn.disabled = true;
    setMsg(el.siteCssMsg, 'Saving and injectingâ€¦');
    const res = await send({ type: 'saveSiteCss', domain: currentDomain, css: el.siteCss.value });
    el.saveCssBtn.disabled = false;
    if (!res || !res.ok) {
      setMsg(el.siteCssMsg, (res && res.error) || 'Could not save custom CSS.', 'error');
      return;
    }
    el.siteCss.value = res.css || '';
    const count = typeof res.total === 'number' ? res.total : 0;
    el.cssSavedCount.textContent = `${count} saved rule${count === 1 ? '' : 's'}`;
    if (!res.saved) {
      setMsg(el.siteCssMsg, `Removed custom CSS for ${currentDomain}.`, 'ok');
      return;
    }
    const applied = typeof res.appliedTabs === 'number' ? res.appliedTabs : 0;
    const detail = applied > 0 ? ` Updated ${applied} open tab${applied === 1 ? '' : 's'}.` : ' It applies on every load.';
    setMsg(el.siteCssMsg, `Saved CSS for ${currentDomain}.${detail}`, 'ok');
  });

  el.clearCssBtn.addEventListener('click', async () => {
    el.clearCssBtn.disabled = true;
    setMsg(el.siteCssMsg, 'Removing custom CSSâ€¦');
    const res = await send({ type: 'saveSiteCss', domain: currentDomain, css: '' });
    el.clearCssBtn.disabled = false;
    if (!res || !res.ok) {
      setMsg(el.siteCssMsg, (res && res.error) || 'Could not remove custom CSS.', 'error');
      return;
    }
    el.siteCss.value = '';
    const count = typeof res.total === 'number' ? res.total : 0;
    el.cssSavedCount.textContent = `${count} saved rule${count === 1 ? '' : 's'}`;
    setMsg(el.siteCssMsg, `Removed custom CSS for ${currentDomain}.`, 'ok');
  });
}

// ---------------------------------------------------------------------------
// Vault state
// ---------------------------------------------------------------------------

function setStatusBadge(locked) {
  el.statusDot.className = `dot ${locked ? 'locked' : 'unlocked'}`;
  el.statusText.textContent = locked ? 'Locked' : 'Unlocked';
}

function renderLockState(locked) {
  isLocked = locked;
  setStatusBadge(locked);
  el.lockedView.hidden = !locked;
  el.unlockedView.hidden = locked;
  if (locked) {
    el.username.value = '';
    el.password.value = '';
    el.totpSecret.value = '';
    setMsg(el.saveMsg, '');
  } else {
    setMsg(el.lockedMsg, '');
    el.passphrase.value = '';
  }
  updateSaveAvailability();
}

function updateSaveAvailability() {
  const canSave = !isLocked && Boolean(currentDomain);
  el.saveBtn.disabled = !canSave;
  el.username.disabled = !canSave;
  el.password.disabled = !canSave;
  el.totpSecret.disabled = !canSave;
  if (!currentDomain) {
    el.saveBtn.title = 'Open an http(s) page to save credentials for its domain';
  } else {
    el.saveBtn.title = `Save credentials for ${currentDomain}`;
  }
}

async function refreshDomainWarning() {
  el.domainWarning.hidden = true;
  el.domainWarning.textContent = '';
  if (!currentDomain) return;
  const res = await send({ type: 'checkDomain', domain: currentDomain });
  if (!res || !res.flagged) return;
  const closest = res.closest || 'a saved domain';
  const distance = typeof res.distance === 'number' ? res.distance : '?';
  el.domainWarning.textContent =
    `Look-alike warning: ${currentDomain} is edit distance ${distance} from saved domain "${closest}". ` +
    'Aegisium will not autofill credentials on this site.';
  el.domainWarning.hidden = false;
}

async function refreshStatus(options = {}) {
  const res = await send({ type: 'getStatus' });
  if (res && res.ok) {
    const locked = res.locked === true;
    renderLockState(locked);
    if (!locked) {
      if (!options.keepMsgs) setMsg(el.lockedMsg, '');
      const entries = typeof res.entries === 'number' ? res.entries : 0;
      const domains = Array.isArray(res.domains) ? res.domains.length : 0;
      el.vaultSummary.textContent = `Unlocked Â· ${entries} credential${entries === 1 ? '' : 's'} across ${domains} domain${domains === 1 ? '' : 's'}`;
    } else {
      el.vaultSummary.textContent = 'Vault unlocked';
      if (!options.keepMsgs) setMsg(el.lockedMsg, '');
    }
    if (!locked) refreshDomainWarning();
  } else {
    // Native host missing or crashed: show as locked with a clear reason.
    renderLockState(true);
    const reason = (res && res.error) || 'Native host unavailable';
    setMsg(el.lockedMsg, `Vault unavailable: ${reason}. Build backend\\target\\release\\Aegisium.exe and run install.ps1.`, 'error');
    el.saveBtn.disabled = true;
  }
  updateSaveAvailability();
}

async function onUnlock() {
  let passphrase = el.passphrase.value;
  el.passphrase.value = '';
  if (!passphrase) {
    setMsg(el.lockedMsg, 'Enter the vault passphrase.', 'error');
    return;
  }
  el.unlockBtn.disabled = true;
  setMsg(el.lockedMsg, 'Deriving key (Argon2id)â€¦');
  const res = await send({ type: 'unlock', passphrase });
  passphrase = '';
  el.unlockBtn.disabled = false;

  if (!res || !res.ok) {
    const reason = (res && res.error) || 'Unlock failed';
    setMsg(el.lockedMsg, reason, 'error');
    return;
  }
  renderLockState(false);
  await refreshStatus({ keepMsgs: true });
  const entries = typeof res.entries === 'number' ? res.entries : 0;
  el.vaultSummary.textContent = `Unlocked Â· ${entries} credential${entries === 1 ? '' : 's'}`;
  setMsg(el.lockedMsg, '');
  el.username.focus();
}

async function onLock() {
  el.lockBtn.disabled = true;
  await send({ type: 'lock' });
  el.lockBtn.disabled = false;
  el.passphrase.value = '';
  el.username.value = '';
  el.password.value = '';
  el.totpSecret.value = '';
  setMsg(el.saveMsg, '');
  renderLockState(true);
  setMsg(el.lockedMsg, 'Vault locked. Decrypted data was wiped from memory.');
  setStatusBadge(true);
  el.passphrase.focus();
}

async function onSave() {
  // Re-read the active tab right before saving so the credential is bound
  // to the exact domain currently shown.
  const domain = await getActiveDomain();
  if (!domain) {
    setMsg(el.saveMsg, 'No http(s) domain is available for the active tab.', 'error');
    return;
  }
  const username = el.username.value.trim();
  const password = el.password.value;
  const totpSecret = el.totpSecret.value.trim();
  if (!username) {
    setMsg(el.saveMsg, 'Username is required.', 'error');
    el.username.focus();
    return;
  }
  if (!password) {
    setMsg(el.saveMsg, 'Password is required.', 'error');
    el.password.focus();
    return;
  }

  const payload = { type: 'saveCredential', domain, username, password };
  if (totpSecret) payload.totpSecret = totpSecret;

  el.saveBtn.disabled = true;
  setMsg(el.saveMsg, 'Encrypting and savingâ€¦');
  const res = await send(payload);
  el.saveBtn.disabled = false;

  if (!res || !res.ok) {
    const reason = (res && res.error) || 'Save failed';
    setMsg(el.saveMsg, reason, 'error');
    if (res && res.code === 'locked') {
      renderLockState(true);
    } else {
      // Keep the password so a validation error (e.g. bad TOTP secret) can be fixed.
      el.password.value = password;
    }
    return;
  }
  el.password.value = '';
  el.totpSecret.value = '';
  const entries = typeof res.entries === 'number' ? res.entries : 0;
  setMsg(el.saveMsg, `Saved for ${domain} (${entries} credential${entries === 1 ? '' : 's'} in vault).`, 'ok');
  await refreshStatus({ keepMsgs: true });
}

async function onExport() {
  el.exportBtn.disabled = true;
  setMsg(el.backupMsg, 'Copying encrypted vault databaseâ€¦');
  const res = await send({ type: 'exportBackup' });
  el.exportBtn.disabled = false;
  if (!res || !res.ok) {
    setMsg(el.backupMsg, (res && res.error) || 'Backup export failed.', 'error');
    return;
  }
  const filename = res.filename || 'Aegisium-backup.db';
  const location = res.path ? ` â†’ ${res.path}` : '';
  setMsg(el.backupMsg, `Backup saved: ${filename}${location}`, 'ok');
}

async function onSyncBookmarks() {
  if (!el.syncBookmarksBtn) return;
  el.syncBookmarksBtn.disabled = true;
  setMsg(el.syncBookmarksMsg, 'Syncing imported bookmarks to "Migrated Bookmarks"\u2026');
  const res = await send({ type: 'syncBookmarks' });
  el.syncBookmarksBtn.disabled = false;
  if (!res || !res.ok) {
    setMsg(el.syncBookmarksMsg, (res && res.error) || 'Bookmark sync failed.', 'error');
    return;
  }
  const synced = typeof res.synced === 'number' ? res.synced : 0;
  const skipped = typeof res.skipped === 'number' ? res.skipped : 0;
  const failed = typeof res.failed === 'number' ? res.failed : 0;
  if (synced === 0 && skipped === 0 && failed === 0) {
    setMsg(el.syncBookmarksMsg, 'No imported bookmarks found. Run "Aegisium migrate" first.', 'error');
    return;
  }
  let summary = `Synced ${synced} bookmark${synced === 1 ? '' : 's'} to "Migrated Bookmarks"`;
  if (skipped > 0) summary += ` (${skipped} already present)`;
  if (failed > 0) summary += `; ${failed} failed`;
  setMsg(el.syncBookmarksMsg, `${summary}.`, failed > 0 ? 'error' : 'ok');
}

// Bind immediately (popup.js loads at the end of body) so the button works
// even before the async theme/status initialization finishes.
if (el.syncBookmarksBtn) el.syncBookmarksBtn.addEventListener('click', onSyncBookmarks);

async function init() {
  // Open the official extension Options page for all Aegisium settings.
  el.settingsBtn.addEventListener('click', async () => {
    try {
      await chrome.runtime.openOptionsPage();
      window.close();
    } catch (error) {
      setMsg(el.themeNote, error && error.message ? error.message : 'Could not open Aegisium Settings.', 'error');
    }
  });

  await initTheme();

  currentDomain = await getActiveDomain();
  if (currentDomain) {
    el.currentDomain.textContent = currentDomain;
    el.currentDomain.className = 'value';
  } else {
    el.currentDomain.textContent = 'No http(s) page in this tab';
    el.currentDomain.className = 'value none';
  }
  updateSaveAvailability();

  el.unlockBtn.addEventListener('click', onUnlock);
  el.lockBtn.addEventListener('click', onLock);
  el.saveBtn.addEventListener('click', onSave);
  el.exportBtn.addEventListener('click', onExport);

  el.passphrase.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onUnlock();
    }
  });
  for (const input of [el.username, el.password, el.totpSecret]) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (!el.saveBtn.disabled) onSave();
      }
    });
  }

  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.type === 'vaultStateChanged') {
        refreshStatus({ keepMsgs: true });
      }
    });
  } catch (_) {
    // ignore
  }

  await Promise.all([initThemePacks(), initShortcut(), initIdentity(), initSiteCss(), refreshStatus()]);
  if (isLocked) el.passphrase.focus();
}

document.addEventListener('DOMContentLoaded', init);


