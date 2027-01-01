
// Global Aegisium Full-Browser Theme Engine (syncs New Tab, Sidebar, and Password Manager)
const AEGISIUM_THEMES = {
  obsidian: { name: "Obsidian Dark", bg: "#202124", card: "#292a2d", rail: "#171717", border: "#3c4043", text: "#e8eaed", muted: "#9aa0a6", accent: "#8ab4f8", accentText: "#202124" },
  midnight: { name: "Midnight Blue", bg: "#0f172a", card: "#1e293b", rail: "#090d16", border: "#334155", text: "#f1f5f9", muted: "#94a3b8", accent: "#38bdf8", accentText: "#0f172a" },
  emerald:  { name: "Emerald Slate", bg: "#111c18", card: "#1a2b25", rail: "#0b1310", border: "#2c443b", text: "#ecfdf5", muted: "#86efac", accent: "#34d399", accentText: "#064e3b" },
  crimson:  { name: "Crimson Velvet", bg: "#1c1215", card: "#2b1b20", rail: "#120b0d", border: "#472c34", text: "#fff1f2", muted: "#fda4af", accent: "#fb7185", accentText: "#1c1215" },
  light:    { name: "Clean Light",   bg: "#f8f9fa", card: "#ffffff", rail: "#f1f3f4", border: "#dadce0", text: "#202124", muted: "#5f6368", accent: "#1a73e8", accentText: "#ffffff" }
};

function isLightHex(hex) {
  const clean = (hex || "").replace("#", "");
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 155;
}

function applyAegisiumTheme(themeId, customAccent, customWallpaper) {
  const t = AEGISIUM_THEMES[themeId] || AEGISIUM_THEMES.obsidian;
  const accent = customAccent || t.accent;
  const light = isLightHex(t.bg);
  const textCol = light ? "#202124" : "#e8eaed";
  const mutedCol = light ? "#5f6368" : "#9aa0a6";
  const accentTextCol = isLightHex(accent) ? "#202124" : "#ffffff";

  const r = document.documentElement.style;
  r.setProperty("--bg", t.bg);
  r.setProperty("--card", t.card);
  r.setProperty("--rail", t.rail);
  r.setProperty("--border", t.border);
  r.setProperty("--text", textCol);
  r.setProperty("--muted", mutedCol);
  r.setProperty("--accent", accent);
  r.setProperty("--accent-text", accentTextCol);

  if (document.body) {
    document.body.style.backgroundColor = t.bg;
    document.body.style.color = textCol;
    if (customWallpaper) {
      document.body.style.backgroundImage = `linear-gradient(rgba(0,0,0,0.45), rgba(0,0,0,0.45)), url("${customWallpaper}")`;
      document.body.style.backgroundSize = "cover";
      document.body.style.backgroundPosition = "center";
      r.setProperty("--text", "#ffffff");
      r.setProperty("--muted", "#e8eaed");
    } else {
      document.body.style.backgroundImage = "none";
    }
  }
}

if (typeof chrome !== "undefined" && chrome.storage) {
  chrome.storage.local.get(["aegThemeId", "aegCustomAccent", "aegWallpaper"], (res) => {
    applyAegisiumTheme(res?.aegThemeId || "light", res?.aegCustomAccent || "", res?.aegWallpaper || "");
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.aegThemeId || changes.aegCustomAccent || changes.aegWallpaper)) {
      chrome.storage.local.get(["aegThemeId", "aegCustomAccent", "aegWallpaper"], (res) => {
        applyAegisiumTheme(res?.aegThemeId || "light", res?.aegCustomAccent || "", res?.aegWallpaper || "");
      });
    }
  });
}
// Replace "Customize Chromium" button with CSP-safe "Customize Aegisium" Theme Drawer
(function initAegisiumCustomizer() {
  const btn = document.getElementById("aeg-customize-trigger");
  if (!btn) return;
  btn.textContent = "Customize Aegisium";

  const drawer = document.createElement("div");
  drawer.id = "aeg-theme-drawer";
  drawer.className = "aeg-theme-drawer hidden";
  drawer.innerHTML = `
    <div class="aeg-td-title">Customize Aegisium</div>
    <div class="aeg-td-sub">Syncs across New Tab, Sidebar &amp; Vault</div>
    <div id="aeg-theme-swatches" class="aeg-td-grid"></div>
    <div class="aeg-td-row">
      <span>Custom Accent</span>
      <input type="color" id="aeg-accent-picker" class="aeg-td-color" value="#8ab4f8">
    </div>
        <div class="aeg-td-row">
      <span>Website Color Mode</span>
      <select id="aeg-drawer-webmode" class="aeg-td-input">
        <option value="auto">Site Default</option>
        <option value="dark">Force Dark</option>
        <option value="light">Force Light</option>
      </select>
    </div>
    <div class="aeg-td-sub">Wallpaper Image URL</div>
    <div class="aeg-td-wall-row">
      <input type="text" id="aeg-wall-url" class="aeg-td-input" placeholder="https://...">
      <button type="button" id="aeg-wall-save" class="aeg-td-btn">Set</button>
    </div>
  `;
  document.body.appendChild(drawer);

  const swatchBox = drawer.querySelector("#aeg-theme-swatches");
  Object.entries(AEGISIUM_THEMES).forEach(([id, t]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "aeg-td-swatch";
    b.textContent = t.name;
    b.onclick = () => chrome.storage.local.set({ aegThemeId: id, aegCustomAccent: "" });
    swatchBox.appendChild(b);
  });

  drawer.querySelector("#aeg-accent-picker").addEventListener("input", (e) => {
    chrome.storage.local.set({ aegCustomAccent: e.target.value });
  });

  drawer.querySelector("#aeg-wall-save").addEventListener("click", () => {
    chrome.storage.local.set({ aegWallpaper: drawer.querySelector("#aeg-wall-url").value.trim() });
  });

    const webModeSel = drawer.querySelector("#aeg-drawer-webmode");
  if (webModeSel) {
    chrome.storage.local.get(["aegWebColorMode"], (res) => { if (res && res.aegWebColorMode) webModeSel.value = res.aegWebColorMode; });
    webModeSel.addEventListener("change", () => { chrome.storage.local.set({ aegWebColorMode: webModeSel.value }); });
  }

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    drawer.classList.toggle("hidden");
  });

  if (new URLSearchParams(location.search).get("themes") === "1") {
    drawer.classList.remove("hidden");
  }
})();
'use strict';

