'use strict';

// Aegisium MV3 service worker.
// Owns the single persistent native-messaging connection to `com.aegisium.host`
// and routes popup + content-script requests to it.

importScripts('theme.js');
const THEME = globalThis.AegisiumTheme;

// Use Aegisium's docked side panel as the primary toolbar surface.
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => {
    log('side panel behavior setup failed:', err && err.message ? err.message : err);
  });
}

chrome.commands?.onCommand?.addListener((command) => {
  if (command !== 'open-Aegisium-side-panel' || !chrome.sidePanel) return;
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    const tab = Array.isArray(tabs) ? tabs[0] : null;
    if (!tab || typeof tab.windowId !== 'number') return;
    chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
      log('side panel shortcut failed:', err && err.message ? err.message : err);
    });
  });
});

const HOST_NAME = 'com.aegisium.host';
const REQUEST_TIMEOUT_MS = 30_000;
const THEME_KEY = 'AegisiumTheme';
const PACK_KEY = 'AegisiumThemePack';
const PACK_MAX_CHARS = 3_000_000;
const ICON_SIGNATURE_KEY = 'AegisiumToolbarIconSignature';
const ICON_SIZES = [16, 32, 48, 128];
const PACK_ALLOWED_FIELDS = new Set([
  'name',
  'author',
  'version',
  'theme',
  'customIconBase64',
  'siteStyles',
]);

const DEFAULT_SETTINGS = Object.freeze({
  autofillEnabled: true,
  clipboardGuardEnabled: true,
  typosquatShieldEnabled: true,
  doodlesEnabled: true,
  searchEngine: 'duckduckgo',
  customSearchUrl: '',
  autoLockMinutes: 15,
});

const SITE_CSS_KEY = 'AegisiumSiteCss';
const SITE_CSS_MAX_LENGTH = 50_000;
const IDENTITY_KEY = 'AegisiumIdentityMode';
const IDENTITY_RULE_ID = 91001;
const IDENTITY_SCRIPT_ID = 'Aegisium-firefox-identity';
const IDENTITY_RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'media',
  'websocket',
  'other',
];
let identityModeCache = 'chrome';

/** @type {chrome.runtime.Port | null} */
let nativePort = null;
let nextRequestId = 1;
/** @type {Map<number, {resolve: Function, reject: Function, timer: number}>} */
const pending = new Map();

function log(...args) {
  // Service-worker console only; never touches the native protocol stream.
  console.log('[Aegisium:bg]', ...args);
}

function nativeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function rejectAllPending(reason) {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(reason);
  }
}

function closePort(reason) {
  const port = nativePort;
  nativePort = null;
  if (port) {
    try {
      port.disconnect();
    } catch (_) {
      // already disconnected
    }
  }
  rejectAllPending(nativeError(reason || 'Native host disconnected', 'host_unavailable'));
  broadcastToTabs({ type: 'Aegisium:vaultLocked' });
  notifyExtensionPages({ type: 'vaultStateChanged', locked: true });
}

function ensurePort() {
  if (nativePort) return nativePort;

  const port = chrome.runtime.connectNative(HOST_NAME);
  nativePort = port;

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    const id = message.id;
    if (typeof id !== 'number') return;

    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);

    if (message.ok === true) {
      entry.resolve(message);
    } else {
      entry.reject(nativeError(message.error || 'Native host rejected the request', message.code || 'native_error'));
    }
  });

  port.onDisconnect.addListener(() => {
    const lastError = chrome.runtime.lastError;
    const detail = lastError && lastError.message ? lastError.message : 'native host closed the connection';
    log('native port disconnected:', detail);
    if (nativePort === port) {
      nativePort = null;
    }
    rejectAllPending(nativeError(`Aegisium native host unavailable: ${detail}`, 'host_unavailable'));
    broadcastToTabs({ type: 'Aegisium:vaultLocked' });
    notifyExtensionPages({ type: 'vaultStateChanged', locked: true });
  });

  return port;
}

/**
 * Send one request to the native host and resolve with its response.
 * The native protocol uses `action` (not `type`).
 */
function callNative(action, payload = {}) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensurePort();
    } catch (err) {
      reject(nativeError(`Could not start native host: ${err && err.message ? err.message : err}`, 'host_unavailable'));
      return;
    }

    const id = nextRequestId++;
    const timer = setTimeout(() => {
      if (pending.delete(id)) {
        reject(nativeError(`Native host timed out on "${action}"`, 'timeout'));
      }
    }, REQUEST_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer });

    try {
      port.postMessage({ id, action, ...payload });
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(nativeError(`Failed to send "${action}" to native host: ${err && err.message ? err.message : err}`, 'host_unavailable'));
    }
  });
}

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
}

/** Returns a normalized hostname for http(s) URLs only, otherwise null. */
function hostnameFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return normalizeHost(parsed.hostname) || null;
  } catch (_) {
    return null;
  }
}

function isExtensionPage(sender) {
  try {
    return Boolean(sender && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('')));
  } catch (_) {
    return false;
  }
}

/**
 * Resolve the domain a request is about. Content scripts may only act on
 * their own frame/page URL; extension pages (popup) must name the domain.
 */
function resolveRequestDomain(message, sender) {
  const fromSender = hostnameFromUrl(sender && (sender.url || (sender.tab && sender.tab.url)));
  if (fromSender) return fromSender;
  if (isExtensionPage(sender)) {
    const supplied = normalizeHost(message && message.domain);
    return supplied || null;
  }
  return null;
}

function broadcastToTabs(message) {
  try {
    chrome.tabs.query({}, (tabs) => {
      if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
      for (const tab of tabs) {
        if (typeof tab.id !== 'number') continue;
        chrome.tabs.sendMessage(tab.id, message, () => {
          // Reading lastError silences "no receiving end" errors.
          void chrome.runtime.lastError;
        });
      }
    });
  } catch (_) {
    // tabs API unavailable in this context
  }
}

