'use strict';

const $ = (id) => document.getElementById(id);
const theme = globalThis.AegisiumTheme;

async function send(message) {
  try { return await chrome.runtime.sendMessage(message); }
  catch (error) { return { ok: false, error: error?.message || 'Extension messaging failed' }; }
}
function feedback(id, text, kind = '') {
  const node = $(id); node.textContent = text || ''; node.className = `feedback${kind ? ` ${kind}` : ''}`;
}
function setBusy(button, busy, text) {
  button.disabled = busy;
  if (text) button.textContent = text;
}

async function refreshVaultStatus() {
  const result = await send({ type: 'getStatus' });
  const status = $('vault-status');
  if (!result?.ok) {
    status.textContent = 'Native vault unavailable';
    status.classList.add('error');
    $('vault-locked').hidden = false;
    return;
  }
  const locked = result.locked !== false;
  status.textContent = locked ? 'Locked' : `Unlocked Â· ${Number(result.entries) || 0} entries`;
  status.classList.toggle('error', false);
  $('vault-locked').hidden = !locked;
  $('unlock-vault').textContent = result.initialized ? 'Unlock vault' : 'Create encrypted vault';
}

async function unlockVault() {
  const button = $('unlock-vault');
  const passphrase = $('master-password').value;
  if (!passphrase) { feedback('vault-message', 'Enter a master password.', 'error'); return; }
  setBusy(button, true, 'Unlockingâ€¦');
  const result = await send({ type: 'unlock', passphrase });
  $('master-password').value = '';
  button.disabled = false;
  button.textContent = 'Create / unlock vault';
  if (!result?.ok) { feedback('vault-message', result?.error || 'Vault unlock failed.', 'error'); return; }
  feedback('vault-message', 'Vault unlocked. It will lock according to the inactivity timeout.', 'ok');
  await refreshVaultStatus();
}

async function lockVault() {
  const result = await send({ type: 'lock' });
  feedback('vault-message', result?.ok ? 'Vault locked.' : (result?.error || 'Vault locked locally.'), result?.ok ? 'ok' : 'error');
  await refreshVaultStatus();
}

async function setAutoLock() {
  const minutes = Number($('auto-lock').value);
  const result = await send({ type: 'setAutoLock', minutes });
  feedback('vault-message', result?.ok ? (minutes ? `Auto-lock set to ${minutes} minutes.` : 'Automatic lock disabled.') : (result?.error || 'Could not save auto-lock timeout.'), result?.ok ? 'ok' : 'error');
}

async function migrateProfile() {
  const button = $('migrate-profile');
  setBusy(button, true, 'Importingâ€¦');
  const result = await send({ type: 'migrateProfile', browser: $('migration-browser').value });
  button.disabled = false; button.textContent = 'Import profile';
  if (!result?.ok) { feedback('vault-message', result?.error || 'Profile migration failed.', 'error'); return; }
  feedback('vault-message', `Imported ${result.bookmarks_extracted || 0} bookmarks and ${result.history_extracted || 0} history entries from ${result.browser || $('migration-browser').value}.`, 'ok');
  await refreshVaultStatus();
}

async function importCsv() {
  const input = $('password-csv');
  const file = input.files?.[0];
  if (!file) { feedback('vault-message', 'Choose a password CSV export first.', 'error'); return; }
  if (file.size > 5_000_000) { feedback('vault-message', 'CSV file is larger than the 5 MB limit.', 'error'); return; }
  const button = $('import-csv');
  setBusy(button, true, 'Importingâ€¦');
  try {
    const data = await file.text();
    const result = await send({ type: 'importPasswordsCsv', data });
    if (!result?.ok) feedback('vault-message', result?.error || 'CSV import failed.', 'error');
    else feedback('vault-message', `Imported ${result.imported || result.entries || 0} password entries from ${file.name}.`, 'ok');
  } catch (error) {
    feedback('vault-message', error?.message || 'Could not read the CSV file.', 'error');
  } finally {
    button.disabled = false; button.textContent = 'Import password CSV'; input.value = '';
    await refreshVaultStatus();
  }
}