// Aegisium new-tab dashboard. Purely local: shortcuts live in
// chrome.storage.local, theme comes from theme.js, and nothing is fetched.

const $ = (id) => document.getElementById(id);
const THEME = globalThis.AegisiumTheme;
const SHORTCUTS_KEY = 'AegisiumShortcuts';
const IDENTITY_KEY = 'AegisiumIdentityMode';

const DEFAULT_SHORTCUTS = [
  { title: 'GitHub', url: 'https://github.com/' },
  { title: 'MDN Web Docs', url: 'https://developer.mozilla.org/' },
  { title: 'Hacker News', url: 'https://news.ycombinator.com/' },
  { title: 'Wikipedia', url: 'https://www.wikipedia.org/' },
];

const el = {
  identityChip: $('identityChip'),
  vaultPill: $('vaultPill'),
  vaultDot: $('vaultDot'),
  vaultLabel: $('vaultLabel'),
  unlockPopover: $('unlockPopover'),
  unlockPass: $('unlockPass'),
  unlockBtn: $('unlockBtn'),
  closeUnlockBtn: $('closeUnlockBtn'),
  unlockMsg: $('unlockMsg'),
  searchInput: $('searchInput'),
  searchResults: $('searchResults'),
  shortcutGrid: $('shortcutGrid'),
  shortcutCount: $('shortcutCount'),
  shortcutsEmpty: $('shortcutsEmpty'),
  shortcutModal: $('shortcutModal'),
  modalTitle: $('modalTitle'),
  shortcutForm: $('shortcutForm'),
  shortcutTitle: $('shortcutTitle'),
  shortcutUrl: $('shortcutUrl'),
  shortcutFormMsg: $('shortcutFormMsg'),
  deleteShortcutBtn: $('deleteShortcutBtn'),
  cancelShortcutBtn: $('cancelShortcutBtn'),
  saveShortcutBtn: $('saveShortcutBtn'),
  syncBookmarksBtn: $('syncBookmarksBtn'),
  syncBookmarksMsg: $('syncBookmarksMsg'),
};

let shortcuts = [];
let editingId = null;
let modalReturnFocus = null;
let searchItems = [];
let searchSelected = -1;
let historyResults = [];
let historyQuery = '';
let searchSeq = 0;
let searchTimer = null;
let vaultState = { ok: true, locked: true, entries: 0 };
let unlocking = false;

async function sendRuntime(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, code: 'host_unavailable', error: err && err.message ? err.message : 'Extension messaging failed' };
  }
}

function makeId() {
  try {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (_) {
    // fall through
  }
  return `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function normalizeShortcutUrl(value) {
  let raw = String(value || '').trim();
  if (!raw) throw new Error('URL is required.');
  if (!/^https?:\/\//i.test(raw)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^localhost(?::\d+)?(?:\/|$)/i.test(raw)) {
      throw new Error('Only http:// and https:// links are supported.');
    }
    raw = `https://${raw}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error('Enter a valid http(s) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// links are supported.');
  }
  if (!parsed.hostname) throw new Error('Enter a valid http(s) URL.');
  return parsed.href;
}

function shortcutHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return url;
  }
}

function sanitizeShortcut(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 40) : '';
  if (!title) return null;
  let url;
  try {
    url = normalizeShortcutUrl(raw.url);
  } catch (_) {
    return null;
  }
  const id = typeof raw.id === 'string' && raw.id ? raw.id : makeId();
  return { id, title, url };
}

async function saveShortcuts() {
  await chrome.storage.local.set({ [SHORTCUTS_KEY]: shortcuts });
}

async function loadShortcuts() {
  try {
    const stored = await chrome.storage.local.get(SHORTCUTS_KEY);
    if (Array.isArray(stored && stored[SHORTCUTS_KEY])) {
      shortcuts = stored[SHORTCUTS_KEY].map(sanitizeShortcut).filter(Boolean);
      return;
    }
  } catch (_) {
    // fall through to defaults
  }
  shortcuts = DEFAULT_SHORTCUTS.map((item) => ({ ...item, id: makeId() }));
  try {
    await saveShortcuts();
  } catch (_) {
    // storage may be unavailable; keep in-memory defaults
  }
}