function notifyExtensionPages(message) {
  try {
    chrome.runtime.sendMessage(message, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {
    // no listeners
  }
}

async function getSettings() {
  try {
    const stored = await chrome.storage.local.get({ ...DEFAULT_SETTINGS, [IDENTITY_KEY]: 'chrome', AegisiumCustomUserAgent: '' });
    return {
      autofillEnabled: stored.autofillEnabled !== false,
      clipboardGuardEnabled: stored.clipboardGuardEnabled !== false,
      typosquatShieldEnabled: stored.typosquatShieldEnabled !== false,
      doodlesEnabled: stored.doodlesEnabled !== false,
      searchEngine: ['duckduckgo', 'google', 'brave', 'startpage', 'custom'].includes(stored.searchEngine) ? stored.searchEngine : 'duckduckgo',
      customSearchUrl: typeof stored.customSearchUrl === 'string' ? stored.customSearchUrl : '',
      autoLockMinutes: Number.isFinite(Number(stored.autoLockMinutes)) ? Math.max(0, Math.min(120, Number(stored.autoLockMinutes))) : 15,
      identityMode: normalizeIdentityMode(stored[IDENTITY_KEY]),
      customUserAgent: typeof stored.AegisiumCustomUserAgent === 'string' ? stored.AegisiumCustomUserAgent : '',
    };
  } catch (_) {
    return { ...DEFAULT_SETTINGS, identityMode: 'chrome', customUserAgent: '' };
  }
}

// ---------------------------------------------------------------------------
// Browser identity mode (Google Chrome <-> Firefox)
// ---------------------------------------------------------------------------

const IDENTITY_MODES = new Set(['chrome', 'firefox', 'edge', 'safari', 'brave', 'custom']);
const Aegisium_COMPAT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function normalizeIdentityMode(value) {
  return IDENTITY_MODES.has(value) ? value : 'chrome';
}

function firefoxIdentityUserAgent() {
  let platform = '';
  try {
    platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  } catch (_) {
    platform = '';
  }
  let token = 'X11; Linux x86_64';
  if (/win/i.test(platform)) token = 'Windows NT 10.0; Win64; x64';
  else if (/mac/i.test(platform)) token = 'Macintosh; Intel Mac OS X 10.15';
  const version = '128.0';
  return `Mozilla/5.0 (${token}; rv:${version}) Gecko/20100101 Firefox/${version}`;
}

async function getIdentityMode() {
  try {
    const stored = await chrome.storage.local.get(IDENTITY_KEY);
    identityModeCache = normalizeIdentityMode(stored && stored[IDENTITY_KEY]);
  } catch (_) {
    identityModeCache = 'chrome';
  }
  return identityModeCache;
}

function userAgentForProfile(mode, customUserAgent) {
  switch (mode) {
    case 'firefox': return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';
    case 'edge': return `${Aegisium_COMPAT_UA} Edg/131.0.0.0`;
    case 'safari': return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    case 'brave': return Aegisium_COMPAT_UA;
    case 'custom': return customUserAgent;
    default: return '';
  }
}

async function getIdentitySettings() {
  try {
    const stored = await chrome.storage.local.get([IDENTITY_KEY, 'AegisiumCustomUserAgent']);
    return {
      mode: normalizeIdentityMode(stored && stored[IDENTITY_KEY]),
      customUserAgent: typeof (stored && stored.AegisiumCustomUserAgent) === 'string' ? stored.AegisiumCustomUserAgent : '',
    };
  } catch (_) {
    return { mode: 'chrome', customUserAgent: '' };
  }
}

async function applyIdentityMode(mode, customUserAgent = '') {
  const normalized = normalizeIdentityMode(mode);
  identityModeCache = normalized;
  const userAgent = userAgentForProfile(normalized, customUserAgent);

  // Aegisium's documented dynamic rules provide a user-controlled request UA
  // compatibility override. Default Chrome removes the override entirely.
  try {
    if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateDynamicRules) {
      let addRules = [];
      if (normalized !== 'chrome' && userAgent) {
        const requestHeaders = [{ header: 'user-agent', operation: 'set', value: userAgent }];
        if (normalized === 'edge') {
          requestHeaders.push(
            { header: 'sec-ch-ua', operation: 'set', value: '"Not_A Brand";v="99", "Aegisium";v="131", "Microsoft Edge";v="131"' },
            { header: 'sec-ch-ua-mobile', operation: 'set', value: '?0' },
            { header: 'sec-ch-ua-platform', operation: 'set', value: '"Windows"' },
          );
        } else if (normalized === 'brave') {
          requestHeaders.push(
            { header: 'sec-ch-ua', operation: 'set', value: '"Aegisium";v="131", "Not_A Brand";v="99"' },
            { header: 'sec-ch-ua-mobile', operation: 'set', value: '?0' },
            { header: 'sec-ch-ua-platform', operation: 'set', value: '"Windows"' },
          );
        } else {
          requestHeaders.push(
            { header: 'sec-ch-ua', operation: 'remove' },
            { header: 'sec-ch-ua-mobile', operation: 'remove' },
            { header: 'sec-ch-ua-platform', operation: 'remove' },
            { header: 'sec-ch-ua-full-version-list', operation: 'remove' },
          );
        }
        addRules = [{
          id: IDENTITY_RULE_ID,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: { urlFilter: '*', resourceTypes: IDENTITY_RESOURCE_TYPES },
        }];
      }
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [IDENTITY_RULE_ID], addRules });
    }
  } catch (err) {
    log('identity network rule update failed:', err && err.message ? err.message : err);
  }

  // Firefox's existing MAIN-world shim is used only for that selected profile.
  try {
    if (chrome.scripting && chrome.scripting.getRegisteredContentScripts) {
      const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [IDENTITY_SCRIPT_ID] });
      if (normalized === 'firefox' && existing.length === 0) {
        await chrome.scripting.registerContentScripts([{
          id: IDENTITY_SCRIPT_ID,
          matches: ['<all_urls>'],
          js: ['identity-firefox.js'],
          runAt: 'document_start',
          world: 'MAIN',
          allFrames: false,
          persistAcrossSessions: true,
        }]);
      } else if (normalized !== 'firefox' && existing.length > 0) {
        await chrome.scripting.unregisterContentScripts({ ids: [IDENTITY_SCRIPT_ID] });
      }
    }
  } catch (err) {
    log('identity content script update failed:', err && err.message ? err.message : err);
  }
}

async function setIdentityMode(mode, customUserAgent = '') {
  const normalized = normalizeIdentityMode(mode);
  if (normalized === 'custom' && (!customUserAgent || customUserAgent.length > 512 || /[\r\n]/.test(customUserAgent))) {
    throw nativeError('Custom User-Agent must be 1–512 characters on a single line.', 'invalid_request');
  }
  try {
    await chrome.storage.local.set({ [IDENTITY_KEY]: normalized, AegisiumCustomUserAgent: customUserAgent });
  } catch (_) { /* Continue with the in-memory setting. */ }
  await applyIdentityMode(normalized, customUserAgent);
  return { mode: normalized, customUserAgent };
}

async function handleSetIdentityMode(message) {
  try {
    const result = await setIdentityMode(message && message.mode, message && message.customUserAgent || '');
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, code: err.code || 'invalid_request', error: err.message || 'Invalid identity profile' };
  }
}

async function handleToggleIdentityMode() {
  const current = await getIdentityMode();
  const result = await setIdentityMode(current === 'firefox' ? 'chrome' : 'firefox');
  return { ok: true, ...result };
}

// ---------------------------------------------------------------------------
// Per-site custom CSS
// ---------------------------------------------------------------------------

function normalizeSiteDomain(value) {
  const host = normalizeHost(value);
  if (!host || host.length > 253) return '';
  if (/^\[[0-9a-f:]+\]$/i.test(host)) return host;
  const label = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
  return new RegExp(`^${label}(?:\\.${label})*$`).test(host) ? host : '';
}

async function getSiteCssMap() {
  try {
    const stored = await chrome.storage.local.get(SITE_CSS_KEY);
    const raw = stored && stored[SITE_CSS_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const map = {};
    for (const [domain, css] of Object.entries(raw)) {
      const normalized = normalizeSiteDomain(domain);
      if (normalized && typeof css === 'string' && css.trim() !== '') map[normalized] = css;
    }
    return map;
  } catch (_) {
    return {};
  }
}

async function injectSiteCss(tabId, css, frameId = 0) {
  if (!css || typeof tabId !== 'number') return false;
  try {
    await chrome.scripting.insertCSS({
      target: { tabId, frameIds: [frameId] },
      css,
      origin: 'USER',
    });
    return true;
  } catch (err) {
    log('insertCSS failed:', err && err.message ? err.message : err);
    return false;
  }
}

async function removeSiteCss(tabId, css, frameId = 0) {
  if (!css || typeof tabId !== 'number') return false;
  try {
    await chrome.scripting.removeCSS({
      target: { tabId, frameIds: [frameId] },
      css,
      origin: 'USER',
    });
    return true;
  } catch (_) {
    return false;
  }
}

/** Re-apply a CSS change to already-open top-level tabs of the exact domain. */
async function refreshOpenTabsForDomain(domain, oldCss, newCss) {
  let applied = 0;
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab || typeof tab.id !== 'number' || typeof tab.url !== 'string') continue;
      let host = null;
      try {
        const parsed = new URL(tab.url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        host = normalizeHost(parsed.hostname);
      } catch (_) {
        continue;
      }
      if (host !== domain) continue;
      if (oldCss) await removeSiteCss(tab.id, oldCss, 0);
      if (newCss) {
        const ok = await injectSiteCss(tab.id, newCss, 0);
        if (ok) applied += 1;
      }
    }
  } catch (err) {
    log('site CSS tab refresh failed:', err && err.message ? err.message : err);
  }
  return applied;
}

