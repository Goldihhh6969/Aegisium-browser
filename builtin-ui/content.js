// Aegisium_SECURE_ORIGIN: Block credential/Passkey operations on non-HTTPS sites
const Aegisium_IS_SECURE =
  window.location.protocol === "https:" ||
  window.location.hostname === "localhost" ||
  window.location.hostname === "127.0.0.1";
'use strict';

// Aegisium isolated-world content script.
//
//  1. Typosquat guard: asks the background worker to run the vault's
//     Levenshtein domain check for this page and shows a warning banner.
//  2. Exact-domain autofill: fills login forms only with credentials the
//     vault returned for this exact hostname.
//  3. Clipboard guard (isolated-world half): intercepts `copy` events.
//     The `navigator.clipboard.writeText` override lives in injected.js
//     (MAIN world) and notifies us through a window CustomEvent.

(() => {
  const BANNER_HOST_ID = '__Aegisium_banner_host__';
  const THEME = globalThis.AegisiumTheme || null;
  let activeTheme = THEME ? THEME.resolveTheme(THEME.DEFAULT_THEME) : null;
  let clipboardGuardEnabled = true;
  let typosquatShieldEnabled = true;

  function applyActiveTheme(host) {
    if (host && activeTheme && THEME) THEME.applyToHost(host, activeTheme);
  }

  // ---------------------------------------------------------------------------
  // Banner UI (Shadow DOM so page CSS cannot hide or restyle it)
  // ---------------------------------------------------------------------------

  let bannerHost = null;
  let bannerApi = null;
  let currentBannerId = null;

  function createBanner() {
    if (bannerHost && bannerHost.isConnected) return;
    const existing = document.getElementById(BANNER_HOST_ID);
    if (existing) existing.remove();

    bannerHost = document.createElement('div');
    bannerHost.id = BANNER_HOST_ID;
    bannerHost.setAttribute('aria-live', 'assertive');
    const shadow = bannerHost.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .wrap {
        position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647;
        display: flex; align-items: center; gap: 14px;
        box-sizing: border-box; width: 100%;
        padding: 12px 18px;
        background: var(--danger-bg, #7f1d1d);
        color: var(--danger-text, #fee2e2);
        border-bottom: 3px solid var(--danger-border, #ef4444);
        box-shadow: var(--shadow-soft, 0 6px 24px rgba(0, 0, 0, 0.45));
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif);
        font-size: calc(14px * var(--font-scale, 1)); line-height: 1.45; text-align: left;
      }
      .wrap.warn {
        background: var(--warn-bg, #3b2c12);
        color: var(--warn-text, #fde68a);
        border-bottom-color: var(--warn-border, #8a641c);
      }
      .icon { font-size: calc(22px * var(--font-scale, 1)); line-height: 1; flex: 0 0 auto; }
      .text { flex: 1 1 auto; min-width: 0; }
      .title { font-size: calc(15px * var(--font-scale, 1)); font-weight: 800; letter-spacing: 0.01em; }
      .msg { font-size: calc(13px * var(--font-scale, 1)); font-weight: 500; opacity: 0.97; overflow-wrap: anywhere; }
      .close {
        flex: 0 0 auto; cursor: pointer;
        background: transparent; color: inherit;
        border: 1.5px solid currentColor; border-radius: 7px;
        padding: 6px 12px; font-size: calc(13px * var(--font-scale, 1)); font-weight: 700;
      }
      .close:hover { background: rgba(255, 255, 255, 0.14); }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.setAttribute('role', 'alert');

    const icon = document.createElement('div');
    icon.className = 'icon';
    icon.textContent = '\u26A0\uFE0F';

    const text = document.createElement('div');
    text.className = 'text';
    const titleEl = document.createElement('div');
    titleEl.className = 'title';
    const msgEl = document.createElement('div');
    msgEl.className = 'msg';
    text.appendChild(titleEl);
    text.appendChild(msgEl);

    const close = document.createElement('button');
    close.className = 'close';
    close.type = 'button';
    close.textContent = 'Dismiss';
    close.addEventListener('click', () => hideBanner());

    wrap.appendChild(icon);
    wrap.appendChild(text);
    wrap.appendChild(close);
    shadow.appendChild(style);
    shadow.appendChild(wrap);

    bannerApi = { wrap, titleEl, msgEl };
    applyActiveTheme(bannerHost);
    (document.documentElement || document.body || document).appendChild(bannerHost);
  }

  /**
   * @param {{id: string, title: string, message: string, tone?: 'danger'|'warn'}} opts
   */
  function showBanner(opts) {
    if (!document.documentElement && !document.body) {
      document.addEventListener('DOMContentLoaded', () => showBanner(opts), { once: true });
      return;
    }
    createBanner();
    if (!bannerApi) return;
    bannerApi.wrap.className = `wrap ${opts.tone === 'warn' ? 'warn' : ''}`.trim();
    bannerApi.titleEl.textContent = opts.title;
    bannerApi.msgEl.textContent = opts.message;
    currentBannerId = opts.id;
  }

  function hideBanner() {
    if (bannerHost) {
      bannerHost.remove();
      bannerHost = null;
      bannerApi = null;
    }
    currentBannerId = null;
  }

  // ---------------------------------------------------------------------------
  // Subtle corner toasts (save/update prompt and 2FA code offer)
  // ---------------------------------------------------------------------------

  const TOAST_HOST_ID = '__Aegisium_toast_host__';
  let toastHost = null;
  let toastStack = null;
  /** @type {Map<string, {card: HTMLElement, msgEl: HTMLElement, actionsEl: HTMLElement, timer: number|null, cleanup: Function|null}>} */
  const toastItems = new Map();

  function ensureToastHost() {
    if (toastHost && toastHost.isConnected) return;
    const existing = document.getElementById(TOAST_HOST_ID);
    if (existing) existing.remove();

    toastHost = document.createElement('div');
    toastHost.id = TOAST_HOST_ID;
    const shadow = toastHost.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .stack {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
        display: flex; flex-direction: column; gap: 8px;
        width: min(340px, calc(100vw - 32px));
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif);
        font-size: calc(12px * var(--font-scale, 1)); line-height: 1.4; text-align: left;
      }
      .toast {
        background: var(--bg-secondary, #171c25); color: var(--text-primary, #e8edf5);
        border: 1px solid var(--border, #273040); border-left: 3px solid var(--accent, #3b82f6);
        border-radius: 10px; padding: 10px 12px;
        box-shadow: var(--shadow-soft, 0 8px 28px rgba(0, 0, 0, 0.4));
        display: flex; flex-direction: column; gap: 6px;
      }
      .head { display: flex; align-items: center; gap: 8px; }
      .title {
        flex: 1 1 auto; font-size: calc(11px * var(--font-scale, 1)); font-weight: 800;
        letter-spacing: 0.05em; text-transform: uppercase; color: var(--accent, #3b82f6);
      }
      .x {
        cursor: pointer; background: transparent; border: 0; color: var(--text-muted, #8f9bb0);
        font-size: calc(16px * var(--font-scale, 1)); line-height: 1; padding: 0 2px;
      }
      .x:hover { color: var(--text-primary, #e8edf5); }
      .msg { font-size: calc(12px * var(--font-scale, 1)); overflow-wrap: anywhere; }
      .actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
      .actions button {
        cursor: pointer; border-radius: 7px; padding: 5px 10px;
        font: inherit; font-size: calc(11.5px * var(--font-scale, 1)); font-weight: 700;
        border: 1px solid var(--border-strong, #37465d);
        background: transparent; color: var(--text-primary, #e8edf5);
      }
      .actions button.primary {
        background: var(--accent, #3b82f6); border-color: var(--accent, #3b82f6);
        color: var(--accent-contrast, #ffffff);
      }
      .actions button:hover:not(:disabled) { filter: brightness(1.1); }
      .actions button.primary:hover:not(:disabled) { background: var(--accent-hover, #2563eb); }
      .actions button:disabled { opacity: 0.6; cursor: default; }
    `;

    toastStack = document.createElement('div');
    toastStack.className = 'stack';
    shadow.appendChild(style);
    shadow.appendChild(toastStack);
    applyActiveTheme(toastHost);
    (document.documentElement || document.body || document).appendChild(toastHost);
  }

  function removeToast(id) {
    const item = toastItems.get(id);
    if (!item) return;
    toastItems.delete(id);
    if (item.timer) clearTimeout(item.timer);
    try {
      if (typeof item.cleanup === 'function') item.cleanup();
    } catch (_) {
      // ignore cleanup errors
    }
    item.card.remove();
    if (toastItems.size === 0 && toastHost) {
      toastHost.remove();
      toastHost = null;
      toastStack = null;
    }
  }

  /**
   * Create (or replace) a corner toast.
   * opts: { id, title, message, actions?, timeoutMs?, cleanup? }
   */
  function createToast(opts) {
    removeToast(opts.id);
    if (!document.documentElement && !document.body) {
      document.addEventListener('DOMContentLoaded', () => { if (!toastItems.has(opts.id)) createToast(opts); }, { once: true });
      return { update() {}, setActions() {}, close() {} };
    }
    ensureToastHost();

    const card = document.createElement('div');
    card.className = 'toast';
    card.setAttribute('role', 'status');

    const head = document.createElement('div');
    head.className = 'head';
    const titleEl = document.createElement('div');
    titleEl.className = 'title';
    titleEl.textContent = opts.title || 'Aegisium';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'x';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.textContent = '\u00D7';
    head.appendChild(titleEl);
    head.appendChild(closeBtn);

    const msgEl = document.createElement('div');
    msgEl.className = 'msg';
    msgEl.textContent = opts.message || '';
    const actionsEl = document.createElement('div');
    actionsEl.className = 'actions';

    card.appendChild(head);
    card.appendChild(msgEl);
    card.appendChild(actionsEl);
    toastStack.appendChild(card);

    const item = { card, msgEl, actionsEl, timer: null, cleanup: opts.cleanup || null };
    toastItems.set(opts.id, item);
    closeBtn.addEventListener('click', () => removeToast(opts.id));

    const handle = {
      id: opts.id,
      update(message) {
        msgEl.textContent = message;
      },
      setActions(actions) {
        actionsEl.textContent = '';
        const list = Array.isArray(actions) ? actions : [];
        actionsEl.hidden = list.length === 0;
        for (const action of list) {
          const btn = document.createElement('button');
          btn.type = 'button';
          if (action.primary) btn.className = 'primary';
          btn.textContent = action.label;
          btn.addEventListener('click', () => {
            try {
              if (typeof action.onClick === 'function') action.onClick({ button: btn, toast: handle });
            } catch (_) {
              // ignore handler errors
            }
          });
          actionsEl.appendChild(btn);
        }
      },
      close() {
        removeToast(opts.id);
      },
    };
    handle.setActions(opts.actions || []);
    if (opts.timeoutMs > 0) {
      item.timer = setTimeout(() => removeToast(opts.id), opts.timeoutMs);
    }
    return handle;
  }

  // ---------------------------------------------------------------------------
  // Clipboard Guard: shared scanning logic (keep in sync with injected.js)
  // ---------------------------------------------------------------------------

  const SHELL_PATTERNS = [
    { name: 'powershell', re: /powershell/ },
    { name: 'pwsh', re: /\bpwsh\b/ },
    { name: 'mshta', re: /\bmshta\b/ },
    { name: 'cmd.exe', re: /cmd\.exe/ },
    { name: 'rundll32', re: /\brundll32\b/ },
    { name: 'regsvr32', re: /\bregsvr32\b/ },
    { name: 'certutil', re: /\bcertutil\b/ },
    { name: 'bitsadmin', re: /\bbitsadmin\b/ },
    { name: 'curl', re: /\bcurl\b/ },
    { name: 'wget', re: /\bwget\b/ },
    { name: 'Invoke-Expression', re: /\binvoke-expression\b/ },
    { name: 'iex', re: /\biex\b/ },
    { name: '-enc', re: /(?:^|[\s"'`])-enc(?:odedcommand)?\b/ },
    { name: '-w hidden', re: /(?:^|\s)-w(?:in(?:dows?)?)?\s+hidden\b/ },
    { name: 'UNC/WebDAV path', re: /\\\\/ },
  ];

  function normalizeForScan(input) {
    const text = typeof input === 'string' ? input : String(input == null ? '' : input);
    const collapsed = text
      .replace(/[\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]+/g, ' ')
      .trim()
      .toLowerCase();
    const compact = collapsed.replace(/ /g, '');
    return { collapsed, compact };
  }

  function detectSuspiciousClipboard(input) {
    const raw = typeof input === 'string' ? input : String(input == null ? '' : input);
    const { collapsed, compact } = normalizeForScan(raw);
    const rawLower = raw.toLowerCase();
    const hits = [];

    for (const { name, re } of SHELL_PATTERNS) {
      if (name === 'UNC/WebDAV path') {
        if (raw.includes('\\\\') || collapsed.includes('\\\\')) hits.push(name);
        continue;
      }
      if (name === '-w hidden') {
        if (re.test(collapsed)) hits.push(name);
        continue;
      }
      if (name === '-enc') {
        if (/(?:^|[\s"'`])-enc(?:odedcommand)?\b/.test(collapsed) || /(?:^|[\s"'`])-enc\b/.test(rawLower)) {
          hits.push(name);
        }
        continue;
      }
      if (name === 'iex' || name === 'pwsh' || name === 'mshta') {
        if (re.test(collapsed) || new RegExp(`(?:^|[^a-z])${name}(?:[^a-z]|$)`).test(compact)) {
          hits.push(name);
        }
        continue;
      }
      if (re.test(collapsed) || re.test(compact)) hits.push(name);
    }

    return { suspicious: hits.length > 0, hits };
  }

  function showClipboardBanner(hits, source) {
    const list = Array.isArray(hits) && hits.length ? hits.join(', ') : 'suspicious shell content';
    const via = source === 'writeText' ? 'A script tried to copy' : 'The copied text';
    showBanner({
      id: `clipboard:${Date.now()}`,
      tone: 'danger',
      title: 'Aegisium Clipboard Guard blocked a suspicious copy',
      message:
        `${via} text containing shell / FileFix indicators (${list}). ` +
        'Pasting this into a terminal, Run dialog, or file explorer could execute malware. ' +
        'The clipboard was not written.',
    });
  }

  function readSelectedText() {
    const parts = [];
    try {
      const sel = window.getSelection();
      if (sel) {
        const s = sel.toString();
        if (s) parts.push(s);
      }
    } catch (_) {
      // ignore
    }
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      try {
        const start = typeof active.selectionStart === 'number' ? active.selectionStart : 0;
        const end = typeof active.selectionEnd === 'number' ? active.selectionEnd : 0;
        if (end > start) parts.push(String(active.value || '').slice(start, end));
      } catch (_) {
        // some input types do not expose selection
      }
    }
    return parts.join('\n');
  }

  // Intercept native copy events (Ctrl+C, context-menu Copy, execCommand('copy')).
  // We inspect BOTH the selection and any text a page script has placed into
  // event.clipboardData via setData(). The capture listener runs before page
  // handlers; the bubble listener re-checks clipboardData after page handlers
  // had a chance to tamper with it.
  function inspectCopyEvent(event) {
    if (!clipboardGuardEnabled) return;
    const parts = [];
    try {
      const selected = readSelectedText();
      if (selected) parts.push(selected);
    } catch (_) {
      // ignore
    }
    try {
      if (event.clipboardData) {
        const fromClipboardData = event.clipboardData.getData('text/plain');
        if (fromClipboardData) parts.push(fromClipboardData);
      }
    } catch (_) {
      // clipboardData may be unavailable or already neutralized
    }

    const copied = parts.join('\n');
    if (!copied) return;

    let result;
    try {
      result = detectSuspiciousClipboard(copied);
    } catch (_) {
      return;
    }
    if (!result.suspicious) return;

    event.preventDefault();
    if (event.eventPhase === Event.CAPTURING_PHASE) {
      event.stopImmediatePropagation();
      event.stopPropagation();
    }
    try {
      if (event.clipboardData) event.clipboardData.setData('text/plain', '');
    } catch (_) {
      // best effort: preventDefault already blocks the copy
    }
    showClipboardBanner(result.hits, 'copy');
  }

  window.addEventListener('copy', inspectCopyEvent, true);
  window.addEventListener('copy', inspectCopyEvent, false);

  // Notifications from the MAIN-world navigator.clipboard.writeText override.
  window.addEventListener('Aegisium:clipboard-blocked', (event) => {
    let hits = [];
    let source = 'writeText';
    try {
      const parsed = JSON.parse(typeof event.detail === 'string' ? event.detail : '{}');
      if (Array.isArray(parsed.hits)) hits = parsed.hits.filter((h) => typeof h === 'string');
      if (typeof parsed.source === 'string') source = parsed.source;
    } catch (_) {
      // keep defaults
    }
    showClipboardBanner(hits, source);
  });

  // ---------------------------------------------------------------------------
  // Background messaging
  // ---------------------------------------------------------------------------

  async function sendMessage(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (_) {
      return null;
    }
  }

  function applyRuntimeSettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    clipboardGuardEnabled = settings.clipboardGuardEnabled !== false;
    typosquatShieldEnabled = settings.typosquatShieldEnabled !== false;
    try {
      window.dispatchEvent(new CustomEvent('Aegisium:settings-updated', {
        detail: JSON.stringify({ clipboardGuardEnabled }),
      }));
    } catch (_) {
      // Main-world clipboard setting update is best-effort.
    }
  }
  sendMessage({ type: 'getSettings' }).then((result) => applyRuntimeSettings(result));

  function normalizeHost(host) {
    return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  }

  // Per-site custom CSS: ask the background worker to inject this exact
  // domain's saved stylesheet via chrome.scripting.insertCSS at document_start.
  let siteCssRequested = false;
  function requestSiteCss() {
    if (siteCssRequested) return;
    siteCssRequested = true;
    sendMessage({ type: 'applySiteCss' }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Exact-domain autofill
  // ---------------------------------------------------------------------------

  let autofilled = false;
  let autofillInFlight = false;
  let domainFlagged = false;
  let vaultLocked = false;
  /** @type {Array<{el: HTMLInputElement, original: string, filled: string}>} */
  let filledFields = [];

  function isHttpPage() {
    return location.protocol === 'http:' || location.protocol === 'https:';
  }

  function showTyposquatBanner(check) {
    const closest = check.closest || 'a saved domain';
    const distance = typeof check.distance === 'number' ? check.distance : '?';
    showBanner({
      id: `typosquat:${check.domain || location.hostname}`,
      tone: 'warn',
      title: 'Look-alike domain warning',
      message:
        `This site (${check.domain || location.hostname}) is only ${distance} character edit(s) away from your saved domain ` +
        `"${closest}". Aegisium has NOT autofilled any credentials. Verify the address bar before entering secrets.`,
    });
  }

  function isVisible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      if (el.getClientRects().length === 0) return false;
    } catch (_) {
      return false;
    }
    return true;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function rememberField(el, value) {
    if (filledFields.some((f) => f.el === el)) return;
    filledFields.push({ el, original: el.value, filled: value });
  }

  function fillField(el, value) {
    if (!el || !value) return false;
    rememberField(el, value);
    setNativeValue(el, value);
    return true;
  }

  function isUsernameCandidate(el) {
    if (!isVisible(el)) return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (!['text', 'email', 'tel', 'number'].includes(type)) return false;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac === 'one-time-code' || ac === 'new-password') return false;
    return true;
  }

  function scoreUsernameCandidate(el) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const nameId = `${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
    let score = 0;
    if (ac === 'username') score += 100;
    if (ac === 'email' && type === 'email') score += 90;
    if (type === 'email') score += 50;
    if (/user|login|email|e-mail|account|identifier|uname/.test(nameId)) score += 40;
    if (/search|query|captcha|otp|code/.test(nameId)) score -= 80;
    return score;
  }

  function findUsernameField(passwordEl) {
    const scope = passwordEl.form || document;
    const scopeIsDocument = scope === document;

    // Preferred: explicitly labelled username inputs inside the same form.
    const candidates = Array.from(scope.querySelectorAll('input')).filter(isUsernameCandidate);
    let best = null;
    let bestScore = -Infinity;
    for (const candidate of candidates) {
      if (candidate === passwordEl) continue;
      // Only consider username fields that appear before the password field.
      if (candidate.compareDocumentPosition(passwordEl) & Node.DOCUMENT_POSITION_PRECEDING) continue;
      const score = scoreUsernameCandidate(candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    if (best && bestScore > 0) return best;

    if (scopeIsDocument) {
      // Without a <form>, only walk a short distance back for a login field.
      const all = Array.from(document.querySelectorAll('input'));
      const idx = all.indexOf(passwordEl);
      for (let i = idx - 1; i >= 0 && i >= idx - 6; i -= 1) {
        if (isUsernameCandidate(all[i])) return all[i];
      }
      return null;
    }

    // Fallback inside a form: nearest preceding visible text-like input.
    const all = Array.from(scope.querySelectorAll('input'));
    const idx = all.indexOf(passwordEl);
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (isUsernameCandidate(all[i])) return all[i];
    }
    return best;
  }

  function fillLoginForm(credentials, preferredCredential) {
    const cred = preferredCredential || (Array.isArray(credentials) ? credentials[0] : credentials);
    if (!cred || typeof cred.username !== 'string' || typeof cred.password !== 'string') return false;

    const passwordFields = Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
      if (!isVisible(el)) return false;
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      return ac !== 'new-password';
    });
    if (passwordFields.length === 0) return false;

    // Prefer the first form that also exposes a username field.
    let passwordEl = passwordFields[0];
    let usernameEl = null;
    for (const candidate of passwordFields) {
      const user = findUsernameField(candidate);
      if (user) {
        passwordEl = candidate;
        usernameEl = user;
        break;
      }
    }

    let didFill = false;
    if (usernameEl) didFill = fillField(usernameEl, cred.username) || didFill;
    didFill = fillField(passwordEl, cred.password) || didFill;
    return didFill;
  }

  function clearAutofilled() {
    for (const field of filledFields) {
      try {
        if (!field.el.isConnected) continue;
        // Only restore if the page still holds the value we injected.
        if (field.el.value === field.filled) {
          setNativeValue(field.el, field.original || '');
        }
      } catch (_) {
        // ignore detached frames/inputs
      }
    }
    filledFields = [];
    autofilled = false;
  }

  async function attemptAutofill() {
    if (autofilled || autofillInFlight) return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    autofillInFlight = true;
    try {
      const check = typosquatShieldEnabled ? await sendMessage({ type: 'checkDomain' }) : { ok: true, flagged: false, locked: false, disabled: true };
      if (check && check.flagged) {
        domainFlagged = true;
        showTyposquatBanner(check);
        return;
      }
      if (check && check.locked) {
        // Vault still locked: nothing to autofill or compare against yet.
        vaultLocked = true;
        return;
      }
      vaultLocked = false;
      domainFlagged = false;

      const res = await sendMessage({ type: 'requestAutofill' });
      if (!res) return;
      if (!res.ok) {
        if (res.code === 'host_unavailable') vaultLocked = true;
        return;
      }
      if (res.locked) {
        vaultLocked = true;
        return;
      }
      if (res.disabled) return;
      if (!Array.isArray(res.credentials) || res.credentials.length === 0) return;

      // Exact-origin guard on the content side as well: the page hostname
      // must equal the hostname the backend resolved credentials for.
      const pageHost = normalizeHost(location.hostname);
      if (!pageHost || normalizeHost(res.domain) !== pageHost) return;
      if (domainFlagged) return;

      if (fillLoginForm(res.credentials)) {
        autofilled = true;
      }
    } catch (_) {
      // Extension reloaded / context invalidated: fail closed (no autofill).
    } finally {
      autofillInFlight = false;
    }
  }

  // ---------------------------------------------------------------------------
  // TOTP / 2FA offer
  // ---------------------------------------------------------------------------

  /** @type {null | {field: HTMLInputElement, username: string, domain: string, code: string, deadline: number, tick: number|null, refreshing: boolean, toast: any}} */
  let totpOffer = null;
  let totpFetchInFlight = false;
  let totpNoSecretForPage = false;
  let totpDismissedField = null;
  let totpCheckTimer = null;

  function isOtpInput(el) {
    if (!el || el.tagName !== 'INPUT' || !isVisible(el)) return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password' || type === 'hidden' || type === 'checkbox' || type === 'radio') return false;
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (autocomplete.split(/\s+/).includes('one-time-code')) return true;

    const hint = [
      el.getAttribute('name'),
      el.id,
      el.getAttribute('placeholder'),
      el.getAttribute('aria-label'),
      el.getAttribute('data-testid'),
      el.getAttribute('title'),
      autocomplete,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    const isTokenLike = /\b(otp|one[-\s]?time|2fa|mfa|totp|verification|verify|auth(?:entication)?[-\s]?code|security[-\s]?code|sms[-\s]?code|passcode)\b/.test(hint);
    if (isTokenLike) return ['text', 'tel', 'number', 'email', ''].includes(type) || type === 'search';

    // Numeric single-field 2FA inputs (maxlength 4-8 + code/pin/token naming),
    // including multi-box code inputs that use maxlength="1".
    const inputmode = (el.getAttribute('inputmode') || '').toLowerCase();
    const maxLen = el.maxLength;
    const numericish = inputmode === 'numeric' || (maxLen >= 4 && maxLen <= 8 && ['tel', 'number', 'text'].includes(type));
    if (numericish && /\b(code|pin|token|passcode)\b/.test(hint)) return true;
    if (maxLen === 1 && /\b(code|otp|digit|pin|token|2fa)\b/.test(hint)) return true;
    return false;
  }

  function findOtpField() {
    const candidates = Array.from(document.querySelectorAll('input')).filter(isOtpInput);
    if (candidates.length === 0) return null;
    return candidates.find((el) => el.value.trim() === '') || candidates[0];
  }

  function findTotpUsername(otpField) {
    try {
      const scope = otpField.form || document;
      const inputs = Array.from(scope.querySelectorAll('input'));
      const index = inputs.indexOf(otpField);
      for (let i = index - 1; i >= 0 && i >= index - 12; i -= 1) {
        const el = inputs[i];
        if (!isVisible(el)) continue;
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (!['text', 'email', 'tel'].includes(type)) continue;
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac.includes('one-time-code')) continue;
        const value = el.value.trim();
        if (value) return value;
      }
    } catch (_) {
      // ignore
    }
    return '';
  }

  function totpMessage(offer) {
    const remaining = Math.max(0, Math.ceil((offer.deadline - Date.now()) / 1000));
    return `Current code: ${offer.code}  (${remaining}s remaining)`;
  }

  function hideTotpOffer() {
    const offer = totpOffer;
    if (!offer) return;
    totpOffer = null;
    if (offer.tick) clearInterval(offer.tick);
    offer.tick = null;
    removeToast('Aegisium:totp');
  }

  function fillOtpCode(field, code) {
    if (!field || !code) return false;
    // Multi-box code inputs (one digit per maxlength="1" input).
    if (field.maxLength === 1) {
      try {
        const scope = field.form || field.parentElement || document;
        const boxes = Array.from(scope.querySelectorAll('input')).filter((el) => {
          if (el.maxLength !== 1 || !isVisible(el)) return false;
          const type = (el.getAttribute('type') || 'text').toLowerCase();
          return !['password', 'checkbox', 'radio', 'hidden'].includes(type);
        });
        if (boxes.length >= code.length && boxes.includes(field)) {
          let ok = false;
          for (let i = 0; i < code.length; i += 1) {
            ok = fillField(boxes[i], code[i]) || ok;
          }
          if (ok) return true;
        }
      } catch (_) {
        // fall through to single-field fill
      }
    }
    return fillField(field, code);
  }

  function fillOtpFromOffer() {
    const offer = totpOffer;
    if (!offer) return;
    const field = offer.field.isConnected && isVisible(offer.field) ? offer.field : findOtpField();
    if (field) fillOtpCode(field, offer.code);
    hideTotpOffer();
  }

  function showTotpOffer(field, res) {
    hideTotpOffer();
    const offer = {
      field,
      username: typeof res.username === 'string' ? res.username : '',
      domain: res.domain || normalizeHost(location.hostname),
      code: res.code,
      deadline: Date.now() + Math.max(1, Number(res.seconds_remaining) || 0) * 1000,
      tick: null,
      refreshing: false,
      toast: null,
    };
    totpOffer = offer;

    offer.toast = createToast({
      id: 'Aegisium:totp',
      title: 'Aegisium Â· 2FA code',
      message: totpMessage(offer),
      actions: [
        { label: 'Fill code', primary: true, onClick: () => fillOtpFromOffer() },
        {
          label: 'Dismiss',
          onClick: () => {
            totpDismissedField = offer.field;
            hideTotpOffer();
          },
        },
      ],
      cleanup: () => {
        if (totpOffer === offer) {
          if (offer.tick) clearInterval(offer.tick);
          offer.tick = null;
          totpOffer = null;
        }
      },
    });

    offer.tick = setInterval(() => {
      if (totpOffer !== offer) return;
      if (!offer.field.isConnected) {
        // SPA replaced the form: look for a new 2FA field on the same page.
        hideTotpOffer();
        scheduleTotpCheck(300);
        return;
      }
      if (!isVisible(offer.field) || offer.field.value.trim() !== '') {
        hideTotpOffer();
        return;
      }
      if (Date.now() >= offer.deadline) {
        if (!offer.refreshing) {
          offer.refreshing = true;
          refreshTotpOffer(offer).finally(() => {
            offer.refreshing = false;
          });
        }
      } else if (offer.toast) {
        offer.toast.update(totpMessage(offer));
      }
    }, 500);
  }

  async function refreshTotpOffer(offer) {
    if (totpOffer !== offer) return;
    const payload = { type: 'requestTotp' };
    if (offer.username) payload.username = offer.username;
    const res = await sendMessage(payload);
    if (totpOffer !== offer) return;
    if (!res || !res.ok) {
      if (res && (res.locked || res.code === 'host_unavailable')) vaultLocked = true;
      if (res && ['no_totp', 'not_found', 'invalid_totp'].includes(res.code)) totpNoSecretForPage = true;
      hideTotpOffer();
      return;
    }
    offer.code = res.code;
    offer.domain = res.domain || offer.domain;
    offer.deadline = Date.now() + Math.max(1, Number(res.seconds_remaining) || 0) * 1000;
    if (offer.toast) offer.toast.update(totpMessage(offer));
  }

  async function maybeOfferTotp() {
    if (vaultLocked || totpNoSecretForPage || !isHttpPage()) return;
    if (totpFetchInFlight || totpOffer) return;
    const field = findOtpField();
    if (!field) return;
    if (totpDismissedField === field) return;
    if (field.value.trim() !== '') return;

    totpFetchInFlight = true;
    try {
      const username = findTotpUsername(field);
      const payload = { type: 'requestTotp' };
      if (username) payload.username = username;
      const res = await sendMessage(payload);
      if (!res) return;
      if (!res.ok) {
        if (res.locked || res.code === 'host_unavailable') vaultLocked = true;
        if (['no_totp', 'not_found', 'invalid_totp'].includes(res.code)) totpNoSecretForPage = true;
        return;
      }
      vaultLocked = false;
      if (totpNoSecretForPage || totpOffer) return;
      if (!field.isConnected || field.value.trim() !== '') return;
      const currentField = findOtpField();
      if (!currentField || currentField.value.trim() !== '') return;
      showTotpOffer(currentField, res);
    } finally {
      totpFetchInFlight = false;
    }
  }

  function scheduleTotpCheck(delayMs = 400) {
    if (totpCheckTimer) return;
    totpCheckTimer = setTimeout(() => {
      totpCheckTimer = null;
      maybeOfferTotp();
    }, delayMs);
  }

  let otpObserver = null;
  function startOtpObserver() {
    if (otpObserver || typeof MutationObserver !== 'function' || !document.documentElement) return;
    otpObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.tagName === 'INPUT' || (node.querySelector && node.querySelector('input'))) {
              scheduleTotpCheck();
              return;
            }
          }
        } else if (mutation.type === 'attributes') {
          scheduleTotpCheck();
          return;
        }
      }
    });
    otpObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['autocomplete', 'type', 'inputmode', 'maxlength', 'hidden'],
    });
  }

  // ---------------------------------------------------------------------------
  // Auto-save / update prompt on form submit
  // ---------------------------------------------------------------------------

  let activeSaveToastId = null;
  let submitCheckInFlight = false;

  function pickSubmitPassword(form) {
    const fields = Array.from(form.querySelectorAll('input[type="password"]')).filter(
      (el) => isVisible(el) && el.value,
    );
    if (fields.length === 0) return null;
    return fields.find((el) => !el.readOnly) || fields[0];
  }

  function onFormSubmit(event) {
    try {
      const form = event.target;
      if (!form || form.tagName !== 'FORM') return;
      const passwordEl = pickSubmitPassword(form);
      if (!passwordEl) return;
      const password = passwordEl.value;
      const usernameEl = findUsernameField(passwordEl);
      const username = usernameEl && usernameEl.value ? usernameEl.value.trim() : '';
      if (!username || !password) return;
      // Fire-and-forget: never block or delay the page's own submission.
      checkAndPromptSave(username, password);
    } catch (_) {
      // ignore malformed forms
    }
  }

  async function checkAndPromptSave(username, password) {
    if (!isHttpPage()) return;
    // Never invite the user to save credentials into the vault while on a
    // look-alike (typosquat) domain; the warning banner is already showing.
    if (domainFlagged) return;
    const domain = normalizeHost(location.hostname);
    if (!domain) return;
    const toastId = `Aegisium:save:${domain}:${username}`;
    if (activeSaveToastId === toastId || submitCheckInFlight) return;

    submitCheckInFlight = true;
    try {
      // `force` bypasses the autofill setting: saving should still be offered
      // even when automatic autofill is disabled.
      const res = await sendMessage({ type: 'requestAutofill', force: true });
      if (!res) return;
      if (res.locked) {
        vaultLocked = true;
        return;
      }
      if (!res.ok) {
        if (res.code === 'host_unavailable') vaultLocked = true;
        return;
      }
      if (normalizeHost(res.domain) !== domain) return;

      const credentials = Array.isArray(res.credentials) ? res.credentials : [];
      const sameUser = credentials.filter((c) => c && c.username === username);
      if (sameUser.some((c) => c.password === password)) return; // already saved exactly
      if (activeSaveToastId === toastId) return;

      const isUpdate = sameUser.length > 0;
      activeSaveToastId = toastId;
      createToast({
        id: toastId,
        title: isUpdate ? 'Aegisium Â· Update saved password' : 'Aegisium Â· Save login',
        message: isUpdate
          ? `Update the saved password for ${username} on ${domain}?`
          : `Save the login for ${username} on ${domain} in Aegisium?`,
        timeoutMs: 30000,
        cleanup: () => {
          if (activeSaveToastId === toastId) activeSaveToastId = null;
        },
        actions: [
          {
            label: isUpdate ? 'Update' : 'Save',
            primary: true,
            onClick: ({ button, toast }) =>
              submitPromptedSave({ toastId, toast, button, domain, username, password, isUpdate }),
          },
          {
            label: 'Not now',
            onClick: () => removeToast(toastId),
          },
        ],
      });
    } finally {
      submitCheckInFlight = false;
    }
  }

  async function submitPromptedSave(ctx) {
    ctx.button.disabled = true;
    ctx.toast.update('Encrypting and savingâ€¦');
    // The background derives the domain from this tab's own URL and never
    // trusts a caller-supplied domain for content-script saves.
    const res = await sendMessage({
      type: 'saveCredential',
      username: ctx.username,
      password: ctx.password,
    });
    if (res && res.ok) {
      if (ctx.isUpdate) {
        ctx.toast.update(`Password updated for ${ctx.username} on ${ctx.domain}.`);
      } else {
        ctx.toast.update(`Saved ${ctx.username} for ${ctx.domain}.`);
      }
      ctx.toast.setActions([]);
      const id = ctx.toastId;
      setTimeout(() => removeToast(id), 2500);
    } else {
      const reason = (res && res.error) || 'Save failed';
      ctx.toast.update(`Could not save: ${reason}`);
      if (res && (res.code === 'locked' || res.code === 'host_unavailable')) vaultLocked = true;
      const id = ctx.toastId;
      ctx.toast.setActions([{ label: 'Dismiss', onClick: () => removeToast(id) }]);
    }
  }

  window.addEventListener('submit', onFormSubmit, true);

  // ---------------------------------------------------------------------------
  // Command palette (Spotlight / Raycast-style, default Ctrl+Shift+K)
  // ---------------------------------------------------------------------------

  const PALETTE_HOST_ID = '__Aegisium_palette_host__';
  const SHORTCUT_STORAGE_KEY = 'AegisiumCommandShortcut';
  const IDENTITY_STORAGE_KEY = 'AegisiumIdentityMode';
  const DEFAULT_PALETTE_SHORTCUT = 'Ctrl+Shift+K';

  let paletteHost = null;
  let paletteApi = null;
  let paletteOpen = false;
  let paletteLoading = false;
  let paletteItems = [];
  let paletteFiltered = [];
  let paletteSelected = -1;
  let paletteQuery = '';
  let paletteStatus = '';
  let paletteShortcut = DEFAULT_PALETTE_SHORTCUT;
  let paletteIdentity = 'chrome';
  let paletteSession = 0;
  let paletteReturnFocus = null;

  function paletteKeyNameFromEvent(event) {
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

  function paletteComboFromEvent(event) {
    const key = paletteKeyNameFromEvent(event);
    if (!key) return '';
    const parts = [];
    if (event.ctrlKey) parts.push('Ctrl');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    if (event.metaKey) parts.push('Meta');
    if (!event.ctrlKey && !event.altKey && !event.metaKey) return '';
    parts.push(key);
    return parts.join('+');
  }

  function paletteIdentityLabel(mode) {
    return mode === 'firefox' ? 'Firefox' : 'Google Chrome';
  }

  function applyPaletteShortcutValue(value) {
    paletteShortcut = typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_PALETTE_SHORTCUT;
  }

  async function loadPaletteSettings() {
    try {
      const stored = await chrome.storage.local.get([SHORTCUT_STORAGE_KEY, IDENTITY_STORAGE_KEY]);
      if (stored) {
        if (stored[SHORTCUT_STORAGE_KEY] !== undefined) applyPaletteShortcutValue(stored[SHORTCUT_STORAGE_KEY]);
        paletteIdentity = stored[IDENTITY_STORAGE_KEY] === 'firefox' ? 'firefox' : 'chrome';
      }
    } catch (_) {
      // keep defaults
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes) return;
      if (changes[SHORTCUT_STORAGE_KEY]) applyPaletteShortcutValue(changes[SHORTCUT_STORAGE_KEY].newValue);
      if (changes[IDENTITY_STORAGE_KEY]) {
        paletteIdentity = changes[IDENTITY_STORAGE_KEY].newValue === 'firefox' ? 'firefox' : 'chrome';
      }
    });
  } catch (_) {
    // storage events unavailable
  }

  function setPaletteStatus(text) {
    paletteStatus = text || '';
    if (paletteApi && paletteApi.footerStatus) paletteApi.footerStatus.textContent = paletteStatus;
  }

  function createPaletteUi() {
    if (paletteHost) paletteHost.remove();

    const host = document.createElement('div');
    host.id = PALETTE_HOST_ID;
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .backdrop {
        position: fixed; inset: 0; z-index: 2147483645;
        display: flex; justify-content: center; align-items: flex-start;
        padding: 13vh 16px 16px; box-sizing: border-box;
        background: var(--overlay, rgba(5, 7, 11, 0.62));
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif);
        font-size: calc(13px * var(--font-scale, 1)); line-height: 1.4; text-align: left;
      }
      .panel {
        width: min(620px, 100%); max-height: min(68vh, 520px);
        display: flex; flex-direction: column; overflow: hidden;
        background: var(--bg-secondary, #171c25); color: var(--text-primary, #e8edf5);
        border: 1px solid var(--border-strong, #37465d); border-radius: 16px;
        box-shadow: var(--shadow, 0 18px 50px rgba(0, 0, 0, 0.5));
      }
      .header {
        display: flex; align-items: center; gap: 10px;
        padding: 12px 14px; border-bottom: 1px solid var(--border, #273040);
      }
      .mark {
        width: 26px; height: 26px; flex: 0 0 auto;
        display: inline-flex; align-items: center; justify-content: center;
        border-radius: 8px; background: var(--accent-soft, #1b283e);
        color: var(--accent, #3b82f6); font-size: 12px; font-weight: 800;
      }
      .input {
        flex: 1 1 auto; min-width: 0; width: auto;
        padding: 4px 0; margin: 0; border: 0; outline: none;
        background: transparent; color: var(--text-primary, #e8edf5);
        font: inherit; font-size: calc(16px * var(--font-scale, 1)); font-weight: 500;
        box-shadow: none;
      }
      .input::placeholder { color: var(--text-muted, #8f9bb0); opacity: 0.8; }
      .esc, .keys kbd {
        display: inline-flex; align-items: center; justify-content: center;
        padding: 1px 6px; border: 1px solid var(--border, #273040);
        border-bottom-width: 2px; border-radius: 5px;
        background: var(--bg-input, #0b0e14); color: var(--text-muted, #8f9bb0);
        font-family: var(--font-mono, ui-monospace, Consolas, monospace);
        font-size: 10px; line-height: 1.6;
      }
      .list { flex: 1 1 auto; overflow-y: auto; padding: 6px; }
      .group-label {
        padding: 8px 10px 4px; color: var(--text-muted, #8f9bb0);
        font-size: calc(10px * var(--font-scale, 1)); font-weight: 800;
        letter-spacing: 0.08em; text-transform: uppercase;
      }
      .item {
        display: flex; align-items: center; gap: 10px; width: 100%;
        padding: 8px 10px; margin: 0; border: 0; border-radius: 9px;
        background: transparent; color: var(--text-primary, #e8edf5);
        font: inherit; text-align: left; cursor: pointer;
      }
      .item:hover:not(:disabled), .item.selected { background: var(--accent-soft, #1b283e); }
      .item:disabled, .item[aria-disabled="true"] { opacity: 0.5; cursor: default; }
      .glyph {
        width: 27px; height: 27px; flex: 0 0 auto;
        display: inline-flex; align-items: center; justify-content: center;
        border: 1px solid var(--border, #273040); border-radius: 8px;
        background: var(--bg-input, #0b0e14); color: var(--accent, #3b82f6);
        font-size: 9.5px; font-weight: 800; letter-spacing: 0.02em;
      }
      .texts { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .title {
        font-size: calc(13px * var(--font-scale, 1)); font-weight: 650;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .sub {
        font-size: calc(11px * var(--font-scale, 1)); color: var(--text-muted, #8f9bb0);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .hint {
        flex: 0 0 auto; padding: 2px 6px; border: 1px solid var(--border, #273040);
        border-radius: 5px; color: var(--text-muted, #8f9bb0);
        font-size: calc(10px * var(--font-scale, 1)); white-space: nowrap;
      }
      .empty {
        padding: 20px 12px; color: var(--text-muted, #8f9bb0);
        font-size: calc(12px * var(--font-scale, 1)); text-align: center;
      }
      .footer {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 8px 14px; border-top: 1px solid var(--border, #273040);
        color: var(--text-muted, #8f9bb0); font-size: calc(10.5px * var(--font-scale, 1));
      }
      .status { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .keys { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 5px; }
      .keys span { margin-right: 4px; }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Aegisium command palette');

    const header = document.createElement('div');
    header.className = 'header';
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.textContent = 'C';
    mark.setAttribute('aria-hidden', 'true');

    const input = document.createElement('input');
    input.className = 'input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'Search credentials and commandsâ€¦';
    input.setAttribute('aria-label', 'Search credentials and commands');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'Aegisium-palette-list');

    const esc = document.createElement('kbd');
    esc.className = 'esc';
    esc.textContent = 'ESC';
    header.appendChild(mark);
    header.appendChild(input);
    header.appendChild(esc);

    const list = document.createElement('div');
    list.className = 'list';
    list.id = 'Aegisium-palette-list';
    list.setAttribute('role', 'listbox');

    const footer = document.createElement('div');
    footer.className = 'footer';
    const footerStatus = document.createElement('span');
    footerStatus.className = 'status';
    const keys = document.createElement('span');
    keys.className = 'keys';
    const keyHints = [
      ['â†‘â†“', 'navigate'],
      ['â†µ', 'select'],
      ['esc', 'close'],
    ];
    for (const [keyText, labelText] of keyHints) {
      const kbd = document.createElement('kbd');
      kbd.textContent = keyText;
      const label = document.createElement('span');
      label.textContent = labelText;
      keys.appendChild(kbd);
      keys.appendChild(label);
    }
    footer.appendChild(footerStatus);
    footer.appendChild(keys);

    panel.appendChild(header);
    panel.appendChild(list);
    panel.appendChild(footer);
    backdrop.appendChild(panel);
    shadow.appendChild(style);
    shadow.appendChild(backdrop);

    paletteHost = host;
    paletteApi = { host, shadow, backdrop, panel, input, list, footerStatus };
    applyActiveTheme(host);

    backdrop.addEventListener('mousedown', (event) => {
      if (event.target === backdrop) closePalette();
    });
    panel.addEventListener('mousedown', (event) => {
      const target = event.target;
      if (target === input || (target && target.tagName === 'BUTTON')) return;
      event.preventDefault();
      input.focus();
    });
    input.addEventListener('input', () => {
      paletteQuery = input.value;
      paletteSelected = 0;
      renderPaletteItems();
    });
    input.addEventListener('keydown', handlePaletteInputKeydown);
    input.addEventListener('keyup', (event) => event.stopPropagation());
    input.addEventListener('keypress', (event) => event.stopPropagation());

    (document.documentElement || document.body || document).appendChild(host);
    return paletteApi;
  }

  function handlePaletteInputKeydown(event) {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closePalette();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      movePaletteSelection(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter') {
      if (event.isComposing) return;
      event.preventDefault();
      if (paletteSelected >= 0 && paletteFiltered[paletteSelected] && !paletteFiltered[paletteSelected].disabled) {
        activatePaletteItem(paletteFiltered[paletteSelected]);
      }
      return;
    }
    if (event.key === 'Tab') event.preventDefault();
  }

  function movePaletteSelection(delta) {
    const len = paletteFiltered.length;
    if (!len) return;
    let index = paletteSelected;
    if (index < 0) index = delta > 0 ? -1 : 0;
    for (let step = 0; step < len; step += 1) {
      index = (index + delta + len) % len;
      if (!paletteFiltered[index].disabled) {
        paletteSelected = index;
        updatePaletteSelection();
        return;
      }
    }
  }

  function updatePaletteSelection() {
    if (!paletteApi) return;
    const buttons = paletteApi.list.querySelectorAll('.item');
    for (const button of buttons) {
      const index = Number(button.dataset.index);
      const selected = index === paletteSelected;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-selected', String(selected));
      if (selected && typeof button.scrollIntoView === 'function') {
        button.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function paletteIdentityItem() {
    const next = paletteIdentity === 'firefox' ? 'chrome' : 'firefox';
    const currentLabel = paletteIdentityLabel(paletteIdentity);
    const nextLabel = paletteIdentityLabel(next);
    return {
      kind: 'identity',
      group: 'actions',
      glyph: 'BR',
      title: `Switch browser identity to ${nextLabel}`,
      subtitle: `Current identity: ${currentLabel}`,
      searchText: `browser identity mode user agent toggle switch google chrome firefox ${currentLabel} ${nextLabel}`,
      run: toggleIdentityFromPalette,
    };
  }

  function filterPaletteItems(query) {
    const tokens = String(query || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return paletteItems.slice();
    return paletteItems.filter((item) => tokens.every((token) => item.searchText.includes(token)));
  }

  function renderPaletteItems() {
    if (!paletteApi) return;
    const list = paletteApi.list;
    paletteFiltered = filterPaletteItems(paletteQuery);
    if (
      paletteSelected < 0 ||
      paletteSelected >= paletteFiltered.length ||
      paletteFiltered[paletteSelected].disabled
    ) {
      paletteSelected = paletteFiltered.findIndex((item) => !item.disabled);
    }
    list.textContent = '';

    if (paletteLoading) {
      const loading = document.createElement('div');
      loading.className = 'empty';
      loading.textContent = 'Reading vaultâ€¦';
      list.appendChild(loading);
      if (paletteApi.footerStatus) paletteApi.footerStatus.textContent = '';
      return;
    }
    if (paletteFiltered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = paletteItems.length
        ? 'No matching credentials or commands.'
        : 'No actions are available on this page.';
      list.appendChild(empty);
      if (paletteApi.footerStatus) paletteApi.footerStatus.textContent = paletteStatus;
      return;
    }

    const domain = normalizeHost(location.hostname);
    let lastGroup = '';
    paletteFiltered.forEach((item, index) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        const label = document.createElement('div');
        label.className = 'group-label';
        label.textContent = item.group === 'credentials' ? `Credentials Â· ${domain}` : 'Actions';
        list.appendChild(label);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `item${index === paletteSelected ? ' selected' : ''}`;
      button.dataset.index = String(index);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(index === paletteSelected));
      button.setAttribute('aria-disabled', String(Boolean(item.disabled)));
      if (item.disabled) button.disabled = true;

      const glyph = document.createElement('span');
      glyph.className = 'glyph';
      glyph.textContent = item.glyph || 'Â·';
      glyph.setAttribute('aria-hidden', 'true');
      const texts = document.createElement('span');
      texts.className = 'texts';
      const title = document.createElement('span');
      title.className = 'title';
      title.textContent = item.title;
      const sub = document.createElement('span');
      sub.className = 'sub';
      sub.textContent = item.subtitle || '';
      texts.appendChild(title);
      texts.appendChild(sub);
      if (item.hint) {
        const hint = document.createElement('span');
        hint.className = 'hint';
        hint.textContent = item.hint;
        button.appendChild(glyph);
        button.appendChild(texts);
        button.appendChild(hint);
      } else {
        button.appendChild(glyph);
        button.appendChild(texts);
      }

      button.addEventListener('mouseenter', () => {
        if (item.disabled) return;
        paletteSelected = index;
        updatePaletteSelection();
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        activatePaletteItem(item);
        if (paletteOpen && paletteApi) paletteApi.input.focus();
      });
      list.appendChild(button);
    });
    if (paletteApi.footerStatus) paletteApi.footerStatus.textContent = paletteStatus;
  }

  function activatePaletteItem(item) {
    if (!item || item.disabled || typeof item.run !== 'function') return;
    try {
      const result = item.run();
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          if (paletteOpen) setPaletteStatus('The action could not be completed.');
        });
      }
    } catch (_) {
      if (paletteOpen) setPaletteStatus('The action could not be completed.');
    }
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      // fall back to execCommand below
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      (document.body || document.documentElement).appendChild(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function showPaletteToast(title, message) {
    createToast({
      id: 'Aegisium:palette-result',
      title,
      message,
      timeoutMs: 3200,
    });
  }

  function usePaletteCredential(cred) {
    const filled = fillLoginForm([cred], cred);
    if (!filled) {
      setPaletteStatus('No fillable login form was found on this page.');
      return;
    }
    autofilled = true;
    closePalette();
    showPaletteToast('Aegisium Â· Autofill', `Filled ${cred.username} on ${normalizeHost(location.hostname)}.`);
  }

  async function copyTotpFromPalette() {
    if (paletteOpen) setPaletteStatus('Generating a fresh 2FA codeâ€¦');
    const res = await sendMessage({ type: 'requestTotp' });
    if (!res || !res.ok) {
      if (paletteOpen) setPaletteStatus((res && res.error) || 'Could not generate a 2FA code.');
      return;
    }
    if (typeof res.code !== 'string' || !/^\d{6}$/.test(res.code)) {
      if (paletteOpen) setPaletteStatus('The vault returned an invalid 2FA code.');
      return;
    }
    const copied = await copyTextToClipboard(res.code);
    if (!copied) {
      if (paletteOpen) setPaletteStatus('Clipboard access failed. Copy the code manually and try again.');
      return;
    }
    if (!paletteOpen) return;
    const label = res.username || res.domain || normalizeHost(location.hostname);
    closePalette();
    showPaletteToast('Aegisium Â· 2FA copied', `Copied 2FA code ${res.code} for ${label}. ${res.seconds_remaining}s remaining.`);
  }

  async function toggleIdentityFromPalette() {
    if (paletteOpen) setPaletteStatus('Updating browser identityâ€¦');
    const res = await sendMessage({ type: 'toggleIdentityMode' });
    if (!paletteOpen) return;
    if (!res || !res.ok) {
      setPaletteStatus((res && res.error) || 'Could not change browser identity.');
      return;
    }
    paletteIdentity = res.mode === 'firefox' ? 'firefox' : 'chrome';
    const index = paletteItems.findIndex((item) => item.kind === 'identity');
    if (index !== -1) paletteItems[index] = paletteIdentityItem();
    renderPaletteItems();
    setPaletteStatus(`Browser identity set to ${paletteIdentityLabel(paletteIdentity)}. Reload tabs to apply page-level changes.`);
    if (paletteOpen && paletteApi) paletteApi.input.focus();
  }

  async function lockVaultFromPalette() {
    if (paletteOpen) setPaletteStatus('Locking vaultâ€¦');
    await sendMessage({ type: 'lock' });
    if (paletteOpen) closePalette();
    vaultLocked = true;
    clearAutofilled();
    hideTotpOffer();
    if (activeSaveToastId) {
      removeToast(activeSaveToastId);
      activeSaveToastId = null;
    }
    showPaletteToast('Aegisium Â· Vault locked', 'Vault locked. Decrypted credentials were cleared from memory.');
  }

  async function loadPaletteData(session) {
    const [check, credRes, totpRes, identRes] = await Promise.all([
      sendMessage({ type: 'checkDomain' }),
      sendMessage({ type: 'requestAutofill', force: true }),
      sendMessage({ type: 'requestTotp' }),
      sendMessage({ type: 'getIdentityMode' }),
    ]);
    if (!paletteOpen || session !== paletteSession) return;

    paletteLoading = false;
    paletteItems = [];
    paletteStatus = '';
    const domain = normalizeHost(location.hostname) || 'this page';
    const flagged = Boolean(check && check.flagged);
    if (flagged) {
      domainFlagged = true;
      paletteStatus = 'Look-alike domain: autofill and 2FA actions are disabled.';
    } else if (credRes && credRes.ok && credRes.locked) {
      vaultLocked = true;
      paletteStatus = 'Vault is locked. Unlock it from the popup or new tab.';
    } else if (!credRes || !credRes.ok) {
      paletteStatus = 'Vault unavailable. Check the native host install.';
    }

    if (identRes && identRes.ok) paletteIdentity = identRes.mode === 'firefox' ? 'firefox' : 'chrome';

    const credentials =
      !flagged && credRes && credRes.ok && !credRes.locked && Array.isArray(credRes.credentials)
        ? credRes.credentials.filter(
            (cred) =>
              cred &&
              typeof cred.username === 'string' &&
              cred.username.trim() !== '' &&
              typeof cred.password === 'string',
          )
        : [];
    for (const cred of credentials) {
      paletteItems.push({
        kind: 'credential',
        group: 'credentials',
        glyph: 'ID',
        title: cred.username,
        subtitle: `Autofill on ${domain}`,
        hint: 'Autofill',
        searchText: `${cred.username} ${domain} autofill login credential sign in`,
        run: () => usePaletteCredential(cred),
      });
    }

    const totpAvailable = !flagged && Boolean(totpRes && totpRes.ok);
    let totpSubtitle = 'No 2FA code available';
    if (flagged) {
      totpSubtitle = 'Disabled on look-alike domains';
    } else if (totpAvailable) {
      const who = totpRes.username ? `${totpRes.username} Â· ` : '';
      totpSubtitle = `${who}${totpRes.seconds_remaining}s remaining`;
    } else if (totpRes && totpRes.locked) {
      vaultLocked = true;
      totpSubtitle = 'Unlock the vault to use 2FA';
    } else if (totpRes && ['no_totp', 'not_found'].includes(totpRes.code)) {
      totpSubtitle = `No 2FA secret saved for ${domain}`;
    }
    paletteItems.push({
      kind: 'totp',
      group: 'actions',
      glyph: '2F',
      title: totpAvailable ? `Copy 2FA code Â· ${totpRes.code}` : 'Copy 2FA code',
      subtitle: totpSubtitle,
      hint: 'Copy',
      disabled: !totpAvailable,
      searchText: `copy 2fa code totp one time password otp authenticator ${domain}`,
      run: copyTotpFromPalette,
    });

    paletteItems.push(paletteIdentityItem());
    paletteItems.push({
      kind: 'lock',
      group: 'actions',
      glyph: 'LK',
      title: 'Lock vault',
      subtitle: 'Clear decrypted credentials from memory',
      hint: 'Lock now',
      searchText: 'lock vault immediately now security clear memory',
      run: lockVaultFromPalette,
    });

    renderPaletteItems();
  }

  async function openPalette(initialQuery = '') {
    if (paletteOpen) {
      if (paletteApi) paletteApi.input.focus();
      return;
    }
    if (!document.documentElement && !document.body) return;

    const previousFocus = document.activeElement;
    paletteReturnFocus = previousFocus && previousFocus !== document.body ? previousFocus : null;
    paletteOpen = true;
    paletteLoading = true;
    paletteItems = [];
    paletteFiltered = [];
    paletteSelected = -1;
    paletteStatus = '';
    paletteQuery = typeof initialQuery === 'string' ? initialQuery : '';
    paletteSession += 1;
    const session = paletteSession;

    try {
      const ui = createPaletteUi();
      ui.input.value = paletteQuery;
      renderPaletteItems();
      ui.input.focus();
      await loadPaletteData(session);
    } catch (_) {
      if (session === paletteSession) {
        paletteOpen = false;
        paletteLoading = false;
        if (paletteHost) {
          paletteHost.remove();
          paletteHost = null;
        }
        paletteApi = null;
      }
    }
  }

  function closePalette() {
    if (!paletteOpen && !paletteHost) return;
    paletteOpen = false;
    paletteLoading = false;
    paletteItems = [];
    paletteFiltered = [];
    paletteSelected = -1;
    paletteQuery = '';
    paletteSession += 1;
    if (paletteHost) {
      paletteHost.remove();
      paletteHost = null;
    }
    paletteApi = null;
    const returnFocus = paletteReturnFocus;
    paletteReturnFocus = null;
    if (returnFocus && returnFocus.isConnected) {
      try {
        returnFocus.focus({ preventScroll: true });
      } catch (_) {
        // ignore
      }
    }
  }

  function handleGlobalPaletteKeydown(event) {
    if (paletteOpen) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePalette();
      }
      return;
    }
    if (!isHttpPage() || event.repeat || event.isComposing) return;
    const combo = paletteComboFromEvent(event);
    if (!combo || combo !== paletteShortcut) return;
    event.preventDefault();
    event.stopPropagation();
    openPalette().catch(() => {
      if (paletteOpen) closePalette();
    });
  }

  // If the vault is locked/unlocked while the palette is open (for example
  // from the popup or another tab), refresh its credential and 2FA entries
  // instead of leaving stale secrets on screen.
  function refreshOpenPalette() {
    if (!paletteOpen) return;
    paletteSession += 1;
    const session = paletteSession;
    paletteLoading = true;
    paletteItems = [];
    paletteFiltered = [];
    paletteSelected = -1;
    paletteStatus = '';
    renderPaletteItems();
    loadPaletteData(session).catch(() => {
      if (!paletteOpen || session !== paletteSession) return;
      paletteLoading = false;
      paletteStatus = 'Vault unavailable. Check the native host install.';
      renderPaletteItems();
    });
  }

  window.addEventListener('keydown', handleGlobalPaletteKeydown, true);

  // Keep the palette and settings in sync with storage changes.
  loadPaletteSettings();

  // Per-site custom CSS must be requested as early as possible (document_start).
  requestSiteCss();

  // Apply the stored Aegisium theme to every shadow-root surface (banner,
  // toasts, and command palette) and live-update them when settings change.
  if (THEME) {
    THEME.onChange((theme) => {
      activeTheme = theme;
      applyActiveTheme(bannerHost);
      applyActiveTheme(toastHost);
      applyActiveTheme(paletteHost);
    }, { immediate: true });
  }

  // Broadcasts from the background worker.
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'Aegisium:settingsChanged') {
        applyRuntimeSettings(message.settings);
        if (typosquatShieldEnabled) attemptAutofill();
        else domainFlagged = false;
      } else if (message.type === 'Aegisium:vaultUnlocked') {
        // Re-check the domain now that the vault can be read and retry autofill.
        vaultLocked = false;
        totpNoSecretForPage = false;
        totpDismissedField = null;
        hideTotpOffer();
        attemptAutofill();
        scheduleTotpCheck(300);
        refreshOpenPalette();
      } else if (message.type === 'Aegisium:vaultLocked') {
        const wasLocked = vaultLocked;
        vaultLocked = true;
        clearAutofilled();
        hideTotpOffer();
        // Only refresh on a real unlock->locked transition. Background also
        // broadcasts this when the native host is unavailable; refreshing on
        // every broadcast would retrigger that broadcast in a loop.
        if (paletteOpen && !wasLocked) refreshOpenPalette();
        if (activeSaveToastId) {
          removeToast(activeSaveToastId);
          activeSaveToastId = null;
        }
      }
    });
  } catch (_) {
    // extension context invalidated
  }

  function start() {
    attemptAutofill();
    scheduleTotpCheck(500);
    startOtpObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
  // Late-rendered login forms (SPA hydration, lazy modals).
  window.addEventListener('load', () => {
    if (!autofilled) attemptAutofill();
    scheduleTotpCheck(200);
  }, { once: true });
})();






// Aegisium Smart Overview: Live Weather + Instant Knowledge + Optional Ollama/OpenRouter AI
(function () {
  if (!location.hostname.includes("duckduckgo.com")) return;
  const q = (new URLSearchParams(location.search).get("q") || "").trim();
  if (!q || document.getElementById("aegisium-ai-overview")) return;

  const host = document.querySelector("#links_wrapper, .results--main, #react-layout main");
  if (!host) return;

  function renderOverviewCard(badgeText, text, sourceLabel, sourceUrl) {
    if (!text || document.getElementById("aegisium-ai-overview")) return;
    const card = document.createElement("div");
    card.id = "aegisium-ai-overview";
    card.style.cssText = [
      "margin:12px 0 18px", "padding:16px 20px", "border-radius:14px",
      "background:linear-gradient(135deg, rgba(138,180,248,0.13), rgba(48,49,52,0.94))",
      "border:1px solid rgba(138,180,248,0.35)", "color:#e8eaed",
      "font-family:'Segoe UI',Roboto,sans-serif", "line-height:1.55"
    ].join(";");

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#8ab4f8;margin-bottom:8px;";
    header.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3z"/><path d="M9 12l2 2 4-4"/></svg><span>${badgeText}</span>`;

    const body = document.createElement("div");
    body.style.cssText = "font-size:14px;color:#e8eaed;white-space:pre-line;";
    body.textContent = text;

    card.append(header, body);
    if (sourceUrl) {
      const src = document.createElement("a");
      src.href = sourceUrl;
      src.textContent = "Source: " + (sourceLabel || "Reference");
      src.style.cssText = "display:inline-block;margin-top:8px;font-size:12px;color:#8ab4f8;text-decoration:none;";
      card.appendChild(src);
    }
    host.prepend(card);
  }

  // 1. Live Weather Detection (Zero-Key Open-Meteo Geocoding + Forecast)
  const weatherMatch = q.match(/^(?:weather|forecast|temperature)(?:\s+(?:in|for|at)\s+(.+))?$/i);
  if (weatherMatch) {
    const city = (weatherMatch[1] || "Iasi").trim();
    const geoUrl = "https://geocoding-api." + "https://open-meteo.com" + encodeURIComponent(city) + "&count=1";
    fetch(geoUrl).then((r) => r.json()).then((g) => {
      const loc = g.results?.[0];
      if (!loc) return;
      const wUrl = `https://open-meteo.com{loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,apparent_temperature,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min&timezone=auto`;
      return fetch(wUrl).then((r) => r.json()).then((w) => {
        const cur = w.current;
        const hi = w.daily?.temperature_2m_max?.[0];
        const lo = w.daily?.temperature_2m_min?.[0];
        if (!cur) return;
        const summary = `${loc.name}, ${loc.country}: ${cur.temperature_2m}°C (feels like ${cur.apparent_temperature}°C)\nWind: ${cur.wind_speed_10m} km/h  •  Today's Range: ${lo}°C to ${hi}°C`;
        renderOverviewCard("Aegisium Live Weather", summary, "Open-Meteo", "https://open-meteo.com");
      });
    }).catch(() => {});
    return;
  }

  // 2. Instant Knowledge (DuckDuckGo Instant Answer + Wikipedia REST Fallback)
  const ddgApi = "https://api." + "https://duckduckgo.com" + encodeURIComponent(q) + "&format=json&no_html=1&skip_disambig=1";
  fetch(ddgApi).then((r) => r.json()).then((data) => {
    const summary = data.AbstractText || data.Answer;
    if (summary) {
      renderOverviewCard("Aegisium Overview", summary, data.AbstractSource || "DuckDuckGo", data.AbstractURL);
      return;
    }
    const cleanTopic = q.replace(/^(what is|who is|define|explain)\s+/i, "").trim();
    const wikiUrl = "https://wikipedia.org" + encodeURIComponent(cleanTopic);
    return fetch(wikiUrl).then((r) => r.ok ? r.json() : null).then((w) => {
      if (w?.extract && w.type !== "disambiguation") {
        renderOverviewCard("Aegisium Overview", w.extract, "Wikipedia", w.content_urls?.desktop?.page);
      }
    });
  }).catch(() => {});
})();

// Instant Cosmetic Ad & Browser Promo Blocker (zero-CPU MutationObserver, protects "Add to Chrome")
(function initCosmeticBlocker() {
  const AD_SELECTORS = [
    "ins.adsbygoogle", "[id^='google_ads_']", "[data-ad-slot]", "[data-google-query-id]",
    "ytd-ad-slot-renderer", "ytd-banner-promo-renderer", "ytd-statement-banner-renderer",
    ".ad-container", ".advertisement", "[aria-label='Advertisement']"
  ].join(",");

  function cleanRoot(root) {
    if (!root) return;
    root.querySelectorAll(AD_SELECTORS).forEach((el) => el.style.setProperty("display", "none", "important"));

    if (/(^|\.)(google|youtube)\./i.test(location.hostname)) {
      root.querySelectorAll("button, a, [role='button']").forEach((el) => {
        const label = (el.textContent || "").trim();
        if (/add to chrome|remove from chrome/i.test(label)) return;
        const isPromoBtn = /^(get chrome|download chrome|switch to chrome|don't use chrome)$/i.test(label);
        const isPromoLink = el.tagName === "A" && /google\.com\/chrome|chrome\/browser/i.test(el.href || "");
        if (!isPromoBtn && !isPromoLink) return;

        let card = el;
        while (card.parentElement && card.parentElement !== document.body && card.parentElement.innerText && card.parentElement.innerText.length < 480) {
          card = card.parentElement;
        }
        if (card && card !== document.body) card.style.setProperty("display", "none", "important");
      });
    }

    root.querySelectorAll("*").forEach((host) => {
      if (host.shadowRoot) cleanRoot(host.shadowRoot);
    });
  }

  let scheduled = false;
  const scheduleClean = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; cleanRoot(document); });
  };

  cleanRoot(document);
  new MutationObserver(scheduleClean).observe(document.documentElement, { childList: true, subtree: true });
})();

// Enable 1-click theme & extension installation on Chrome Web Store in Ungoogled-Chromium
(function initAegisiumWebStoreInstaller() {
  if (!location.hostname.startsWith("chromewebstore.")) return;

  function patchInstallButton() {
    const match = location.pathname.match(/\/([a-p]{32})(?:\/|$)/);
    if (!match) return;
    const itemId = match[1];

    document.querySelectorAll("button").forEach((btn) => {
      const txt = (btn.textContent || "").trim();
      if (/^add to chrome$/i.test(txt) && !btn.dataset.aegPatched) {
        btn.dataset.aegPatched = "1";
        btn.disabled = false;
        btn.removeAttribute("disabled");
        btn.style.cssText = "background:#8ab4f8 !important;color:#202124 !important;cursor:pointer !important;opacity:1 !important;";
        btn.textContent = "Install in Aegisium";
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          try { chrome.runtime.sendMessage({ type: "AEGISIUM_DOWNLOAD_CRX", itemId }); } catch (_) { location.reload(); }
        }, true);
      }
    });
  }

  patchInstallButton();
  new MutationObserver(patchInstallButton).observe(document.documentElement, { childList: true, subtree: true });
})();

// Built-in Force Dark / Force Light Mode (clean color-scheme + high-contrast surface override, never washes out text)
(function initWebsiteForceTheme() {
  if (window.top !== window.self) return;

  function applyWebMode(mode) {
    let styleEl = document.getElementById("aeg-force-web-theme");
    if (!mode || mode === "auto") {
      document.documentElement.style.colorScheme = "";
      if (styleEl) styleEl.remove();
      return;
    }

    document.documentElement.style.colorScheme = mode;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "aeg-force-web-theme";
      (document.head || document.documentElement).appendChild(styleEl);
    }

        if (mode === "dark") {
      styleEl.textContent = `
        :root { color-scheme: dark !important; }
        html, body { background-color: #18191c !important; color: #e8eaed !important; }
        body *:not(img):not(video):not(svg):not(path):not(canvas) {
          color: #e8eaed !important;
          border-color: #3c4043 !important;
        }
        body *:not(img):not(video):not(svg):not(path):not(canvas):not(button):not([role="button"]):not(input) {
          background-color: transparent !important;
        }
        a[role="tab"], a[class*="chip"], a[class*="tag"], button:not(#aeg-customize-trigger) {
          background-color: #292a2d !important;
          color: #e8eaed !important;
        }
        a { color: #8ab4f8 !important; }
      `;
    } else if (mode === "light") {
      styleEl.textContent = `
        :root { color-scheme: light !important; }
        html, body { background-color: #ffffff !important; color: #202124 !important; }
        body *:not(img):not(video):not(svg):not(path):not(canvas) {
          color: #202124 !important;
          border-color: #dadce0 !important;
        }
        body *:not(img):not(video):not(svg):not(path):not(canvas):not(button):not([role="button"]):not(input) {
          background-color: transparent !important;
        }
        a[role="tab"], a[class*="chip"], a[class*="tag"], button:not(#aeg-customize-trigger) {
          background-color: #f1f3f4 !important;
          color: #202124 !important;
        }
        a { color: #1a73e8 !important; }
      `;
    }
  }

  const refresh = () => chrome.storage.local.get(["aegWebColorMode"], (res) => applyWebMode((res && res.aegWebColorMode) || "auto"));
  refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.aegWebColorMode) applyWebMode(changes.aegWebColorMode.newValue);
  });
})();