function setFocusedElement(node) {
  if (node && typeof node.focus === 'function' && node.isConnected) {
    try {
      node.focus();
    } catch (_) {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Vault status pill + inline unlock
// ---------------------------------------------------------------------------

function closeUnlockPopover() {
  el.unlockPopover.hidden = true;
  el.vaultPill.setAttribute('aria-expanded', 'false');
}

function renderVaultState() {
  if (!el.vaultDot) return;
  const unlocked = Boolean(vaultState.ok && !vaultState.locked);
  el.vaultDot.className = `dot ${unlocked ? 'unlocked' : 'locked'}`;
  if (!vaultState.ok) {
    el.vaultLabel.textContent = 'Vault unavailable';
    el.vaultPill.title = vaultState.error || 'Aegisium native host unavailable';
  } else if (unlocked) {
    const entries = typeof vaultState.entries === 'number' ? vaultState.entries : 0;
    el.vaultLabel.textContent = `Vault unlocked Â· ${entries}`;
    el.vaultPill.title = 'Click to lock the vault';
  } else {
    el.vaultLabel.textContent = 'Vault locked';
    el.vaultPill.title = 'Click to unlock the vault';
  }
  if (unlocked) closeUnlockPopover();
}

async function refreshVaultState() {
  const res = await sendRuntime({ type: 'getStatus' });
  if (res && res.ok) {
    vaultState = { ok: true, locked: res.locked === true, entries: Number(res.entries) || 0 };
  } else {
    vaultState = {
      ok: false,
      locked: true,
      entries: 0,
      error: (res && res.error) || 'Native host unavailable',
    };
  }
  renderVaultState();
}

async function handleVaultPillClick() {
  if (vaultState.ok && !vaultState.locked) {
    // Unlocked: one click locks immediately.
    el.vaultPill.disabled = true;
    await sendRuntime({ type: 'lock' });
    el.vaultPill.disabled = false;
    await refreshVaultState();
    closeUnlockPopover();
    return;
  }
  const opening = el.unlockPopover.hidden;
  el.unlockPopover.hidden = !opening;
  el.vaultPill.setAttribute('aria-expanded', String(opening));
  if (opening) {
    el.unlockMsg.textContent = '';
    el.unlockMsg.className = 'msg';
    setFocusedElement(el.unlockPass);
  }
}

async function handleUnlock() {
  if (unlocking) return;
  let passphrase = el.unlockPass.value;
  el.unlockPass.value = '';
  if (!passphrase) {
    el.unlockMsg.textContent = 'Enter the vault passphrase.';
    el.unlockMsg.className = 'msg error';
    return;
  }
  unlocking = true;
  el.unlockBtn.disabled = true;
  el.unlockMsg.textContent = 'Deriving key (Argon2id)â€¦';
  el.unlockMsg.className = 'msg';
  const res = await sendRuntime({ type: 'unlock', passphrase });
  passphrase = '';
  unlocking = false;
  el.unlockBtn.disabled = false;
  if (!res || !res.ok) {
    el.unlockMsg.textContent = (res && res.error) || 'Unlock failed.';
    el.unlockMsg.className = 'msg error';
    return;
  }
  closeUnlockPopover();
  await refreshVaultState();
  if (document.activeElement === document.body && el.vaultPill) el.vaultPill.focus();
}

// ---------------------------------------------------------------------------
// Identity chip
// ---------------------------------------------------------------------------

function renderIdentityChip(mode) {
  if (!el.identityChip) return;
  const normalized = mode === 'firefox' ? 'firefox' : 'chrome';
  el.identityChip.hidden = false;
  el.identityChip.textContent = normalized === 'firefox' ? 'Firefox identity' : 'Google Chrome identity';
  el.identityChip.title = 'Change this from the Aegisium command palette (Ctrl+Shift+K on web pages).';
}

async function initIdentityChip() {
  try {
    const stored = await chrome.storage.local.get(IDENTITY_KEY);
    renderIdentityChip(stored && stored[IDENTITY_KEY]);
  } catch (_) {
    renderIdentityChip('chrome');
  }
}

// ---------------------------------------------------------------------------
// Shortcut grid
// ---------------------------------------------------------------------------

function shortcutInitial(title) {
  const match = String(title || '').trim().match(/[a-z0-9]/i);
  return (match ? match[0] : '?').toUpperCase();
}

function renderShortcuts() {
  if (!el.shortcutGrid) return;
  el.shortcutGrid.textContent = '';
  const fragment = document.createDocumentFragment();

  for (const shortcut of shortcuts) {
    const tile = document.createElement('div');
    tile.className = 'shortcut-tile';
    tile.dataset.id = shortcut.id;

    const link = document.createElement('a');
    link.className = 'shortcut-link';
    link.href = shortcut.url;
    link.title = shortcut.url;
    link.setAttribute('aria-label', `${shortcut.title} â€” ${shortcutHost(shortcut.url)}`);

    const avatar = document.createElement('span');
    avatar.className = 'shortcut-avatar';
    avatar.textContent = shortcutInitial(shortcut.title);
    avatar.setAttribute('aria-hidden', 'true');

    const title = document.createElement('span');
    title.className = 'shortcut-title';
    title.textContent = shortcut.title;

    link.appendChild(avatar);
    link.appendChild(title);

    const edit = document.createElement('button');
    edit.className = 'shortcut-edit';
    edit.type = 'button';
    edit.textContent = 'â‹¯';
    edit.title = `Edit ${shortcut.title}`;
    edit.setAttribute('aria-label', `Edit ${shortcut.title}`);
    edit.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = shortcuts.find((item) => item.id === shortcut.id);
      if (current) openShortcutModal(current);
    });

    tile.appendChild(link);
    tile.appendChild(edit);
    fragment.appendChild(tile);
  }

  const addTile = document.createElement('button');
  addTile.type = 'button';
  addTile.className = 'shortcut-add';
  addTile.setAttribute('aria-label', 'Add pinned shortcut');
  const plus = document.createElement('span');
  plus.className = 'shortcut-avatar';
  plus.textContent = '+';
  plus.setAttribute('aria-hidden', 'true');
  const addLabel = document.createElement('span');
  addLabel.className = 'shortcut-title';
  addLabel.textContent = 'Add shortcut';
  addTile.appendChild(plus);
  addTile.appendChild(addLabel);
  addTile.addEventListener('click', () => openShortcutModal(null));
  fragment.appendChild(addTile);

  el.shortcutGrid.appendChild(fragment);
  el.shortcutCount.textContent = shortcuts.length
    ? `${shortcuts.length} pinned`
    : 'Nothing pinned yet';
  el.shortcutsEmpty.hidden = shortcuts.length > 0;
}

// ---------------------------------------------------------------------------
// Shortcut editor modal
// ---------------------------------------------------------------------------

function setFormMsg(text, kind) {
  el.shortcutFormMsg.textContent = text || '';
  el.shortcutFormMsg.className = `msg${kind ? ` ${kind}` : ''}`;
}

function openShortcutModal(shortcut) {
  editingId = shortcut ? shortcut.id : null;
  modalReturnFocus = document.activeElement;
  el.modalTitle.textContent = shortcut ? 'Edit shortcut' : 'Add shortcut';
  el.shortcutTitle.value = shortcut ? shortcut.title : '';
  el.shortcutUrl.value = shortcut ? shortcut.url : '';
  el.deleteShortcutBtn.hidden = !shortcut;
  setFormMsg('');
  el.shortcutModal.hidden = false;
  setFocusedElement(el.shortcutTitle);
  if (shortcut) {
    try {
      el.shortcutTitle.select();
    } catch (_) {
      // ignore
    }
  }
}

function closeShortcutModal() {
  el.shortcutModal.hidden = true;
  editingId = null;
  setFormMsg('');
  if (modalReturnFocus) setFocusedElement(modalReturnFocus);
  modalReturnFocus = null;
}

async function handleShortcutSubmit(event) {
  event.preventDefault();
  const title = el.shortcutTitle.value.trim().slice(0, 40);
  if (!title) {
    setFormMsg('Title is required.', 'error');
    setFocusedElement(el.shortcutTitle);
    return;
  }
  let url;
  try {
    url = normalizeShortcutUrl(el.shortcutUrl.value);
  } catch (err) {
    setFormMsg(err.message || 'Enter a valid http(s) URL.', 'error');
    setFocusedElement(el.shortcutUrl);
    return;
  }

  const previous = shortcuts.slice();
  if (editingId) {
    const index = shortcuts.findIndex((item) => item.id === editingId);
    if (index === -1) {
      setFormMsg('That shortcut no longer exists.', 'error');
      return;
    }
    shortcuts[index] = { ...shortcuts[index], title, url };
  } else {
    shortcuts.push({ id: makeId(), title, url });
  }

  el.saveShortcutBtn.disabled = true;
  try {
    await saveShortcuts();
  } catch (err) {
    shortcuts = previous;
    el.saveShortcutBtn.disabled = false;
    setFormMsg(err && err.message ? err.message : 'Could not save shortcut.', 'error');
    return;
  }
  el.saveShortcutBtn.disabled = false;
  renderShortcuts();
  renderSearch();
  closeShortcutModal();
}

async function handleShortcutDelete() {
  if (!editingId) return;
  const previous = shortcuts.slice();
  shortcuts = shortcuts.filter((item) => item.id !== editingId);
  el.deleteShortcutBtn.disabled = true;
  try {
    await saveShortcuts();
  } catch (err) {
    shortcuts = previous;
    el.deleteShortcutBtn.disabled = false;
    setFormMsg(err && err.message ? err.message : 'Could not delete shortcut.', 'error');
    return;
  }
  el.deleteShortcutBtn.disabled = false;
  renderShortcuts();
  renderSearch();
  closeShortcutModal();
}

// ---------------------------------------------------------------------------
// Local shortcut search (no external search/network calls)
// ---------------------------------------------------------------------------

function updateSearchSelection() {
  const nodes = Array.from(el.searchResults.querySelectorAll('.search-result'));
  nodes.forEach((node, index) => {
    const selected = index === searchSelected;
    node.classList.toggle('selected', selected);
    node.setAttribute('aria-selected', String(selected));
    if (selected && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  });
}

function navigateTo(url) {
  window.location.assign(url);
}

function localShortcutMatches(rawQuery) {
  const query = rawQuery.toLowerCase();
  const scored = [];
  for (const shortcut of shortcuts) {
    const title = shortcut.title.toLowerCase();
    const host = shortcutHost(shortcut.url).toLowerCase();
    const url = shortcut.url.toLowerCase();
    let score = -1;
    if (title.startsWith(query) || host.startsWith(query)) score = 3;
    else if (title.includes(query) || host.includes(query)) score = 2;
    else if (url.includes(query)) score = 1;
    if (score >= 0) scored.push({ shortcut, score });
  }
  scored.sort((a, b) => b.score - a.score || a.shortcut.title.localeCompare(b.shortcut.title));
  return scored.map((entry) => entry.shortcut);
}

function renderSearchView() {
  const rawQuery = el.searchInput.value.trim();
  const query = rawQuery.toLowerCase();
  if (!query) {
    searchItems = [];
    searchSelected = -1;
    el.searchResults.hidden = true;
    el.searchResults.textContent = '';
    return;
  }

  const previousUrl =
    searchSelected >= 0 && searchItems[searchSelected] ? searchItems[searchSelected].url : null;
  const items = [];
  const seenUrls = new Set();
  for (const shortcut of localShortcutMatches(rawQuery)) {
    seenUrls.add(shortcut.url);
    items.push({
      url: shortcut.url,
      title: shortcut.title,
      kind: 'shortcut',
      subtitle: shortcutHost(shortcut.url),
      mark: shortcutInitial(shortcut.title),
    });
  }
  if (historyQuery === query) {
    for (const result of historyResults) {
      if (!result || typeof result.url !== 'string' || !/^https?:\/\//i.test(result.url)) continue;
      if (seenUrls.has(result.url)) continue;
      seenUrls.add(result.url);
      const title = result.title || result.url;
      items.push({
        url: result.url,
        title,
        kind: result.kind === 'bookmark' ? 'bookmark' : 'history',
        subtitle: result.url,
        mark: shortcutInitial(title),
      });
    }
  }
  searchItems = items;
  if (!items.length) {
    searchSelected = -1;
  } else if (previousUrl) {
    const nextIndex = items.findIndex((item) => item.url === previousUrl);
    searchSelected = nextIndex >= 0 ? nextIndex : 0;
  } else {
    searchSelected = 0;
  }

  el.searchResults.textContent = '';
  if (searchItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'search-empty';
    empty.textContent = `No pinned shortcut matches "${rawQuery}". Use + to pin it.`;
    el.searchResults.appendChild(empty);
    el.searchResults.hidden = false;
    return;
  }

  searchItems.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `search-result${index === searchSelected ? ' selected' : ''}`;
    button.dataset.kind = item.kind;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(index === searchSelected));

    const mark = document.createElement('span');
    mark.className = 'result-mark';
    mark.textContent = item.mark;
    mark.setAttribute('aria-hidden', 'true');

    const main = document.createElement('span');
    main.className = 'result-main';
    main.textContent = item.title;

    const sub = document.createElement('span');
    sub.className = 'result-sub';
    sub.textContent = item.subtitle;
    sub.title = item.subtitle;

    button.appendChild(mark);
    button.appendChild(main);
    button.appendChild(sub);
    button.addEventListener('mouseenter', () => {
      searchSelected = index;
      updateSearchSelection();
    });
    button.addEventListener('click', () => navigateTo(item.url));
    el.searchResults.appendChild(button);
  });
  el.searchResults.hidden = false;
}