async function handleGetSiteCss(message, sender) {
  const map = await getSiteCssMap();
  let domain = '';
  if (isExtensionPage(sender)) {
    domain = normalizeSiteDomain(message && message.domain);
  } else {
    domain = normalizeSiteDomain(hostnameFromUrl(sender && (sender.url || (sender.tab && sender.tab.url))));
  }
  return {
    ok: true,
    domain: domain || null,
    css: domain ? map[domain] || '' : '',
    domains: Object.keys(map).sort(),
    total: Object.keys(map).length,
  };
}

async function handleSaveSiteCss(message, sender) {
  // Only extension pages (popup) may edit the CSS rulebook.
  if (!isExtensionPage(sender)) {
    return { ok: false, code: 'forbidden', error: 'Only Aegisium extension pages can save site CSS' };
  }
  const domain = normalizeSiteDomain(message && message.domain);
  if (!domain) {
    return { ok: false, code: 'invalid_request', error: 'No valid http(s) domain for this CSS rule' };
  }
  if (typeof message.css !== 'string') {
    return { ok: false, code: 'invalid_request', error: 'CSS must be text' };
  }
  if (message.css.length > SITE_CSS_MAX_LENGTH) {
    return { ok: false, code: 'too_long', error: `CSS is too long (limit ${SITE_CSS_MAX_LENGTH} characters)` };
  }
  if (/@import\b/i.test(message.css)) {
    return { ok: false, code: 'invalid_css', error: 'External @import rules are not allowed' };
  }

  const map = await getSiteCssMap();
  const oldCss = map[domain] || '';
  const trimmed = message.css.trim();
  const newCss = trimmed === '' ? '' : message.css;
  if (newCss === '') delete map[domain];
  else map[domain] = newCss;

  try {
    await chrome.storage.local.set({ [SITE_CSS_KEY]: map });
  } catch (err) {
    return { ok: false, code: 'storage_error', error: err && err.message ? err.message : 'Could not save CSS rules' };
  }

  const appliedTabs = await refreshOpenTabsForDomain(domain, oldCss, newCss);
  return {
    ok: true,
    domain,
    css: newCss,
    saved: newCss !== '',
    appliedTabs,
    domains: Object.keys(map).sort(),
    total: Object.keys(map).length,
  };
}

async function handleApplySiteCss(message, sender) {
  // Content scripts request this at document_start; the domain is derived from
  // the sender URL and never from message content.
  const senderUrl = sender && (sender.url || (sender.tab && sender.tab.url));
  const domain = normalizeSiteDomain(hostnameFromUrl(senderUrl));
  const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
  if (!domain || tabId === null) return { ok: true, applied: false };
  const map = await getSiteCssMap();
  const css = map[domain];
  if (!css) return { ok: true, applied: false };
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
  const applied = await injectSiteCss(tabId, css, frameId);
  return { ok: true, applied };
}

// ---------------------------------------------------------------------------
// Toolbar icon (theme accent emblem or pack custom PNG)
// ---------------------------------------------------------------------------

let iconSignatureMemory = '';

function hashString(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function canSetActionIcon() {
  return Boolean(
    chrome &&
      chrome.action &&
      typeof chrome.action.setIcon === 'function' &&
      typeof OffscreenCanvas !== 'undefined',
  );
}

async function getIconSignatureCache() {
  try {
    if (chrome.storage && chrome.storage.session) {
      const stored = await chrome.storage.session.get(ICON_SIGNATURE_KEY);
      return (stored && stored[ICON_SIGNATURE_KEY]) || '';
    }
  } catch (_) {
    // fall back to in-memory cache
  }
  return iconSignatureMemory;
}

async function setIconSignatureCache(signature) {
  iconSignatureMemory = signature;
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ [ICON_SIGNATURE_KEY]: signature });
    }
  } catch (_) {
    // in-memory cache still avoids redundant redraws in this worker lifetime
  }
}

async function getThemeAndPackForIcon() {
  const theme = await THEME.load();
  let meta = null;
  try {
    const stored = await chrome.storage.local.get(PACK_KEY);
    const raw = stored && stored[PACK_KEY];
    if (raw && typeof raw === 'object') meta = raw;
  } catch (_) {
    meta = null;
  }
  const customIcon = THEME.normalizeIconBase64(meta && meta.customIconBase64);
  return { theme, customIcon };
}

async function decodeCustomIconBitmap(customIconBase64) {
  if (!customIconBase64) return null;
  try {
    const binary = atob(customIconBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'image/png' });
    return await createImageBitmap(blob);
  } catch (err) {
    log('custom pack icon decode failed:', err && err.message ? err.message : err);
    return null;
  }
}

async function renderToolbarIconImageData(accent, customIconBase64) {
  const bitmap = await decodeCustomIconBitmap(customIconBase64);
  const imageData = {};
  try {
    for (const size of ICON_SIZES) {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, size, size);
      if (bitmap) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        // Fit the custom PNG inside the square while preserving its aspect ratio.
        const ratio = Math.min(size / bitmap.width, size / bitmap.height);
        const drawWidth = Math.max(1, Math.round(bitmap.width * ratio));
        const drawHeight = Math.max(1, Math.round(bitmap.height * ratio));
        const dx = Math.floor((size - drawWidth) / 2);
        const dy = Math.floor((size - drawHeight) / 2);
        ctx.drawImage(bitmap, dx, dy, drawWidth, drawHeight);
      } else {
        THEME.drawEmblem(ctx, size, accent);
      }
      imageData[size] = ctx.getImageData(0, 0, size, size);
    }
  } finally {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  }
  return imageData;
}