async function applyIdentity() {
  const mode = $('identity-profile').value;
  const customUserAgent = $('custom-agent').value.trim();
  if (mode === 'custom' && (!customUserAgent || customUserAgent.length > 512 || /[\r\n]/.test(customUserAgent))) {
    feedback('identity-message', 'Enter a valid User-Agent string (1â€“512 characters, one line).', 'error'); return;
  }
  const button = $('apply-identity');
  setBusy(button, true, 'Applyingâ€¦');
  const result = await send({ type: 'setIdentityMode', mode, customUserAgent });
  button.disabled = false; button.textContent = 'Apply profile';
  if (!result?.ok) { feedback('identity-message', result?.error || 'Could not apply the User-Agent profile.', 'error'); return; }
  feedback('identity-message', `${$('identity-profile').selectedOptions[0].textContent} profile applied to requests. Reload open pages to retest.`, 'ok');
}

async function saveGuardSettings() {
  const result = await send({
    type: 'saveSettings',
    settings: {
      clipboardGuardEnabled: $('clipboard-guard').checked,
      typosquatShieldEnabled: $('typosquat-shield').checked,
      doodlesEnabled: $('doodles-enabled').checked,
      searchEngine: $('search-engine').value,
      customSearchUrl: $('custom-search').value.trim(),
    },
  });
  feedback('security-message', result?.ok ? 'Security settings saved and applied to open tabs.' : (result?.error || 'Could not save security settings.'), result?.ok ? 'ok' : 'error');
  feedback('appearance-message', result?.ok ? 'Appearance and New Tab settings saved.' : (result?.error || 'Could not save settings.'), result?.ok ? 'ok' : 'error');
}

function showCustomInputs() {
  $('custom-agent-field').hidden = $('identity-profile').value !== 'custom';
  $('custom-search-field').hidden = $('search-engine').value !== 'custom';
}

async function init() {
  const presets = theme?.PRESETS || {};
  const presetSelect = $('theme-preset');
  for (const [key, preset] of Object.entries(presets)) {
    const option = document.createElement('option'); option.value = key; option.textContent = preset.label; presetSelect.append(option);
  }
  if (theme) {
    const active = await theme.load();
    presetSelect.value = active.preset;
  }
  const settingsResult = await send({ type: 'getSettings' });
  const settings = settingsResult?.ok ? settingsResult : {};
  $('clipboard-guard').checked = settings.clipboardGuardEnabled !== false;
  $('typosquat-shield').checked = settings.typosquatShieldEnabled !== false;
  $('doodles-enabled').checked = settings.doodlesEnabled !== false;
  $('search-engine').value = settings.searchEngine || 'duckduckgo';
  $('custom-search').value = settings.customSearchUrl || '';
  $('auto-lock').value = String(settings.autoLockMinutes ?? 15);
  $('identity-profile').value = settings.identityMode || 'chrome';
  $('custom-agent').value = settings.customUserAgent || '';
  showCustomInputs();
  await refreshVaultStatus();

  $('unlock-vault').addEventListener('click', unlockVault);
  $('master-password').addEventListener('keydown', (event) => { if (event.key === 'Enter') unlockVault(); });
  $('lock-vault').addEventListener('click', lockVault);
  $('auto-lock').addEventListener('change', setAutoLock);
  $('migrate-profile').addEventListener('click', migrateProfile);
  $('import-csv').addEventListener('click', importCsv);
  $('identity-profile').addEventListener('change', showCustomInputs);
  $('apply-identity').addEventListener('click', applyIdentity);
  $('search-engine').addEventListener('change', showCustomInputs);
  $('save-security-settings').addEventListener('click', saveGuardSettings);
  $('theme-preset').addEventListener('change', async () => {
    if (theme) await theme.save({ preset: $('theme-preset').value, accent: '' });
    feedback('appearance-message', 'Theme updated.', 'ok');
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'vaultStateChanged') refreshVaultStatus();
  });
}

init().catch((error) => feedback('vault-message', error?.message || 'Could not initialize settings.', 'error'));