async function fetchHistoryMatches(rawQuery, query, seq) {
  let res = null;
  try {
    res = await sendRuntime({ type: 'searchHistory', query: rawQuery, limit: 8 });
  } catch (_) {
    res = null;
  }
  if (seq !== searchSeq) return;
  if (el.searchInput.value.trim().toLowerCase() !== query) return;
  historyQuery = query;
  historyResults = res && res.ok && Array.isArray(res.results) ? res.results : [];
  renderSearchView();
}

function renderSearch() {
  const rawQuery = el.searchInput.value.trim();
  const query = rawQuery.toLowerCase();
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  const seq = ++searchSeq;
  if (!query) {
    historyResults = [];
    historyQuery = '';
    renderSearchView();
    return;
  }
  if (historyQuery !== query) {
    historyResults = [];
    historyQuery = '';
  }
  // Render pinned-shortcut matches immediately, then merge local SQLite
  // history/bookmark autocomplete from the native host asynchronously.
  renderSearchView();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    fetchHistoryMatches(rawQuery, query, seq);
  }, 30);
}

function handleSearchKeydown(event) {
  if (event.key === 'Escape') {
    if (el.searchInput.value) {
      event.preventDefault();
      el.searchInput.value = '';
      renderSearch();
    }
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (searchItems.length === 0) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    searchSelected = (searchSelected + delta + searchItems.length) % searchItems.length;
    updateSearchSelection();
    return;
  }
  if (event.key === 'Enter') {
    if (searchSelected >= 0 && searchItems[searchSelected]) {
      event.preventDefault();
      navigateTo(searchItems[searchSelected].url);
    }
  }
}