async function updateToolbarIcon(options = {}) {
  if (!canSetActionIcon()) return false;
  try {
    const { theme, customIcon } = await getThemeAndPackForIcon();
    const signature = `${theme.preset}|${theme.vars['--accent']}|${hashString(customIcon)}|${customIcon.length}`;
    if (!options.force) {
      const cached = await getIconSignatureCache();
      if (cached === signature) return false;
    }
    const imageData = await renderToolbarIconImageData(theme.vars['--accent'], customIcon);
    if (!Object.keys(imageData).length) return false;
    await chrome.action.setIcon({ imageData });
    await setIconSignatureCache(signature);
    return true;
  } catch (err) {
    log('toolbar icon update failed:', err && err.message ? err.message : err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Declarative .Aegisium.json packs
// ---------------------------------------------------------------------------

async function getStoredPackMeta() {
  try {
    const stored = await chrome.storage.local.get(PACK_KEY);
    const raw = stored && stored[PACK_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return {
      name: typeof raw.name === 'string' ? raw.name.slice(0, 80) : '',
      author: typeof raw.author === 'string' ? raw.author.slice(0, 80) : '',
      version: typeof raw.version === 'string' ? raw.version.slice(0, 32) : '',
      customIconBase64: THEME.normalizeIconBase64(raw.customIconBase64),
    };
  } catch (_) {
    return null;
  }
}

function validateThemePack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Pack must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!PACK_ALLOWED_FIELDS.has(key)) {
      throw new Error(`Unsupported pack field: ${key}`);
    }
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 80) {
    throw new Error('Pack "name" is required (1â€“80 characters)');
  }
  let author = '';
  if (raw.author != null) {
    if (typeof raw.author !== 'string') throw new Error('Pack "author" must be text');
    author = raw.author.trim();
    if (author.length > 80) throw new Error('Pack "author" must be 80 characters or fewer');
  }
  let version = '1.0.0';
  if (raw.version != null) {
    if (typeof raw.version !== 'string') throw new Error('Pack "version" must be text');
    version = raw.version.trim();
    if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(version)) {
      throw new Error('Pack "version" must look like 1.0.0');
    }
  }

  const themeRaw = raw.theme;
  if (!themeRaw || typeof themeRaw !== 'object' || Array.isArray(themeRaw)) {
    throw new Error('Pack "theme" must be an object');
  }
  for (const key of Object.keys(themeRaw)) {
    if (!['preset', 'accent', 'fontScale'].includes(key)) {
      throw new Error(`Unsupported theme field: ${key}`);
    }
  }
  if (typeof themeRaw.preset !== 'string' || !Object.prototype.hasOwnProperty.call(THEME.PRESETS, themeRaw.preset)) {
    throw new Error('Pack theme uses an unknown preset');
  }
  let accent = '';
  if (themeRaw.accent != null && themeRaw.accent !== '') {
    if (typeof themeRaw.accent !== 'string') throw new Error('Theme accent must be a hex color');
    accent = THEME.normalizeHex(themeRaw.accent);
    if (!accent) throw new Error('Theme accent must be a hex color like #3b82f6');
  }
  let fontScale = THEME.DEFAULT_THEME.fontScale;
  if (themeRaw.fontScale != null) {
    if (typeof themeRaw.fontScale !== 'number' || !Number.isFinite(themeRaw.fontScale)) {
      throw new Error('Theme fontScale must be a number');
    }
    fontScale = themeRaw.fontScale;
  }
  const theme = THEME.normalizeTheme({ preset: themeRaw.preset, accent, fontScale });

  let customIconBase64 = '';
  if (raw.customIconBase64 != null) {
    if (typeof raw.customIconBase64 !== 'string') {
      throw new Error('Pack "customIconBase64" must be a base64 PNG string');
    }
    if (raw.customIconBase64.trim() !== '') {
      customIconBase64 = THEME.normalizeIconBase64(raw.customIconBase64);
      if (!customIconBase64) {
        throw new Error('Pack "customIconBase64" must be a PNG image up to 256 KB');
      }
    }
  }

  const siteStyles = {};
  if (raw.siteStyles != null) {
    if (typeof raw.siteStyles !== 'object' || Array.isArray(raw.siteStyles)) {
      throw new Error('Pack "siteStyles" must be an object mapping domains to CSS');
    }
    const entries = Object.entries(raw.siteStyles);
    if (entries.length > 50) {
      throw new Error('Pack "siteStyles" supports at most 50 domains');
    }
    for (const [rawDomain, css] of entries) {
      const domain = normalizeSiteDomain(rawDomain);
      if (!domain) throw new Error(`Invalid siteStyles domain: ${rawDomain}`);
      if (typeof css !== 'string') throw new Error(`siteStyles["${domain}"] must be CSS text`);
      if (css.length > SITE_CSS_MAX_LENGTH) {
        throw new Error(`siteStyles["${domain}"] exceeds ${SITE_CSS_MAX_LENGTH} characters`);
      }
      if (/@import\b/i.test(css)) {
        throw new Error(`siteStyles["${domain}"] cannot contain @import`);
      }
      if (css.trim() !== '') siteStyles[domain] = css;
    }
  }

  return { name, author, version, theme, customIconBase64, siteStyles };
}

