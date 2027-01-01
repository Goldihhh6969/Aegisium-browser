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

if (el.syncBookmarksBtn) el.syncBookmarksBtn.addEventListener('click', onSyncBookmarks);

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
  el.vaultPill.addEventListener('click', handleVaultPillClick);
  el.unlockBtn.addEventListener('click', handleUnlock);
  el.closeUnlockBtn.addEventListener('click', closeUnlockPopover);
  el.unlockPass.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleUnlock();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeUnlockPopover();
      setFocusedElement(el.vaultPill);
    }
  });

  el.searchInput.addEventListener('input', renderSearch);
  el.searchInput.addEventListener('keydown', handleSearchKeydown);
  el.searchInput.addEventListener('focus', () => {
    if (el.searchInput.value.trim()) renderSearch();
  });

  el.shortcutForm.addEventListener('submit', handleShortcutSubmit);
  el.cancelShortcutBtn.addEventListener('click', closeShortcutModal);
  el.deleteShortcutBtn.addEventListener('click', handleShortcutDelete);
  el.shortcutModal.addEventListener('mousedown', (event) => {
    if (event.target === el.shortcutModal) closeShortcutModal();
  });

  document.addEventListener('click', (event) => {
    if (el.unlockPopover.hidden) return;
    const target = event.target;
    if (target instanceof Node && !el.unlockPopover.contains(target) && !el.vaultPill.contains(target)) {
      closeUnlockPopover();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (!el.shortcutModal.hidden) {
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
  await THEME.initPageTheme(document);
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