// ---------------------------------------------------------------------------
// Migrated bookmark sync into the browser's own bookmark manager
// ---------------------------------------------------------------------------

function setSyncMsg(text, kind) {
  if (!el.syncBookmarksMsg) return;
  el.syncBookmarksMsg.textContent = text || '';
  el.syncBookmarksMsg.className = `msg${kind ? ` ${kind}` : ''}`;
}

async function onSyncBookmarks() {
  if (!el.syncBookmarksBtn) return;
  el.syncBookmarksBtn.disabled = true;
  setSyncMsg('Syncing imported bookmarks to "Migrated Bookmarks"...');
  const res = await sendRuntime({ type: 'syncBookmarks' });
  el.syncBookmarksBtn.disabled = false;
  if (!res || !res.ok) {
    setSyncMsg((res && res.error) || 'Bookmark sync failed.', 'error');
    return;
  }
  const synced = typeof res.synced === 'number' ? res.synced : 0;
  const skipped = typeof res.skipped === 'number' ? res.skipped : 0;
  const failed = typeof res.failed === 'number' ? res.failed : 0;
  if (synced === 0 && skipped === 0 && failed === 0) {
    setSyncMsg('No imported bookmarks found. Run "Aegisium migrate" first.', 'error');
    return;
  }
  let summary = `Synced ${synced} bookmark${synced === 1 ? '' : 's'} to "Migrated Bookmarks"`;
  if (skipped > 0) summary += ` (${skipped} already present)`;
  if (failed > 0) summary += `; ${failed} failed`;
  setSyncMsg(`${summary}.`, failed > 0 ? 'error' : 'ok');
}

if (el.syncBookmarksBtn) el.syncBookmarksBtn?.addEventListener('click', onSyncBookmarks);

function isEditableTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

// ---------------------------------------------------------------------------
// Wiring / init
// ---------------------------------------------------------------------------

function bindEvents() {
  el.vaultPill?.addEventListener('click', handleVaultPillClick);
  el.unlockBtn?.addEventListener('click', handleUnlock);
  el.closeUnlockBtn?.addEventListener('click', closeUnlockPopover);
  el.unlockPass?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleUnlock();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeUnlockPopover();
      setFocusedElement(el.vaultPill);
    }
  });

  el.searchInput?.addEventListener('input', renderSearch);
  el.searchInput?.addEventListener('keydown', handleSearchKeydown);
  el.searchInput?.addEventListener('focus', () => {
    if (el.searchInput.value.trim()) renderSearch();
  });

  el.shortcutForm?.addEventListener('submit', handleShortcutSubmit);
  el.cancelShortcutBtn?.addEventListener('click', closeShortcutModal);
  el.deleteShortcutBtn?.addEventListener('click', handleShortcutDelete);
  el.shortcutModal?.addEventListener('mousedown', (event) => {
    if (event.target === el.shortcutModal) closeShortcutModal();
  });

  document.addEventListener('click', (event) => {
    if (!el.unlockPopover || el.unlockPopover.hidden) return;
    const target = event.target;
    if (target instanceof Node && !el.unlockPopover.contains(target) && !el.vaultPill.contains(target)) {
      closeUnlockPopover();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (el.shortcutModal && !el.shortcutModal.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeShortcutModal();
      }
      return;
    }
    if (event.key === 'Escape' && !el.unlockPopover.hidden) {
      closeUnlockPopover();
      return;
    }
    if (event.key === '/' && !isEditableTarget(event.target)) {
      event.preventDefault();
      setFocusedElement(el.searchInput);
      try {
        el.searchInput.select();
      } catch (_) {
        // ignore
      }
    }
  });

  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.type === 'vaultStateChanged') refreshVaultState();
    });
  } catch (_) {
    // runtime messaging unavailable
  }

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes) return;
      if (changes[IDENTITY_KEY]) renderIdentityChip(changes[IDENTITY_KEY].newValue);
      if (changes[THEME.PACK_STORAGE_KEY]) {
        Promise.all([THEME.load(), THEME.loadPack()])
          .then(([theme, pack]) => THEME.updateFavicon(theme, pack && pack.customIconBase64, document))
          .catch(() => {});
      }
      if (changes[SHORTCUTS_KEY]) {
        const next = changes[SHORTCUTS_KEY].newValue;
        shortcuts = Array.isArray(next) ? next.map(sanitizeShortcut).filter(Boolean) : [];
        renderShortcuts();
        renderSearch();
      }
    });
  } catch (_) {
    // storage events unavailable
  }
}