function packFilename(name) {
  const slug = String(name || 'Aegisium-pack')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${slug || 'Aegisium-pack'}.Aegisium.json`;
}

async function handleGetThemePack() {
  const meta = await getStoredPackMeta();
  const theme = await THEME.load();
  return {
    ok: true,
    pack: meta && (meta.name || meta.customIconBase64) ? meta : null,
    theme: { preset: theme.preset, accent: theme.accent, fontScale: theme.fontScale },
  };
}

async function handleExportThemePack(message, sender) {
  if (!isExtensionPage(sender)) {
    return { ok: false, code: 'forbidden', error: 'Only Aegisium extension pages can export packs' };
  }
  const meta = await getStoredPackMeta();
  const theme = await THEME.load();
  const siteStyles = await getSiteCssMap();
  const pack = {
    name: (meta && meta.name) || 'Aegisium Custom Pack',
    author: (meta && meta.author) || 'Aegisium user',
    version: (meta && meta.version) || '1.0.0',
    theme: { preset: theme.preset, accent: theme.accent, fontScale: theme.fontScale },
    customIconBase64: (meta && meta.customIconBase64) || '',
    siteStyles,
  };
  return {
    ok: true,
    pack,
    json: JSON.stringify(pack, null, 2),
    filename: packFilename(pack.name),
  };
}

async function handleImportThemePack(message, sender) {
  if (!isExtensionPage(sender)) {
    return { ok: false, code: 'forbidden', error: 'Only Aegisium extension pages can import packs' };
  }
  let raw = message && message.pack;
  if (typeof (message && message.json) === 'string') {
    if (message.json.length > PACK_MAX_CHARS) {
      return { ok: false, code: 'too_large', error: 'Pack file is too large' };
    }
    try {
      raw = JSON.parse(message.json);
    } catch (err) {
      return { ok: false, code: 'invalid_json', error: err && err.message ? `Invalid pack JSON: ${err.message}` : 'Invalid pack JSON' };
    }
  }
  let validated;
  try {
    validated = validateThemePack(raw);
  } catch (err) {
    return { ok: false, code: 'invalid_pack', error: err && err.message ? err.message : 'Invalid pack' };
  }

  const previousCss = await getSiteCssMap();
  const nextCss = { ...previousCss };
  const changedDomains = [];
  for (const [domain, css] of Object.entries(validated.siteStyles)) {
    if (nextCss[domain] !== css) {
      nextCss[domain] = css;
      changedDomains.push(domain);
    }
  }

  const meta = {
    name: validated.name,
    author: validated.author,
    version: validated.version,
    customIconBase64: validated.customIconBase64,
  };
  try {
    await chrome.storage.local.set({
      [THEME_KEY]: {
        preset: validated.theme.preset,
        accent: validated.theme.accent,
        fontScale: validated.theme.fontScale,
      },
      [PACK_KEY]: meta,
      [SITE_CSS_KEY]: nextCss,
    });
  } catch (err) {
    return { ok: false, code: 'storage_error', error: err && err.message ? err.message : 'Could not save pack' };
  }

  for (const domain of changedDomains) {
    await refreshOpenTabsForDomain(domain, previousCss[domain] || '', nextCss[domain] || '');
  }
  await updateToolbarIcon();

  return {
    ok: true,
    pack: meta,
    theme: validated.theme,
    importedStyles: changedDomains.length,
    totalStyles: Object.keys(nextCss).length,
    filename: packFilename(meta.name),
  };
}

async function handleStatus() {
  try {
    const res = await callNative('status');
    return {
      ok: true,
      locked: res.locked === true,
      entries: typeof res.entries === 'number' ? res.entries : 0,
      domains: Array.isArray(res.domains) ? res.domains : [],
      bookmarks: typeof res.bookmarks === 'number' ? res.bookmarks : 0,
      history: typeof res.history === 'number' ? res.history : 0,
    };
  } catch (err) {
    return {
      ok: false,
      locked: true,
      entries: 0,
      domains: [],
      bookmarks: 0,
      history: 0,
      code: err.code || 'error',
      error: err.message || 'Native host unavailable',
    };
  }
}

async function handleUnlock(message) {
  const passphrase = typeof message.passphrase === 'string' ? message.passphrase : '';
  if (!passphrase) {
    return { ok: false, code: 'invalid_request', error: 'Passphrase is required' };
  }
  try {
    const res = await callNative('unlock', { passphrase });
    broadcastToTabs({ type: 'Aegisium:vaultUnlocked' });
    notifyExtensionPages({ type: 'vaultStateChanged', locked: false, entries: res.entries || 0 });
    return {
      ok: true,
      locked: false,
      entries: typeof res.entries === 'number' ? res.entries : 0,
      domains: Array.isArray(res.domains) ? res.domains : [],
      bookmarks: typeof res.bookmarks === 'number' ? res.bookmarks : 0,
      history: typeof res.history === 'number' ? res.history : 0,
    };
  } catch (err) {
    return { ok: false, code: err.code || 'unlock_failed', error: err.message || 'Unlock failed' };
  }
}

async function handleLock() {
  try {
    await callNative('lock');
  } catch (err) {
    // Even if the host is gone, the vault is effectively locked.
    log('lock request failed:', err.message);
  }
  broadcastToTabs({ type: 'Aegisium:vaultLocked' });
  notifyExtensionPages({ type: 'vaultStateChanged', locked: true });
  return { ok: true, locked: true };
}

async function handleSaveCredential(message, sender) {
  const domain = resolveRequestDomain(message, sender);
  if (!domain) {
    return { ok: false, code: 'invalid_request', error: 'No web domain is associated with this tab' };
  }
  const username = typeof message.username === 'string' ? message.username.trim() : '';
  const password = typeof message.password === 'string' ? message.password : '';
  if (!username || !password) {
    return { ok: false, code: 'invalid_request', error: 'Username and password are required' };
  }
  const payload = { domain, username, password };
  // Optional TOTP secret: only forward when supplied. Leaving it out
  // preserves any existing secret on the backend. `clearTotp: true`
  // explicitly removes a stored secret.
  if (typeof message.totpSecret === 'string' && message.totpSecret.trim() !== '') {
    payload.totp_secret = message.totpSecret.trim();
  } else if (message.clearTotp === true) {
    payload.totp_secret = '';
  }
  try {
    const res = await callNative('save_credential', payload);
    return {
      ok: true,
      domain,
      entries: typeof res.entries === 'number' ? res.entries : 0,
      domains: Array.isArray(res.domains) ? res.domains : [],
    };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message || 'Could not save credential' };
  }
}

async function handleCheckDomain(message, sender) {
  const domain = resolveRequestDomain(message, sender);
  if (!domain) {
    return { ok: true, available: false, domain: null, flagged: false, locked: false };
  }
  const settings = await getSettings();
  if (!settings.typosquatShieldEnabled) {
    return { ok: true, available: false, domain, flagged: false, locked: false, disabled: true };
  }
  try {
    const res = await callNative('check_domain', { domain });
    return {
      ok: true,
      available: true,
      domain: res.domain || domain,
      flagged: res.flagged === true,
      closest: res.closest || null,
      distance: typeof res.distance === 'number' ? res.distance : null,
      exact: res.exact === true,
      locked: false,
    };
  } catch (err) {
    if (err.code === 'locked') {
      // Vault locked: nothing to compare against yet. Content retries after unlock.
      return { ok: true, available: false, domain, flagged: false, locked: true };
    }
    return {
      ok: false,
      available: false,
      domain,
      flagged: false,
      locked: err.code === 'host_unavailable',
      code: err.code || 'error',
      error: err.message || 'Domain check failed',
    };
  }
}

async function handleRequestAutofill(message, sender) {
  const domain = hostnameFromUrl(sender && (sender.url || (sender.tab && sender.tab.url)));
  if (!domain) {
    return { ok: true, domain: null, credentials: [] };
  }
  const settings = await getSettings();
  // `force` lets the save/update prompt check what is stored even when
  // automatic autofill has been turned off.
  if (!message.force && !settings.autofillEnabled) {
    return { ok: true, domain, credentials: [], disabled: true };
  }
  try {
    const res = await callNative('get_credentials', { domain });
    const returnedDomain = normalizeHost(res.domain);
    // Defense in depth: only ever hand back credentials when the vault
    // confirms an exact domain match for the page we are filling.
    if (res.exact_match !== true || returnedDomain !== domain) {
      return { ok: true, domain, credentials: [] };
    }
    const credentials = Array.isArray(res.credentials)
      ? res.credentials.filter(
          (c) => c && typeof c.username === 'string' && typeof c.password === 'string',
        )
      : [];
    return { ok: true, domain, credentials };
  } catch (err) {
    if (err.code === 'locked') {
      return { ok: true, domain, credentials: [], locked: true };
    }
    return {
      ok: false,
      domain,
      credentials: [],
      code: err.code || 'error',
      error: err.message || 'Could not read credentials',
    };
  }
}

async function handleRequestTotp(message, sender) {
  // TOTP codes are only ever released for the content script's own exact
  // http(s) page hostname, never for an arbitrary caller-supplied domain.
  const domain = hostnameFromUrl(sender && (sender.url || (sender.tab && sender.tab.url)));
  if (!domain) {
    return { ok: false, code: 'invalid_request', error: 'No web domain is associated with this tab' };
  }
  const payload = { domain };
  if (typeof message.username === 'string' && message.username.trim() !== '') {
    payload.username = message.username.trim();
  }
  try {
    const res = await callNative('get_totp', payload);
    if (typeof res.code !== 'string' || !/^\d{6}$/.test(res.code)) {
      return { ok: false, code: 'totp_error', error: 'Native host returned an invalid TOTP code' };
    }
    return {
      ok: true,
      domain: normalizeHost(res.domain) || domain,
      username: typeof res.username === 'string' ? res.username : '',
      code: res.code,
      seconds_remaining: typeof res.seconds_remaining === 'number' ? res.seconds_remaining : 0,
      period: typeof res.period === 'number' ? res.period : 30,
    };
  } catch (err) {
    return {
      ok: false,
      code: err.code || 'error',
      locked: err.code === 'locked' || err.code === 'host_unavailable',
      error: err.message || 'Could not generate TOTP code',
    };
  }
}

async function handleExportBackup() {
  try {
    const res = await callNative('export_backup');
    return {
      ok: true,
      path: typeof res.path === 'string' ? res.path : '',
      filename: typeof res.filename === 'string' ? res.filename : '',
      bytes: typeof res.bytes === 'number' ? res.bytes : 0,
    };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message || 'Could not export backup' };
  }
}

async function handleSearchHistory(message, sender) {
  if (!isExtensionPage(sender)) {
    return { ok: false, code: 'invalid_request', error: 'History search is only available to Aegisium pages', results: [] };
  }
  const query = typeof message.query === 'string' ? message.query.trim().slice(0, 200) : '';
  if (!query) {
    return { ok: true, results: [] };
  }
  const rawLimit = Number(message.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 10;
  try {
    const res = await callNative('search_history', { query, limit });
    const results = Array.isArray(res.results)
      ? res.results
          .filter((item) => item && typeof item.url === 'string' && /^https?:\/\//i.test(item.url))
          .map((item) => ({
            url: item.url,
            title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.url,
            kind: item.kind === 'bookmark' ? 'bookmark' : 'history',
            visit_count: typeof item.visit_count === 'number' ? item.visit_count : 0,
            last_visit: typeof item.last_visit === 'number' ? item.last_visit : 0,
            folder: typeof item.folder === 'string' ? item.folder : null,
            source: typeof item.source === 'string' ? item.source : '',
          }))
          .slice(0, limit)
      : [];
    return { ok: true, results };
  } catch (err) {
    if (err.code === 'locked') {
      return { ok: true, results: [], locked: true };
    }
    return {
      ok: false,
      results: [],
      code: err.code || 'error',
      error: err.message || 'History search failed',
    };
  }
}

const SYNC_BOOKMARKS_FOLDER_TITLE = 'Migrated Bookmarks';
const SYNC_ROOT_FOLDER_NAMES = new Set([
  'bookmarks',
  'bookmarks menu',
  'bookmarks toolbar',
  'bookmarks bar',
  'favorites bar',
  'other bookmarks',
  'root',
]);

function folderSegments(folder) {
  if (typeof folder !== 'string') return [];
  const parts = folder
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  while (parts.length && SYNC_ROOT_FOLDER_NAMES.has(parts[0].toLowerCase())) {
    parts.shift();
  }
  return parts;
}

function findManagedBookmarkFolder(nodes) {
  if (!Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (!node.url && node.title === SYNC_BOOKMARKS_FOLDER_TITLE) return node;
    if (Array.isArray(node.children)) {
      const found = findManagedBookmarkFolder(node.children);
      if (found) return found;
    }
  }
  return null;
}

function collectBookmarkUrls(node, out) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.url === 'string' && node.url) out.add(node.url);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectBookmarkUrls(child, out);
  }
}

function findTopLevelBookmarkParent(tree) {
  const root = Array.isArray(tree) ? tree[0] : null;
  if (!root || !Array.isArray(root.children)) return '1';
  const preferred = root.children.find((node) => node && (node.id === '1' || /bookmarks bar|favorites bar/i.test(node.title || '')));
  if (preferred && preferred.id) return preferred.id;
  return root.id || '1';
}

async function fetchImportedBookmarks() {
  const pageLimit = 100;
  const all = [];
  let offset = 0;
  let total = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const res = await callNative('get_bookmarks', { offset, limit: pageLimit });
    const page = Array.isArray(res.bookmarks) ? res.bookmarks : [];
    if (typeof res.total === 'number') total = res.total;
    all.push(...page);
    offset += page.length;
    if (page.length === 0) break;
    if (typeof res.has_more === 'boolean') {
      if (!res.has_more) break;
    } else if (total !== null ? offset >= total : page.length < pageLimit) {
      break;
    }
  }
  return all;
}

async function handleSyncBookmarks(sender) {
  if (!isExtensionPage(sender)) {
    return { ok: false, code: 'invalid_request', error: 'Bookmark sync is only available to Aegisium pages' };
  }
  if (!chrome.bookmarks || typeof chrome.bookmarks.create !== 'function') {
    return { ok: false, code: 'bookmarks_unavailable', error: 'Bookmarks permission is not available' };
  }
  let incoming;
  try {
    incoming = await fetchImportedBookmarks();
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message || 'Could not read imported bookmarks' };
  }
  if (incoming.length === 0) {
    return { ok: true, synced: 0, skipped: 0, failed: 0, total: 0, folderTitle: SYNC_BOOKMARKS_FOLDER_TITLE };
  }

  let tree;
  try {
    tree = await chrome.bookmarks.getTree();
  } catch (err) {
    return { ok: false, code: 'bookmarks_error', error: (err && err.message) || 'Could not read browser bookmarks' };
  }

  let folderNode = findManagedBookmarkFolder(tree);
  let folderId;
  try {
    if (folderNode && folderNode.id) {
      folderId = folderNode.id;
    } else {
      const parentId = findTopLevelBookmarkParent(tree);
      const created = await chrome.bookmarks.create({ parentId, title: SYNC_BOOKMARKS_FOLDER_TITLE });
      folderId = created.id;
      folderNode = created;
    }
  } catch (err) {
    return { ok: false, code: 'bookmarks_error', error: (err && err.message) || 'Could not create Migrated Bookmarks folder' };
  }

  const existingUrls = new Set();
  collectBookmarkUrls(folderNode, existingUrls);

  const folderCache = new Map();
  folderCache.set('', folderId);
  function collectExistingFolders(node, prefix) {
    if (!node || typeof node !== 'object' || node.url || !Array.isArray(node.children)) return;
    for (const child of node.children) {
      if (!child || child.url || !child.id) continue;
      const name = typeof child.title === 'string' ? child.title.trim() : '';
      if (!name) continue;
      const key = prefix ? `${prefix}/${name}` : name;
      if (!folderCache.has(key)) folderCache.set(key, child.id);
      collectExistingFolders(child, key);
    }
  }
  collectExistingFolders(folderNode, '');
  async function ensureFolder(segments) {
    let key = '';
    let parentId = folderId;
    for (const segment of segments) {
      key = key ? `${key}/${segment}` : segment;
      if (folderCache.has(key)) {
        parentId = folderCache.get(key);
        continue;
      }
      const created = await chrome.bookmarks.create({ parentId, title: segment });
      folderCache.set(key, created.id);
      parentId = created.id;
    }
    return parentId;
  }

  let synced = 0;
  let skipped = 0;
  let failed = 0;
  for (const item of incoming) {
    const url = item && typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || existingUrls.has(url)) {
      skipped += 1;
      continue;
    }
    let title = item && typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) {
      try {
        title = new URL(url).hostname || url;
      } catch (_) {
        title = url;
      }
    }
    try {
      const segments = folderSegments(item && item.folder);
      const parentId = await ensureFolder(segments);
      await chrome.bookmarks.create({ parentId, title: title.slice(0, 250), url });
      existingUrls.add(url);
      synced += 1;
    } catch (err) {
      log('bookmark sync item failed:', err && err.message ? err.message : err);
      failed += 1;
    }
  }

  return {
    ok: true,
    folderId,
    folderTitle: SYNC_BOOKMARKS_FOLDER_TITLE,
    total: incoming.length,
    synced,
    skipped,
    failed,
  };
}
async function handleSaveSettings(message, sender) {
  if (!isExtensionPage(sender)) return { ok: false, code: 'forbidden', error: 'Only Aegisium settings pages can change extension settings.' };
  const incoming = message && message.settings && typeof message.settings === 'object' ? message.settings : {};
  const patch = {};
  for (const key of ['clipboardGuardEnabled', 'typosquatShieldEnabled', 'doodlesEnabled']) {
    if (typeof incoming[key] === 'boolean') patch[key] = incoming[key];
  }
  if (['duckduckgo', 'google', 'brave', 'startpage', 'custom'].includes(incoming.searchEngine)) patch.searchEngine = incoming.searchEngine;
  if (typeof incoming.customSearchUrl === 'string') {
    const value = incoming.customSearchUrl.trim();
    if (value.length > 1024 || (value && (!value.includes('%s') || !/^https:\/\//i.test(value)))) {
      return { ok: false, code: 'invalid_request', error: 'Custom search URL must be HTTPS and contain %s.' };
    }
    patch.customSearchUrl = value;
  }
  try {
    await chrome.storage.local.set(patch);
    const settings = await getSettings();
    broadcastToTabs({ type: 'Aegisium:settingsChanged', settings });
    notifyExtensionPages({ type: 'settingsChanged', settings });
    return { ok: true, settings };
  } catch (err) {
    return { ok: false, code: 'storage_error', error: err && err.message ? err.message : 'Could not save settings.' };
  }
}

async function handleSetAutoLock(message, sender) {
  if (!isExtensionPage(sender)) return { ok: false, code: 'forbidden', error: 'Only Aegisium settings pages can change auto-lock.' };
  const minutes = Number(message && message.minutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 120) {
    return { ok: false, code: 'invalid_request', error: 'Auto-lock must be between 0 and 120 minutes.' };
  }
  try {
    const result = await callNative('set_auto_lock', { minutes });
    await chrome.storage.local.set({ autoLockMinutes: minutes });
    return { ok: true, minutes, ...result };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message || 'Could not set auto-lock.' };
  }
}

async function handlePing() {
  try {
    await callNative('ping');
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message };
  }
}

async function handleMigrateProfile(message) {
  try {
    const res = await callNative('migrate_profile', { browser: message.browser });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message };
  }
}

async function handleImportPasswordsCsv(message) {
  try {
    const res = await callNative('import_passwords_csv', { data: message.data });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, code: err.code || 'error', error: err.message };
  }
}

async function route(message, sender) {
  switch (message && message.type) {
    case 'ping':
      return handlePing();
    case 'migrateProfile':
      return handleMigrateProfile(message);
    case 'importPasswordsCsv':
      return handleImportPasswordsCsv(message);
    case 'getStatus':
      return handleStatus();
    case 'unlock':
      return handleUnlock(message);
    case 'lock':
      return handleLock();
    case 'saveCredential':
      return handleSaveCredential(message, sender);
    case 'checkDomain':
      return handleCheckDomain(message, sender);
    case 'requestAutofill':
      return handleRequestAutofill(message, sender);
    case 'requestTotp':
      return handleRequestTotp(message, sender);
    case 'exportBackup':
      return handleExportBackup();
    case 'searchHistory':
      return handleSearchHistory(message, sender);
    case 'syncBookmarks':
      return handleSyncBookmarks(sender);
    case 'getSiteCss':
      return handleGetSiteCss(message, sender);
    case 'saveSiteCss':
      return handleSaveSiteCss(message, sender);
    case 'applySiteCss':
      return handleApplySiteCss(message, sender);
    case 'getThemePack':
      return handleGetThemePack();
    case 'importThemePack':
      return handleImportThemePack(message, sender);
    case 'exportThemePack':
      return handleExportThemePack(message, sender);
    case 'getIdentityMode':
      return { ok: true, mode: await getIdentityMode() };
    case 'setIdentityMode':
      return handleSetIdentityMode(message);
    case 'toggleIdentityMode':
      return handleToggleIdentityMode();
    case 'getSettings':
      return { ok: true, ...(await getSettings()) };
    case 'saveSettings':
      return handleSaveSettings(message, sender);
    case 'setAutoLock':
      return handleSetAutoLock(message, sender);
    default:
      return { ok: false, code: 'unknown_message', error: 'Unknown message type' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only accept messages from our own extension pages and content scripts.
  if (!sender || sender.id !== chrome.runtime.id) {
    return false;
  }
  route(message, sender)
    .then((response) => sendResponse(response))
    .catch((err) => {
      log('unhandled error:', err && err.message ? err.message : err);
      sendResponse({ ok: false, code: 'internal_error', error: 'Internal extension error' });
    });
  return true; // keep the message channel open for the async response
});







// Top Omnibox Search & History Autofill (type "a" + Space in top address bar)
if (chrome.omnibox) {
  const ddgBase = "https://duckduckgo.com" + "/?q=";
  const ddgClean = "&k1=-1&kad=-1&kax=-1&kak=-1&kap=-1&kao=-1&kau=-1";

  chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
    const q = (text || "").trim();
    if (!q) return;
    const results = [];

    if (chrome.history) {
      await new Promise((resolve) => {
        chrome.history.search({ text: q, maxResults: 3 }, (items) => {
          (items || []).forEach((h) => {
            results.push({
              content: h.url,
              description: `${h.title || h.url} - <url>${h.url}</url>`
            });
          });
          resolve();
        });
      });
    }

    try {
      const acUrl = "https://duckduckgo.com" + "/ac/?q=" + encodeURIComponent(q) + "&type=list";
      const resp = await fetch(acUrl);
      const data = await resp.json();
      const list = Array.isArray(data[1]) ? data[1] : [];
      list.slice(0, 5).forEach((s) => {
        results.push({
          content: ddgBase + encodeURIComponent(s) + ddgClean,
          description: `Search Aegisium: <match>${s}</match>`
        });
      });
    } catch {}

    suggest(results);
  });

  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    const target = /^https?:\/\//i.test(text)
      ? text
      : ddgBase + encodeURIComponent(text) + ddgClean;
    if (disposition === "currentTab") chrome.tabs.update({ url: target });
    else chrome.tabs.create({ url: target });
  });
}

// Redirect initial startup tab to Aegisium's custom New Tab once extension mounts
chrome.runtime.onStartup.addListener(() => {
  chrome.tabs.query({ url: ["chrome://newtab/*", "chrome://new-tab-page/*"] }, (tabs) => {
    for (const tab of tabs) {
      chrome.tabs.update(tab.id, { url: chrome.runtime.getURL("newtab.html") });
    }
  });
});


// Clean Aegisium sidebar link via chrome.tabs.update (zero settings-router conflict)
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "AEGISIUM_OPEN_SETTINGS" && sender.tab?.id) {
    chrome.tabs.update(sender.tab.id, { url: chrome.runtime.getURL("options.html") });
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url || !tab.url.startsWith("chrome://settings")) return;

  chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      function mountAegisiumLink() {
        const ui = document.querySelector("settings-ui");
        const mRoot = ui?.shadowRoot?.querySelector("settings-menu")?.shadowRoot;
        if (!mRoot || mRoot.querySelector("#aeg-sidebar-item")) return;

        const privacyLink = mRoot.querySelector("a[href*='privacy']");
        const container = privacyLink?.parentElement;
        if (!container) return;

        const item = document.createElement("a");
        item.id = "aeg-sidebar-item";
        item.href = "#aegisium";
        item.className = privacyLink.className;
        item.style.cssText = "display:flex;align-items:center;gap:16px;cursor:pointer;text-decoration:none;";
        item.innerHTML = `
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;">
            <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3z"/>
            <path d="M9 12l2 2 4-4"/>
          </svg>
          <span>Aegisium</span>
        `;
        item.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          chrome.runtime.sendMessage({ type: "AEGISIUM_OPEN_SETTINGS" });
        };

        container.insertBefore(item, privacyLink.nextSibling);
      }

      mountAegisiumLink();
      setInterval(mountAegisiumLink, 500);
    }
  }).catch(() => {});
});

// Redirect typed aegisium://vault or aegisium://settings searches straight to Aegisium Safety & Passwords
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab.url) return;
  if (/aegisium(%3A|:)\/\/(vault|settings|passwords)/i.test(tab.url)) {
    chrome.tabs.update(tabId, { url: chrome.runtime.getURL("options.html") });
  }
});

// Dynamic User-Agent & Client Hints switcher (Chrome / Firefox / Edge)
const UA_MAP = {
  chrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  firefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0"
};

function applyUaProfile(profile) {
  const ua = UA_MAP[profile] || UA_MAP.chrome;
  const reqHeaders = [{ header: "User-Agent", operation: "set", value: ua }];
  if (profile === "firefox") {
    reqHeaders.push({ header: "Sec-CH-UA", operation: "remove" });
    reqHeaders.push({ header: "Sec-CH-UA-Mobile", operation: "remove" });
    reqHeaders.push({ header: "Sec-CH-UA-Platform", operation: "remove" });
  }
  if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateDynamicRules) {
    chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [9001],
      addRules: profile === "chrome" ? [] : [{
        id: 9001,
        priority: 1,
        action: { type: "modifyHeaders", requestHeaders: reqHeaders },
        condition: { urlFilter: "*", resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "script", "image", "other"] }
      }]
    }).catch(() => {});
  }
}

chrome.storage.local.get(["uaProfile"], (res) => applyUaProfile((res && res.uaProfile) || "chrome"));
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "AEGISIUM_SET_UA") applyUaProfile(msg.profile);
});

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}



// Smart Malware-Only Shield + Redirect dead *.9oo91e.qjz9zk theme links to Aegisium Theme Customizer
const MALWARE_DOMAINS = [
  "https://appspot.com",
  "malware.testing.google.test",
  "ianfette.org",
  "navsmart.info",
  "get-flash-player-update.com"
];

chrome.webNavigation?.onBeforeNavigate?.addListener((details) => {
  if (details.frameId !== 0 || !details.url) return;
  try {
    const u = new URL(details.url);
    // Redirect Ungoogled-Chromium's dead *.9oo91e.qjz9zk theme store links straight to Aegisium's built-in Theme Customizer
        if (u.hostname.endsWith(".9oo91e.qjz9zk")) {
      const sub = u.hostname.replace(".9oo91e.qjz9zk", "");
      const realHost = sub === "chromewebstore" ? "chromewebstore.google.com" : `${sub}.google.com`;
      chrome.tabs.update(details.tabId, { url: `https://${realHost}${u.pathname}${u.search}` });
      return;
    }

    // Block only verified malware/phishing domains and explain WHY
    const hit = MALWARE_DOMAINS.find((bad) => u.hostname === bad || u.hostname.endsWith("." + bad));
    if (hit) {
      const warnUrl = chrome.runtime.getURL("blocked.html") +
        `?site=${encodeURIComponent(u.hostname)}&reason=${encodeURIComponent("Listed on Aegisium's verified malware and phishing threat feed.")}`;
      chrome.tabs.update(details.tabId, { url: warnUrl });
    }
  } catch (_) {}
});





