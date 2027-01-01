'use strict';

// Aegisium MAIN-world clipboard guard.
//
// Runs in the page's own JavaScript world so it can wrap
// navigator.clipboard.writeText before page scripts use it. It is completely
// self-contained (no chrome.* APIs) and reports detections to the isolated
// content script by dispatching a DOM CustomEvent on window with a JSON
// string payload (strings cross world boundaries reliably).

(() => {
  const FLAG = '__AegisiumClipboardGuardInstalled__';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true, enumerable: false });
  } catch (_) {
    window[FLAG] = true;
  }

  let clipboardGuardEnabled = true;
  window.addEventListener('Aegisium:settings-updated', (event) => {
    try {
      const settings = JSON.parse(typeof event.detail === 'string' ? event.detail : '{}');
      if (typeof settings.clipboardGuardEnabled === 'boolean') clipboardGuardEnabled = settings.clipboardGuardEnabled;
    } catch (_) {
      // Ignore malformed page-world setting events.
    }
  });

  // Detection is duplicated in content.js; keep the two copies in sync.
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

  /**
   * Collapse whitespace, zero-width characters, and padding so that
   * obfuscated payloads such as "p o w e r s h e l l" or strings padded with
   * newlines/tabs/non-breaking spaces still match. Returns:
   *   collapsed: whitespace runs reduced to single spaces, trimmed
   *   compact:   all whitespace removed (catches letter-spaced commands)
   */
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
        // Backslashes are unaffected by whitespace collapsing; check raw too.
        if (raw.includes('\\\\') || collapsed.includes('\\\\')) hits.push(name);
        continue;
      }
      if (name === '-w hidden') {
        if (re.test(collapsed)) hits.push(name);
        continue;
      }
      if (name === '-enc') {
        // Match -enc, -encodedcommand, -enc (with optional trailing space).
        if (/(?:^|[\s"'`])-enc(?:odedcommand)?\b/.test(collapsed) || /(?:^|[\s"'`])-enc\b/.test(rawLower)) {
          hits.push(name);
        }
        continue;
      }
      if (name === 'iex' || name === 'pwsh' || name === 'mshta') {
        // Short commands may be letter-spaced in the compact form.
        if (re.test(collapsed) || new RegExp(`(?:^|[^a-z])${name}(?:[^a-z]|$)`).test(compact)) {
          hits.push(name);
        }
        continue;
      }
      // Long command names: test the compact form too so padding inside a
      // token cannot evade detection.
      if (re.test(collapsed) || re.test(compact)) hits.push(name);
    }

    return { suspicious: hits.length > 0, hits };
  }

  function reportBlock(hits, source) {
    try {
      window.dispatchEvent(
        new CustomEvent('Aegisium:clipboard-blocked', {
          detail: JSON.stringify({ hits, source }),
        }),
      );
    } catch (_) {
      // Event dispatch should never break the page.
    }
  }

  function installClipboardWriteGuard() {
    const clipboard = navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== 'function') return false;
    if (clipboard.writeText.__AegisiumWrapped) return true;

    const originalWriteText = clipboard.writeText.bind(clipboard);
    const wrappedWriteText = function writeText(text) {
      if (!clipboardGuardEnabled) return originalWriteText(text);
      let result;
      try {
        result = detectSuspiciousClipboard(text);
      } catch (_) {
        result = { suspicious: false, hits: [] };
      }
      if (result.suspicious) {
        reportBlock(result.hits, 'clipboard.writeText');
        // Block the copy: reject like a clipboard permission failure and do
        // not call the original writeText.
        return Promise.reject(new DOMException('Blocked by Aegisium Clipboard Guard', 'NotAllowedError'));
      }
      return originalWriteText(text);
    };
    try {
      Object.defineProperty(wrappedWriteText, '__AegisiumWrapped', { value: true });
      Object.defineProperty(wrappedWriteText, 'name', { value: 'writeText' });
    } catch (_) {
      // cosmetic only
    }

    try {
      Object.defineProperty(clipboard, 'writeText', {
        value: wrappedWriteText,
        configurable: true,
        writable: true,
      });
      return true;
    } catch (_) {
      // Fall through to direct assignment / prototype patching.
    }
    try {
      clipboard.writeText = wrappedWriteText;
      return clipboard.writeText === wrappedWriteText;
    } catch (_) {
      // Fall through.
    }
    try {
      const proto = Object.getPrototypeOf(clipboard);
      const descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'writeText');
      if (descriptor && descriptor.configurable) {
        Object.defineProperty(proto, 'writeText', {
          value: wrappedWriteText,
          configurable: true,
          writable: true,
        });
        return true;
      }
    } catch (_) {
      // Ignore; detection hook on window still allows isolated-world checks.
    }
    return false;
  }

  if (!installClipboardWriteGuard()) {
    // navigator.clipboard may be defined lazily once the document is focused
    // or on later ticks; retry a few times without polling forever.
    let attempts = 0;
    const retry = () => {
      attempts += 1;
      if (installClipboardWriteGuard() || attempts >= 20) return;
      setTimeout(retry, 250);
    };
    setTimeout(retry, 0);
  }
})();