async function init() {
  if (window.THEME && THEME.initPageTheme) { await THEME.initPageTheme(document); }
  await Promise.all([initIdentityChip(), loadShortcuts()]);
  bindEvents();
  renderShortcuts();
  await refreshVaultState();
  setFocusedElement(el.searchInput);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}






(function () {
  const input = document.querySelector("input[type='text'], input[type='search'], #search-input, .search-input");
  if (!input) return;
  const oldBox = document.getElementById("aegisium-ac-box");
  if (oldBox) oldBox.remove();
  const wrapper = input.parentElement;
  wrapper.style.position = "relative";

  const box = document.createElement("div");
  box.id = "aegisium-ac-box";
  box.style.cssText = "position:absolute;top:calc(100% + 8px);left:0;right:0;background:#2b2a33;border:1px solid #42414d;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,0.55);overflow:hidden;z-index:9999;display:none;padding:8px;font-family:'Segoe UI',Roboto,sans-serif;text-align:left;";
  wrapper.appendChild(box);

  const ddgBase = "https://duckduckgo.com" + "/?q=";
  const ddgClean = "&k1=-1&kad=-1&kax=-1&kak=-1&kap=-1&kao=-1&kau=-1";
  let items = [], activeIdx = 0, lastTyped = "";

  function buildTarget(raw) {
    const q = (raw || "").trim();
    if (!q) return "";
    const isUrl = /^(https?:\/\/|about:|chrome:|aegisium:)/i.test(q) || (/^[^\s]+\.(com|org|net|io|ro|gg|tv|co|dev|app|ai|edu|gov)(\/[^\s]*)?$/i.test(q) && !q.includes(" "));
    return isUrl ? (/^https?:\/\//i.test(q) ? q : "https://" + q) : ddgBase + encodeURIComponent(q) + ddgClean;
  }

  function highlightMatch(text, typed) {
    const span = document.createElement("span");
    if (typed && text.toLowerCase().startsWith(typed.toLowerCase())) {
      span.appendChild(document.createTextNode(text.slice(0, typed.length)));
      const b = document.createElement("strong");
      b.style.fontWeight = "700";
      b.textContent = text.slice(typed.length);
      span.appendChild(b);
    } else { span.textContent = text; }
    return span;
  }

  function render() {
    if (!items.length) { box.style.display = "none"; return; }
    box.innerHTML = "";
    let idxCounter = 0;

    function addRow(item, idx, big) {
      const row = document.createElement("div");
      row.style.cssText = `display:flex;align-items:center;gap:10px;padding:${big ? "9px 12px" : "7px 12px"};border-radius:8px;cursor:pointer;font-size:13.5px;background:${idx === activeIdx ? "#42414d" : "transparent"};color:#fbfbfe;`;
      const icon = document.createElement("span");
      icon.style.cssText = "width:18px;height:18px;display:flex;align-items:center;justify-content:center;flex-shrink:0;";
      if (item.host) {
        const img = document.createElement("img");
        img.src = "https://duckduckgo.com" + "/ip3/" + item.host + ".ico";
        img.width = 16; img.height = 16; img.style.borderRadius = "4px";
        icon.appendChild(img);
      } else {
        icon.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#cfcfd8" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
      }
      const line = document.createElement("div");
      line.style.cssText = "display:flex;align-items:center;gap:6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;flex:1;";
      line.appendChild(highlightMatch(item.label, lastTyped));
      if (item.sub) {
        const sub = document.createElement("span");
        sub.textContent = "• " + item.sub;
        sub.style.cssText = "color:#80ebff;font-size:12.5px;";
        line.appendChild(sub);
      }
      row.append(icon, line);
      row.onmouseenter = () => { activeIdx = idx; render(); };
      row.onmousedown = (e) => { e.preventDefault(); window.location.href = item.url; };
      box.appendChild(row);
    }

    addRow(items[0], idxCounter++, true);
    const chip = document.createElement("div");
    chip.style.cssText = "margin:6px 10px 4px;display:inline-flex;align-items:center;gap:6px;background:#383742;border:1px solid #4d4c59;color:#fbfbfe;border-radius:999px;padding:4px 11px;font-size:12px;cursor:pointer;";
    chip.textContent = "Search with DuckDuckGo";
    chip.onmousedown = (e) => { e.preventDefault(); window.location.href = ddgBase + encodeURIComponent(lastTyped) + ddgClean; };
    box.appendChild(chip);

    const sugg = items.filter(i => i.group === "suggestion");
    const hist = items.filter(i => i.group === "history");
    if (sugg.length) {
      const h = document.createElement("div"); h.textContent = "Aegisium suggestions"; h.style.cssText = "font-size:11px;font-weight:600;color:#9f9fad;padding:8px 10px 4px;"; box.appendChild(h);
      sugg.forEach(s => addRow(s, idxCounter++, false));
    }
    if (hist.length) {
      const h = document.createElement("div"); h.textContent = "History"; h.style.cssText = "font-size:11px;font-weight:600;color:#9f9fad;padding:8px 10px 4px;"; box.appendChild(h);
      hist.forEach(s => addRow(s, idxCounter++, false));
    }
    box.style.display = "block";
  }

  let timer;
  input.addEventListener("input", (e) => {
    clearTimeout(timer);
    const del = e.inputType && e.inputType.startsWith("delete");
    lastTyped = input.value.trim(); activeIdx = 0;
    if (!lastTyped) { items = []; render(); return; }
    timer = setTimeout(async () => {
      const hist = [], sugg = [];
      if (chrome?.history?.search) {
        await new Promise(r => chrome.history.search({ text: lastTyped, maxResults: 4 }, res => {
          (res || []).forEach(h => {
            let host = ""; try { host = new URL(h.url).hostname.replace(/^www\./, ""); } catch {}
            hist.push({ group: "history", label: h.title || host, sub: h.url.replace(/^https?:\/\//, ""), url: h.url, host, dom: host.toLowerCase().startsWith(lastTyped.toLowerCase()) ? host + "/" : "" });
          }); r();
        }));
      }
      try {
        const res = await (await fetch("https://duckduckgo.com" + "/ac/?q=" + encodeURIComponent(lastTyped) + "&type=list")).json();
        (res[1] || []).slice(0, 4).forEach(s => { if (s.toLowerCase() !== lastTyped.toLowerCase()) sugg.push({ group: "suggestion", label: s, url: ddgBase + encodeURIComponent(s) + ddgClean }); });
      } catch {}
      const top = hist.find(h => h.dom);
      if (!del && top && document.activeElement === input) {
        input.value = lastTyped + top.dom.slice(lastTyped.length);
        input.setSelectionRange(lastTyped.length, input.value.length);
      }
      const primary = top ? { group: "primary", label: top.label, sub: top.dom, url: top.url, host: top.host } : { group: "primary", label: lastTyped, url: buildTarget(lastTyped) };
      items = [primary, ...sugg, ...hist]; render();
    }, 95);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && items.length) { e.preventDefault(); activeIdx = (activeIdx + 1) % items.length; input.value = items[activeIdx].sub || items[activeIdx].label; render(); }
    else if (e.key === "ArrowUp" && items.length) { e.preventDefault(); activeIdx = (activeIdx - 1 + items.length) % items.length; input.value = items[activeIdx].sub || items[activeIdx].label; render(); }
    else if (e.key === "Escape") { box.style.display = "none"; }
    else if (e.key === "Enter") { e.preventDefault(); e.stopImmediatePropagation(); const t = items[activeIdx] ? items[activeIdx].url : buildTarget(input.value); if (t) window.location.href = t; }
  }, true);
  document.addEventListener("click", (e) => { if (!wrapper.contains(e.target)) box.style.display = "none"; });
})();

(function () {
  const input = document.querySelector("input[type='text'], input[type='search'], #search-input, .search-input");
  if (!input) return;
  const oldBox = document.getElementById("aegisium-ac-box");
  if (oldBox) oldBox.remove();

  const wrapper = input.parentElement;
  wrapper.style.position = "relative";
  wrapper.style.transition = "border-radius 120ms ease, background 120ms ease, box-shadow 120ms ease";

  const box = document.createElement("div");
  box.id = "aegisium-ac-box";
  box.style.cssText = [
    "position:absolute", "top:100%", "left:-1px", "right:-1px",
    "background:#303134", "border:1px solid #3c4043", "border-top:none",
    "border-radius:0 0 24px 24px", "box-shadow:0 12px 28px rgba(0,0,0,0.5)",
    "overflow:hidden", "z-index:9999", "display:none", "padding:4px 8px 10px",
    "font-family:'Segoe UI',Roboto,sans-serif", "text-align:left"
  ].join(";");
  wrapper.appendChild(box);

  function setOpenStyle(open) {
    if (open) {
      wrapper.style.background = "#303134";
      wrapper.style.borderRadius = "24px 24px 0 0";
      wrapper.style.borderColor = "#3c4043";
      wrapper.style.boxShadow = "0 4px 16px rgba(0,0,0,0.35)";
    } else {
      wrapper.style.background = "";
      wrapper.style.borderRadius = "";
      wrapper.style.borderColor = "";
      wrapper.style.boxShadow = "";
      box.style.display = "none";
    }
  }

  const ddgBase = "https://duckduckgo.com" + "/?q=";
  const ddgClean = "&k1=-1&kad=-1&kax=-1&kak=-1&kap=-1&kao=-1&kau=-1";
  let items = [], activeIdx = 0, lastTyped = "";

  function buildTarget(raw) {
    const q = (raw || "").trim();
    if (!q) return "";
    const isUrl = /^(https?:\/\/|about:|chrome:|aegisium:)/i.test(q) || (/^[^\s]+\.(com|org|net|io|ro|gg|tv|co|dev|app|ai|edu|gov)(\/[^\s]*)?$/i.test(q) && !q.includes(" "));
    return isUrl ? (/^https?:\/\//i.test(q) ? q : "https://" + q) : ddgBase + encodeURIComponent(q) + ddgClean;
  }

  function highlightMatch(text, typed) {
    const span = document.createElement("span");
    if (typed && text.toLowerCase().startsWith(typed.toLowerCase())) {
      span.appendChild(document.createTextNode(text.slice(0, typed.length)));
      const b = document.createElement("strong");
      b.style.fontWeight = "700";
      b.textContent = text.slice(typed.length);
      span.appendChild(b);
    } else { span.textContent = text; }
    return span;
  }

  function makeIcon(item) {
    const icon = document.createElement("span");
    icon.style.cssText = "width:20px;height:20px;display:flex;align-items:center;justify-content:center;flex-shrink:0;color:#9aa0a6;";
    const fallbackSvg = item.group === "history"
      ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
      : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
    if (item.host) {
      const img = document.createElement("img");
      img.src = "https://duckduckgo.com" + "/ip3/" + item.host + ".ico";
      img.width = 16; img.height = 16; img.style.borderRadius = "4px";
      img.onerror = () => { icon.innerHTML = fallbackSvg; };
      icon.appendChild(img);
    } else { icon.innerHTML = fallbackSvg; }
    return icon;
  }

  function render() {
    if (!items.length) { setOpenStyle(false); return; }
    box.innerHTML = "";
    const divLine = document.createElement("div");
    divLine.style.cssText = "height:1px;background:#3c4043;margin:0 10px 6px;";
    box.appendChild(divLine);

    let idxCounter = 0;
    function addRow(item, idx, big) {
      const row = document.createElement("div");
      row.style.cssText = `display:flex;align-items:center;gap:12px;padding:${big ? "9px 12px" : "7px 12px"};border-radius:10px;cursor:pointer;font-size:13.5px;background:${idx === activeIdx ? "#3c4043" : "transparent"};color:#e8eaed;`;
      const line = document.createElement("div");
      line.style.cssText = "display:flex;align-items:center;gap:6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;flex:1;";
      line.appendChild(highlightMatch(item.label, lastTyped));
      if (item.sub) {
        const sub = document.createElement("span");
        sub.textContent = "• " + item.sub;
        sub.style.cssText = "color:#8ab4f8;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;";
        line.appendChild(sub);
      }
      row.append(makeIcon(item), line);
      row.onmouseenter = () => { activeIdx = idx; render(); };
      row.onmousedown = (e) => { e.preventDefault(); window.location.href = item.url; };
      box.appendChild(row);
    }

    addRow(items[0], idxCounter++, true);

    const chip = document.createElement("div");
    chip.style.cssText = "margin:6px 12px 4px;display:inline-flex;align-items:center;gap:7px;background:#202124;border:1px solid #3c4043;color:#e8eaed;border-radius:999px;padding:4px 12px;font-size:12px;cursor:pointer;";
    chip.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#8ab4f8" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span>Search with DuckDuckGo</span>';
    chip.onmousedown = (e) => { e.preventDefault(); window.location.href = ddgBase + encodeURIComponent(lastTyped) + ddgClean; };
    box.appendChild(chip);

    const sugg = items.filter(i => i.group === "suggestion");
    const hist = items.filter(i => i.group === "history");
    if (sugg.length) {
      const h = document.createElement("div"); h.textContent = "Aegisium suggestions"; h.style.cssText = "font-size:11px;font-weight:600;color:#9aa0a6;padding:8px 12px 4px;"; box.appendChild(h);
      sugg.forEach(s => addRow(s, idxCounter++, false));
    }
    if (hist.length) {
      const h = document.createElement("div"); h.textContent = "History"; h.style.cssText = "font-size:11px;font-weight:600;color:#9aa0a6;padding:8px 12px 4px;"; box.appendChild(h);
      hist.forEach(s => addRow(s, idxCounter++, false));
    }
    setOpenStyle(true);
    box.style.display = "block";
  }

  let timer;
  input.addEventListener("input", (e) => {
    clearTimeout(timer);
    const del = e.inputType && e.inputType.startsWith("delete");
    lastTyped = input.value.trim(); activeIdx = 0;
    if (!lastTyped) { items = []; render(); return; }
    timer = setTimeout(async () => {
      const hist = [], sugg = [], seenUrls = new Set();
      if (chrome?.history?.search) {
        await new Promise(r => chrome.history.search({ text: lastTyped, maxResults: 8 }, res => {
          (res || []).forEach(h => {
            if (h.url.includes("duckduckgo.com" + "/?q=")) return;
            let host = ""; try { host = new URL(h.url).hostname.replace(/^www\./, ""); } catch {}
            const cleanUrl = h.url.replace(/\/$/, "");
            if (seenUrls.has(cleanUrl)) return;
            seenUrls.add(cleanUrl);
            hist.push({ group: "history", label: h.title || host, sub: h.url.replace(/^https?:\/\//, ""), url: h.url, host, dom: host.toLowerCase().startsWith(lastTyped.toLowerCase()) ? host + "/" : "" });
          }); r();
        }));
      }
      try {
        const res = await (await fetch("https://ac." + "https://duckduckgo.com" + encodeURIComponent(lastTyped) + "&type=list")).json();
        (res[1] || []).slice(0, 4).forEach(s => { if (s.toLowerCase() !== lastTyped.toLowerCase()) sugg.push({ group: "suggestion", label: s, url: ddgBase + encodeURIComponent(s) + ddgClean }); });
      } catch {}
      const top = hist.find(h => h.dom);
      if (!del && top && document.activeElement === input) {
        input.value = lastTyped + top.dom.slice(lastTyped.length);
        input.setSelectionRange(lastTyped.length, input.value.length);
      }
      const primary = top ? { group: "primary", label: top.label, sub: top.dom, url: top.url, host: top.host } : { group: "primary", label: lastTyped, url: buildTarget(lastTyped) };
      items = [primary, ...sugg.slice(0, 4), ...hist.slice(0, 4)]; render();
    }, 90);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && items.length) { e.preventDefault(); activeIdx = (activeIdx + 1) % items.length; input.value = items[activeIdx].sub || items[activeIdx].label; render(); }
    else if (e.key === "ArrowUp" && items.length) { e.preventDefault(); activeIdx = (activeIdx - 1 + items.length) % items.length; input.value = items[activeIdx].sub || items[activeIdx].label; render(); }
    else if (e.key === "Escape") { setOpenStyle(false); }
    else if (e.key === "Enter") { e.preventDefault(); e.stopImmediatePropagation(); const t = items[activeIdx] ? items[activeIdx].url : buildTarget(input.value); if (t) window.location.href = t; }
  }, true);
  document.addEventListener("click", (e) => { if (!wrapper.contains(e.target)) setOpenStyle(false); });
})();

// Wire top-right Vault, Bookmarks, and Add-ons pills via chrome.tabs API
(function () {
  document.querySelectorAll("a, button").forEach((el) => {
    const label = (el.textContent || "").trim().toLowerCase();
    if (label === "vault") {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.runtime.openOptionsPage ? chrome.runtime.openOptionsPage() : chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
      });
    } else if (label === "bookmarks") {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: "chrome://bookmarks" });
      });
    } else if (label === "add-ons" || label === "addons" || label === "extensions") {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: "chrome://extensions" });
      });
    }
  });
})();

// Cleanly hide top-left identity badge & Vault button without touching the Aegisium wordmark
document.querySelectorAll("header span, header div, .top-bar span, .top-bar div, button").forEach((el) => {
  const txt = (el.textContent || "").trim();
  if (el.children.length === 0 && (txt === "Chrome" || txt === "Vault")) {
    (el.closest("button, .pill, .chip") || el).style.display = "none";
  }
  if (/^Customize Chromium$/i.test(txt)) {
    el.textContent = "Customize Aegisium";
  }
});





// Sync with Chromium's Light / Dark toggle automatically unless user picked a custom theme
if (window.matchMedia) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const syncSystemScheme = () => {
    chrome.storage.local.get(["aegThemeId", "aegCustomAccent", "aegWallpaper"], (res) => {
      if (!res?.aegThemeId || res.aegThemeId === "obsidian" || res.aegThemeId === "light") {
        const autoId = mq.matches ? "obsidian" : "light";
        applyAegisiumTheme(autoId, res?.aegCustomAccent || "", res?.aegWallpaper || "");
      }
    });
  };
  mq.addEventListener("change", syncSystemScheme);
  syncSystemScheme();
}