// Built-in Zero-Overhead Network Ad & Tracker Blocker (declarativeNetRequest)
(function initNetworkAdBlocker() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) return;
  const adDomains = [
    "doubleclick.net", "googlesyndication.com", "googleadservices.com",
    "google-analytics.com", "googletagmanager.com", "adnxs.com",
    "criteo.com", "taboola.com", "outbrain.com", "amazon-adsystem.com",
    "rubiconproject.com", "pubmatic.com", "openx.net", "casalemedia.com",
    "scorecardresearch.com", "zedo.com", "adroll.com", "moatads.com"
  ];
  const rules = adDomains.map((dom, idx) => ({
    id: 5000 + idx,
    priority: 2,
    action: { type: "block" },
    condition: {
      requestDomains: [dom],
      resourceTypes: ["script", "image", "sub_frame", "xmlhttprequest", "ping", "other"]
    }
  }));
  const removeIds = rules.map((r) => r.id);
  chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: removeIds, addRules: rules }).catch(() => {});
})();


// Spoof official Google Chrome brands on Chrome Web Store so "Add to Chrome" is always enabled + block https://google.com promo iframe
if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateDynamicRules) {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [5099],
    addRules: [{
      id: 5099,
      priority: 3,
      action: { type: "block" },
      condition: {
        requestDomains: ["ogs.google.com"],
        resourceTypes: ["sub_frame", "script", "xmlhttprequest"]
      }
    }]
  }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "loading" || !tab.url || !tab.url.includes("chromewebstore.google.com")) return;
  chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    injectImmediately: true,
    func: () => {
      const fakeBrands = [
        { brand: "Chromium", version: "159" },
        { brand: "Google Chrome", version: "159" },
        { brand: "Not?A_Brand", version: "99" }
      ];
      Object.defineProperty(navigator, "userAgentData", {
        get: () => ({
          brands: fakeBrands,
          mobile: false,
          platform: "Windows",
          getHighEntropyValues: async (hints) => ({
            brands: fakeBrands,
            fullVersionList: fakeBrands.map((b) => ({ brand: b.brand, version: "159.0.0.0" })),
            mobile: false,
            platform: "Windows",
            platformVersion: "15.0.0",
            architecture: "x86",
            bitness: "64",
            model: "",
            uaFullVersion: "159.0.0.0"
          }),
          toJSON() { return { brands: fakeBrands, mobile: false, platform: "Windows" }; }
        })
      });
    }
  }).catch(() => {});
});


