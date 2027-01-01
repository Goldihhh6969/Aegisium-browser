'use strict';

// Aegisium theme engine (shared by popup, new tab, and content scripts).
// Themes are stored in chrome.storage.local under `AegisiumTheme`.
// Classic script: exposes `globalThis.AegisiumTheme`.

(() => {
  const STORAGE_KEY = 'AegisiumTheme';
  const PACK_STORAGE_KEY = 'AegisiumThemePack';
  const ICON_MAX_BYTES = 256 * 1024;
  const FONT_MIN = 0.85;
  const FONT_MAX = 1.25;
  const HEX_RE = /^#[0-9a-f]{6}$/i;

  const DEFAULT_THEME = Object.freeze({
    preset: 'Aegisium-matte',
    accent: '',
    fontScale: 1,
  });

  const PRESETS = Object.freeze({
    'Aegisium-matte': {
      label: 'Aegisium Matte',
      description: 'Soft charcoal surfaces with a calm blue accent.',
      colorScheme: 'dark',
      vars: {
        '--bg-primary': '#101319',
        '--bg-secondary': '#171c25',
        '--bg-input': '#0b0e14',
        '--surface-hover': '#1f2634',
        '--text-primary': '#e8edf5',
        '--text-muted': '#8f9bb0',
        '--border': '#273040',
        '--border-strong': '#37465d',
        '--accent': '#3b82f6',
        '--danger': '#f87171',
        '--danger-bg': '#7f1d1d',
        '--danger-text': '#fee2e2',
        '--danger-border': '#ef4444',
        '--warn': '#f59e0b',
        '--warn-bg': '#3b2c12',
        '--warn-text': '#fde68a',
        '--warn-border': '#8a641c',
        '--ok': '#22c55e',
        '--ok-bg': '#10271a',
        '--ok-text': '#86efac',
        '--shadow': '0 18px 50px rgba(0, 0, 0, 0.48)',
        '--shadow-soft': '0 8px 24px rgba(0, 0, 0, 0.32)',
        '--overlay': 'rgba(5, 7, 11, 0.66)',
      },
    },
    'oled-black': {
      label: 'OLED Black',
      description: 'True black panels for OLED displays.',
      colorScheme: 'dark',
      vars: {
        '--bg-primary': '#000000',
        '--bg-secondary': '#0a0a0c',
        '--bg-input': '#050506',
        '--surface-hover': '#141418',
        '--text-primary': '#f4f4f5',
        '--text-muted': '#92929d',
        '--border': '#1e1e22',
        '--border-strong': '#303038',
        '--accent': '#5b9dff',
        '--danger': '#f87171',
        '--danger-bg': '#7f1d1d',
        '--danger-text': '#fee2e2',
        '--danger-border': '#ef4444',
        '--warn': '#fbbf24',
        '--warn-bg': '#3b2c12',
        '--warn-text': '#fde68a',
        '--warn-border': '#8a641c',
        '--ok': '#34d399',
        '--ok-bg': '#0b261e',
        '--ok-text': '#a7f3d0',
        '--shadow': '0 18px 50px rgba(0, 0, 0, 0.7)',
        '--shadow-soft': '0 8px 24px rgba(0, 0, 0, 0.55)',
        '--overlay': 'rgba(0, 0, 0, 0.76)',
      },
    },
    'catppuccin-mocha': {
      label: 'Catppuccin Mocha',
      description: 'Pastel mocha palette with a mauve accent.',
      colorScheme: 'dark',
      vars: {
        '--bg-primary': '#1e1e2e',
        '--bg-secondary': '#181825',
        '--bg-input': '#11111b',
        '--surface-hover': '#29293d',
        '--text-primary': '#cdd6f4',
        '--text-muted': '#a6adc8',
        '--border': '#313244',
        '--border-strong': '#45475a',
        '--accent': '#cba6f7',
        '--danger': '#f38ba8',
        '--danger-bg': '#5b2333',
        '--danger-text': '#f8d7e1',
        '--danger-border': '#f38ba8',
        '--warn': '#f9e2af',
        '--warn-bg': '#453520',
        '--warn-text': '#f9e2af',
        '--warn-border': '#fab387',
        '--ok': '#a6e3a1',
        '--ok-bg': '#243627',
        '--ok-text': '#a6e3a1',
        '--shadow': '0 18px 50px rgba(10, 10, 18, 0.52)',
        '--shadow-soft': '0 8px 24px rgba(10, 10, 18, 0.34)',
        '--overlay': 'rgba(17, 17, 27, 0.68)',
      },
    },
    'clean-light': {
      label: 'Clean Light',
      description: 'Crisp paper-white surfaces with a cobalt accent.',
      colorScheme: 'light',
      vars: {
        '--bg-primary': '#ffffff',
        '--bg-secondary': '#f5f6f8',
        '--bg-input': '#ffffff',
        '--surface-hover': '#eceff4',
        '--text-primary': '#111827',
        '--text-muted': '#5f6b7c',
        '--border': '#dce1e8',
        '--border-strong': '#c3cbd6',
        '--accent': '#2563eb',
        '--danger': '#dc2626',
        '--danger-bg': '#fee2e2',
        '--danger-text': '#7f1d1d',
        '--danger-border': '#dc2626',
        '--warn': '#d97706',
        '--warn-bg': '#fef3c7',
        '--warn-text': '#78350f',
        '--warn-border': '#d97706',
        '--ok': '#16a34a',
        '--ok-bg': '#dcfce7',
        '--ok-text': '#166534',
        '--shadow': '0 18px 50px rgba(15, 23, 42, 0.16)',
        '--shadow-soft': '0 8px 24px rgba(15, 23, 42, 0.1)',
        '--overlay': 'rgba(15, 23, 42, 0.38)',
      },
    },
  });

  const VAR_NAMES = Object.keys(PRESETS['Aegisium-matte'].vars);

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeHex(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const prefixed = raw.startsWith('#') ? raw : `#${raw}`;
    if (/^#[0-9a-f]{3}$/i.test(prefixed)) {
      return `#${prefixed
        .slice(1)
        .split('')
        .map((c) => c + c)
        .join('')}`.toLowerCase();
    }
    return HEX_RE.test(prefixed) ? prefixed.toLowerCase() : '';
  }

  function normalizeTheme(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const preset = Object.prototype.hasOwnProperty.call(PRESETS, source.preset) ? source.preset : DEFAULT_THEME.preset;
    const accent = normalizeHex(source.accent);
    const numericScale = Number(source.fontScale);
    const fontScale = Number.isFinite(numericScale)
      ? Math.round(clamp(numericScale, FONT_MIN, FONT_MAX) * 100) / 100
      : DEFAULT_THEME.fontScale;
    return { preset, accent, fontScale };
  }

  function hexToRgb(hex) {
    const value = normalizeHex(hex) || '#000000';
    return {
      r: parseInt(value.slice(1, 3), 16),
      g: parseInt(value.slice(3, 5), 16),
      b: parseInt(value.slice(5, 7), 16),
    };
  }

  function rgbToHex({ r, g, b }) {
    const toHex = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  function mix(hexA, hexB, amountB) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    const t = clamp(amountB, 0, 1);
    return rgbToHex({
      r: a.r + (b.r - a.r) * t,
      g: a.g + (b.g - a.g) * t,
      b: a.b + (b.b - a.b) * t,
    });
  }

  function luminance(hex) {
    const { r, g, b } = hexToRgb(hex);
    const linear = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }

  function resolveTheme(raw) {
    const settings = normalizeTheme(raw);
    const preset = PRESETS[settings.preset];
    const isLight = preset.colorScheme === 'light';
    const baseAccent = preset.vars['--accent'];
    const accent = settings.accent || baseAccent;
    const accentHover = settings.accent
      ? mix(accent, isLight ? '#000000' : '#ffffff', isLight ? 0.12 : 0.13)
      : isLight
        ? mix(baseAccent, '#000000', 0.12)
        : mix(baseAccent, '#ffffff', 0.13);
    const vars = {
      ...preset.vars,
      '--accent': accent,
      '--accent-hover': accentHover,
      '--accent-soft': mix(accent, preset.vars['--bg-secondary'], 0.84),
      '--accent-contrast': luminance(accent) > 0.3 ? '#0b0d12' : '#ffffff',
      '--font-scale': String(settings.fontScale),
    };
    return {
      ...settings,
      presetLabel: preset.label,
      description: preset.description,
      colorScheme: preset.colorScheme,
      isLight,
      vars,
    };
  }

  function applyTheme(resolved, doc = document) {
    const root = doc && doc.documentElement;
    if (!root) return;
    const theme = resolved && resolved.vars ? resolved : resolveTheme(resolved);
    for (const name of Object.keys(theme.vars)) {
      root.style.setProperty(name, theme.vars[name]);
    }
    root.style.colorScheme = theme.colorScheme;
    root.dataset.AegisiumTheme = theme.preset;
    root.dataset.AegisiumMode = theme.colorScheme;
  }

  function applyThemeToHost(host, resolved) {
    if (!host || !host.style) return;
    if (typeof host.style.setProperty !== 'function') return;
    const theme = resolved && resolved.vars ? resolved : resolveTheme(resolved);
    for (const name of Object.keys(theme.vars)) {
      host.style.setProperty(name, theme.vars[name]);
    }
    host.style.colorScheme = theme.colorScheme;
  }

  function themeCssVars(resolved) {
    const theme = resolved && resolved.vars ? resolved : resolveTheme(resolved);
    return Object.keys(theme.vars)
      .map((name) => `${name}: ${theme.vars[name]};`)
      .join(' ');
  }

  // -------------------------------------------------------------------------
  // Pack icon helpers + Aegisium emblem renderer
  // -------------------------------------------------------------------------

  /** Validate a raw base64 or data-URL PNG and return canonical raw base64. */
  function normalizeIconBase64(value) {
    if (typeof value !== 'string') return '';
    let raw = value.trim();
    if (!raw) return '';
    if (/^data:/i.test(raw)) {
      const match = /^data:image\/png;base64,([a-z0-9+/=\s]+)$/i.exec(raw);
      if (!match) return '';
      raw = match[1];
    }
    raw = raw.replace(/\s+/g, '');
    if (!raw || raw.length > Math.ceil((ICON_MAX_BYTES * 4) / 3) + 4) return '';
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) return '';
    let binary;
    try {
      binary = atob(raw);
    } catch (_) {
      return '';
    }
    if (!binary || binary.length > ICON_MAX_BYTES || binary.length < 8) return '';
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < sig.length; i += 1) {
      if (binary.charCodeAt(i) !== sig[i]) return '';
    }
    try {
      return btoa(binary);
    } catch (_) {
      return '';
    }
  }

  function roundRectPath(ctx, x, y, w, h, radius) {
    const r = Math.min(radius, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /** Draw the Aegisium gem emblem into a 2D canvas context, tinted by accent. */
  function drawEmblem(ctx, size, accent) {
    if (!ctx || !size) return;
    const s = size;
    const color = normalizeHex(accent) || PRESETS['Aegisium-matte'].vars['--accent'];
    const backdrop = '#0f1219';
    ctx.save();
    ctx.clearRect(0, 0, s, s);

    // Rounded dark tile so the icon stays readable on light and dark toolbars.
    roundRectPath(ctx, s * 0.03, s * 0.03, s * 0.94, s * 0.94, s * 0.24);
    ctx.fillStyle = backdrop;
    ctx.fill();
    ctx.lineWidth = Math.max(1, s * 0.055);
    ctx.strokeStyle = mix(color, backdrop, 0.62);
    ctx.stroke();

    const cx = s * 0.5;
    const cy = s * 0.5;
    const top = cy - s * 0.32;
    const bottom = cy + s * 0.32;
    const left = cx - s * 0.29;
    const right = cx + s * 0.29;

    // Main gem diamond in the theme accent.
    ctx.beginPath();
    ctx.moveTo(cx, top);
    ctx.lineTo(right, cy);
    ctx.lineTo(cx, bottom);
    ctx.lineTo(left, cy);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();

    // Upper-left highlight facet.
    ctx.beginPath();
    ctx.moveTo(cx, top);
    ctx.lineTo(left, cy);
    ctx.lineTo(cx, cy);
    ctx.closePath();
    ctx.fillStyle = mix(color, '#ffffff', 0.32);
    ctx.fill();

    // Lower-right shadow facet.
    ctx.beginPath();
    ctx.moveTo(cx, bottom);
    ctx.lineTo(right, cy);
    ctx.lineTo(cx, cy);
    ctx.closePath();
    ctx.fillStyle = mix(color, '#000000', 0.24);
    ctx.fill();

    // Inner cutout keeps the emblem recognizable at 16px.
    ctx.beginPath();
    ctx.moveTo(cx, cy - s * 0.15);
    ctx.lineTo(cx + s * 0.135, cy);
    ctx.lineTo(cx, cy + s * 0.15);
    ctx.lineTo(cx - s * 0.135, cy);
    ctx.closePath();
    ctx.fillStyle = backdrop;
    ctx.fill();
    ctx.restore();
  }

  /** Render the emblem to a PNG data URL using a DOM canvas. */
  function emblemDataUrl(size, accent) {
    if (typeof document === 'undefined' || !document.createElement) return '';
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    drawEmblem(ctx, size, accent);
    try {
      return canvas.toDataURL('image/png');
    } catch (_) {
      return '';
    }
  }

  /** Keep the page favicon in sync with the active theme/pack icon. */
  function updateFavicon(resolved, customIconBase64, doc = document) {
    if (!doc || !doc.head) return '';
    const theme = resolved && resolved.vars ? resolved : resolveTheme(resolved);
    const icon = normalizeIconBase64(customIconBase64);
    const href = icon
      ? `data:image/png;base64,${icon}`
      : emblemDataUrl(64, theme.vars['--accent']);
    if (!href) return '';
    let link = doc.getElementById('AegisiumFavicon');
    if (!link) {
      link = doc.querySelector('link[rel~="icon"]');
    }
    if (!link) {
      link = doc.createElement('link');
      link.rel = 'icon';
      doc.head.appendChild(link);
    }
    link.id = 'AegisiumFavicon';
    link.rel = 'icon';
    link.type = 'image/png';
    link.href = href;
    return href;
  }

  function storageAvailable() {
    return Boolean(globalThis.chrome && chrome.storage && chrome.storage.local);
  }

  async function loadTheme() {
    if (!storageAvailable()) return resolveTheme(DEFAULT_THEME);
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      return resolveTheme(stored && stored[STORAGE_KEY]);
    } catch (_) {
      return resolveTheme(DEFAULT_THEME);
    }
  }

  async function saveTheme(partial) {
    let current = DEFAULT_THEME;
    if (storageAvailable()) {
      try {
        const stored = await chrome.storage.local.get(STORAGE_KEY);
        current = normalizeTheme(stored && stored[STORAGE_KEY]);
      } catch (_) {
        // fall back to defaults
      }
    }
    const next = normalizeTheme({ ...current, ...(partial || {}) });
    const resolved = resolveTheme(next);
    if (storageAvailable()) {
      try {
        await chrome.storage.local.set({ [STORAGE_KEY]: { preset: next.preset, accent: next.accent, fontScale: next.fontScale } });
      } catch (_) {
        // storage may be unavailable in tests
      }
    }
    return resolved;
  }

  const listeners = new Set();
  let storageListenerAttached = false;

  function ensureStorageListener() {
    if (storageListenerAttached || !storageAvailable() || !chrome.storage.onChanged) return;
    storageListenerAttached = true;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes || !changes[STORAGE_KEY]) return;
      const resolved = resolveTheme(changes[STORAGE_KEY].newValue);
      for (const listener of Array.from(listeners)) {
        try {
          listener(resolved);
        } catch (_) {
          // keep other listeners alive
        }
      }
    });
  }

  function onChange(listener, options = {}) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    ensureStorageListener();
    if (options.immediate !== false) {
      loadTheme().then((theme) => {
        if (listeners.has(listener)) {
          try {
            listener(theme);
          } catch (_) {
            // ignore
          }
        }
      });
    }
    return () => listeners.delete(listener);
  }

  async function loadThemePack() {
    if (!storageAvailable()) return null;
    try {
      const stored = await chrome.storage.local.get(PACK_STORAGE_KEY);
      const pack = stored && stored[PACK_STORAGE_KEY];
      return pack && typeof pack === 'object' ? pack : null;
    } catch (_) {
      return null;
    }
  }

  async function initPageTheme(doc = document) {
    const theme = await loadTheme();
    applyTheme(theme, doc);
    const pack = await loadThemePack();
    updateFavicon(theme, pack && pack.customIconBase64, doc);
    onChange(async (next) => {
      applyTheme(next, doc);
      const latestPack = await loadThemePack();
      updateFavicon(next, latestPack && latestPack.customIconBase64, doc);
    }, { immediate: false });
    return theme;
  }

  globalThis.AegisiumTheme = Object.freeze({
    STORAGE_KEY,
    PACK_STORAGE_KEY,
    ICON_MAX_BYTES,
    DEFAULT_THEME,
    PRESETS,
    normalizeTheme,
    normalizeHex,
    normalizeIconBase64,
    drawEmblem,
    emblemDataUrl,
    updateFavicon,
    resolveTheme,
    load: loadTheme,
    loadPack: loadThemePack,
    save: saveTheme,
    apply: applyTheme,
    applyToHost: applyThemeToHost,
    cssVars: themeCssVars,
    onChange,
    initPageTheme,
  });
})();