// Inject Google Chrome brand BEFORE page scripts run (document_start) + set Sec-CH-UA header on Web Store
if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateDynamicRules) {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [5098],
    addRules: [{
      id: 5098,
      priority: 3,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Sec-CH-UA", operation: "set", value: '"Google Chrome";v="159", "Chromium";v="159", "Not?A_Brand";v="99"' }
        ]
      },
      condition: {
        requestDomains: ["chromewebstore.google.com"],
        resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "script"]
      }
    }]
  }).catch(() => {});
}

if (chrome.scripting && chrome.scripting.registerContentScripts) {
  chrome.scripting.unregisterContentScripts({ ids: ["aeg-cws-brand"] }).catch(() => {}).finally(() => {
    chrome.scripting.registerContentScripts([{
      id: "aeg-cws-brand",
      matches: ["*://chromewebstore.google.com/*"],
      runAt: "document_start",
      world: "MAIN",
      js: ["cws-spoof.js"]
    }]).catch(() => {});
  });
}



// Deep recursive Shadow DOM injector for chrome://settings/appearance ("Website color mode")
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url || !tab.url.startsWith("chrome://settings")) return;

  chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      function deepQuery(root, selector) {
        if (!root) return null;
        const direct = root.querySelector(selector);
        if (direct) return direct;
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) {
            const found = deepQuery(el.shadowRoot, selector);
            if (found) return found;
          }
        }
        return null;
      }

      function mountAppearanceRow() {
        if (!location.pathname.includes("appearance")) return;
        const appHost = deepQuery(document, "settings-appearance-page");
        const appRoot = appHost?.shadowRoot;
        if (!appRoot || appRoot.querySelector("#aeg-web-mode-row")) return;

        // Attach right after the Mode dropdown or at the end of the appearance card
        const card = appRoot.querySelector(".cr-row")?.parentElement || appRoot;
        const row = document.createElement("div");
        row.id = "aeg-web-mode-row";
        row.className = "cr-row";
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:12px 20px;border-top:1px solid var(--cr-separator-color, rgba(128,128,128,0.2));";
        row.innerHTML = `
          <div style="flex:1;padding-right:16px;">
            <div style="font-size:13px;font-weight:500;">Website color mode</div>
            <div style="font-size:12px;opacity:0.72;">Force dark or light theme across all websites while keeping images natural</div>
          </div>
          <select id="aeg-web-mode-select" class="md-select" style="min-width:175px;padding:6px 10px;border-radius:6px;">
            <option value="auto">Default (Site choice)</option>
            <option value="dark">Force Dark on Websites</option>
            <option value="light">Force Light on Websites</option>
          </select>
        `;

        card.appendChild(row);
        const sel = row.querySelector("#aeg-web-mode-select");
        chrome.storage.local.get(["aegWebColorMode"], (res) => {
          if (res && res.aegWebColorMode) sel.value = res.aegWebColorMode;
        });
        sel.addEventListener("change", () => {
          chrome.storage.local.set({ aegWebColorMode: sel.value });
        });
      }

      mountAppearanceRow();
      setInterval(mountAppearanceRow, 400);
    }
  }).catch(() => {});
});

// Download & unpack Chrome Web Store extension via native host (zero browser .crx download block)
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "AEGISIUM_DOWNLOAD_CRX" && /^[a-p]{32}$/.test(msg.itemId)) {
    if (chrome.runtime && chrome.runtime.sendNativeMessage) {
      chrome.runtime.sendNativeMessage("com.aegisium.vault", { cmd: "fetch_crx", itemId: msg.itemId }, () => {
        void chrome.runtime.lastError;
      });
    }
  }
});

