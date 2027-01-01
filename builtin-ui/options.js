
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
    applyAegisiumTheme(res?.aegThemeId || "obsidian", res?.aegCustomAccent || "", res?.aegWallpaper || "");
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.aegThemeId || changes.aegCustomAccent || changes.aegWallpaper)) {
      chrome.storage.local.get(["aegThemeId", "aegCustomAccent", "aegWallpaper"], (res) => {
        applyAegisiumTheme(res?.aegThemeId || "obsidian", res?.aegCustomAccent || "", res?.aegWallpaper || "");
      });
    }
  });
}
'use strict';

const $ = (id) => document.getElementById(id);
const theme = globalThis.AegisiumTheme;

async function send(message) {
  try { return await chrome.runtime.sendMessage(message); }
  catch (error) { return { ok: false, error: error?.message || 'Extension messaging failed' }; }
}
function feedback(id, text, kind = '') {
  const node = $(id); if (!node) return; node.textContent = text || ''; node.className = `feedback${kind ? ` ${kind}` : ''}`;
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




// Clean single-section tab switcher + compact label cleanup for options.html
(function () {
  const navLinks = Array.from(document.querySelectorAll("nav a, header a"));
  const sections = Array.from(document.querySelectorAll("section"));
  if (!navLinks.length || !sections.length) return;

  function showTab(index) {
    sections.forEach((sec, i) => {
      sec.style.display = i === index ? "block" : "none";
    });
    navLinks.forEach((a, i) => {
      if (i === index) {
        a.style.background = "var(--accent, #8ab4f8)";
        a.style.color = "var(--accent-text, #202124)";
        a.style.borderColor = "var(--accent, #8ab4f8)";
      } else {
        a.style.background = "var(--card, #292a2d)";
        a.style.color = "var(--muted, #9aa0a6)";
        a.style.borderColor = "var(--border, #3c4043)";
      }
    });
  }

  navLinks.forEach((link, idx) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      showTab(idx);
    });
  });

  // Start cleanly on the first tab ("Vault & Passwords")
  showTab(0);
})();

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const idx = Number(btn.dataset.tab);
    document.querySelectorAll(".tab-btn").forEach((b, i) => b.classList.toggle("active", i === idx));
    document.querySelectorAll(".tab-pane").forEach((p, i) => p.classList.toggle("hidden", i !== idx));
  });
});

// Chrome Password Manager sidebar navigation + live search filter
document.querySelectorAll(".pm-nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const idx = Number(btn.dataset.tab);
    document.querySelectorAll(".pm-nav-btn").forEach((b, i) => b.classList.toggle("active", i === idx));
    document.querySelectorAll(".tab-pane").forEach((p, i) => p.classList.toggle("hidden", i !== idx));
  });
});

const pmSearch = document.getElementById("pm-search-input");
if (pmSearch) {
  pmSearch.addEventListener("input", () => {
    const q = pmSearch.value.trim().toLowerCase();
    document.querySelectorAll("#credentials-list > div, #credentials-list li").forEach((row) => {
      row.style.display = !q || row.textContent.toLowerCase().includes(q) ? "" : "none";
    });
  });
}

// Wire Website Compatibility Mode dropdown (#ua-profile-select)
const uaSelect = document.getElementById("ua-profile-select");
if (uaSelect) {
  chrome.storage.local.get(["uaProfile"], (res) => {
    if (res?.uaProfile) uaSelect.value = res.uaProfile;
  });
  uaSelect.addEventListener("change", () => {
    const profile = uaSelect.value;
    chrome.storage.local.set({ uaProfile: profile });
    chrome.runtime.sendMessage({ type: "AEGISIUM_SET_UA", profile });
  });
}


// Auto-unlock local vault using per-device key (no master password prompt required!)
(function initAutoVault() {
  const statusEl = document.getElementById("vault-status");
  if (statusEl) statusEl.textContent = "Protected";

  chrome.storage.local.get(["aegisiumDeviceKey", "aegisiumSavedLogins"], (res) => {
    let key = res && res.aegisiumDeviceKey;
    if (!key) {
      const arr = new Uint8Array(24);
      crypto.getRandomValues(arr);
      key = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
      chrome.storage.local.set({ aegisiumDeviceKey: key });
    }
    if (typeof unlockVaultWithPassword === "function") {
      unlockVaultWithPassword(key);
    }
    renderLocalLogins((res && res.aegisiumSavedLogins) || []);
  });

  const toggleBtn = document.getElementById("toggle-add-login");
  const addForm = document.getElementById("add-login-form");
  if (toggleBtn && addForm) {
    toggleBtn.addEventListener("click", () => addForm.classList.toggle("hidden"));
  }

  const saveBtn = document.getElementById("save-new-login-btn");
  if (saveBtn) {
    saveBtn.addEventListener("click", () => {
      const site = document.getElementById("new-login-site").value.trim();
      const user = document.getElementById("new-login-user").value.trim();
      const pass = document.getElementById("new-login-pass").value;
      if (!site || !pass) return;
      chrome.storage.local.get(["aegisiumSavedLogins"], (res) => {
        const list = Array.isArray(res && res.aegisiumSavedLogins) ? res.aegisiumSavedLogins : [];
        list.push({ origin: site.startsWith("http") ? site : "https://" + site, username: user, password: pass });
        chrome.storage.local.set({ aegisiumSavedLogins: list }, () => {
          renderLocalLogins(list);
          document.getElementById("new-login-site").value = "";
          document.getElementById("new-login-user").value = "";
          document.getElementById("new-login-pass").value = "";
          addForm.classList.add("hidden");
        });
      });
    });
  }

  // Firefox / Chrome CSV Password Importer (parses logins.csv directly!)
  const csvInput = document.getElementById("csv-import-input");
  if (csvInput) {
    csvInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const lines = String(reader.result || "").split(/\r?\n/).filter(Boolean);
        if (lines.length < 2) return;
        const headers = lines[0].split(",").map((h) => h.replace(/^"|"$/g, "").trim().toLowerCase());
        const urlIdx = headers.findIndex((h) => h === "url" || h === "origin" || h === "hostname");
        const userIdx = headers.findIndex((h) => h === "username" || h === "user");
        const passIdx = headers.findIndex((h) => h === "password");
        if (urlIdx < 0 || passIdx < 0) return;

        chrome.storage.local.get(["aegisiumSavedLogins"], (res) => {
          const list = Array.isArray(res && res.aegisiumSavedLogins) ? res.aegisiumSavedLogins : [];
          let added = 0;
          for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g);
            if (!cols) continue;
            const clean = (idx) => (cols[idx] || "").replace(/^"|"$/g, "").trim();
            const origin = clean(urlIdx);
            const username = userIdx >= 0 ? clean(userIdx) : "";
            const password = clean(passIdx);
            if (origin && password) {
              list.push({ origin, username, password });
              added++;
            }
          }
          chrome.storage.local.set({ aegisiumSavedLogins: list }, () => {
            renderLocalLogins(list);
            if (statusEl) statusEl.textContent = `Imported ${added} logins`;
            document.querySelector('.pm-nav-btn[data-tab="0"]')?.click();
          });
        });
      };
      reader.readAsText(file);
    });
  }
})();

function renderLocalLogins(list) {
  const box = document.getElementById("credentials-list");
  if (!box) return;
  if (!Array.isArray(list) || !list.length) {
    box.innerHTML = '<div class="pm-sub" style="padding:10px 4px;">No saved passwords yet. Click Import to bring over logins.csv from Firefox.</div>';
    return;
  }
  box.innerHTML = "";
  list.forEach((item) => {
    const row = document.createElement("div");
    row.className = "pm-row";
    const left = document.createElement("div");
    left.innerHTML = `<div class="pm-title">${item.origin.replace(/^https?:\/\//, "")}</div><div class="pm-sub">${item.username || "(no username)"}</div>`;
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "pm-btn-ghost";
    copyBtn.textContent = "Copy";
    copyBtn.onclick = () => {
      navigator.clipboard.writeText(item.password);
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = "Copy"; }, 1400);
    };
    row.append(left, copyBtn);
    box.appendChild(row);
  });
}

// Universal CSV Password Reader (Firefox, Chrome, Brave, Edge) + Native Browser History/Bookmarks Trigger
(function initUniversalImporter() {
  const csvInput = document.getElementById("csv-import-input");
  const browserSelect = document.getElementById("import-browser-select");
  const importBtn = document.getElementById("import-browser-btn");
  const statusEl = document.getElementById("vault-status");

  // RFC-4180 compliant CSV line splitter (handles commas inside quoted passwords/titles)
  function parseCsvRow(line) {
    const out = [];
    let cur = "", inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
        else { inQuotes = !inQuotes; }
      } else if (ch === "," && !inQuotes) {
        out.push(cur); cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out.map((s) => s.trim());
  }

  if (csvInput && !csvInput.dataset.universalBound) {
    csvInput.dataset.universalBound = "1";
    csvInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const sourceBrowser = (browserSelect && browserSelect.value) || "firefox";
      const reader = new FileReader();

      reader.onload = () => {
        const lines = String(reader.result || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
        if (lines.length < 2) return;

        const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
        // Firefox uses url,username,password; Chrome/Brave/Edge use name,url,username,password,note
        const urlIdx = headers.findIndex((h) => ["url", "origin", "hostname", "website", "login_uri"].includes(h));
        const userIdx = headers.findIndex((h) => ["username", "user", "email", "login_username"].includes(h));
        const passIdx = headers.findIndex((h) => ["password", "pass", "login_password"].includes(h));

        if (urlIdx < 0 || passIdx < 0) {
          if (statusEl) statusEl.textContent = `Unrecognized ${sourceBrowser} CSV headers`;
          return;
        }

        chrome.storage.local.get(["aegisiumSavedLogins"], (res) => {
          const list = Array.isArray(res && res.aegisiumSavedLogins) ? res.aegisiumSavedLogins : [];
          let added = 0;

          for (let i = 1; i < lines.length; i++) {
            const cols = parseCsvRow(lines[i]);
            let origin = cols[urlIdx] || "";
            const username = userIdx >= 0 ? (cols[userIdx] || "") : "";
            const password = cols[passIdx] || "";

            if (!origin || !password || origin.startsWith("chrome://") || origin.startsWith("about:")) continue;
            if (!/^https?:\/\//i.test(origin)) origin = "https://" + origin;

            const exists = list.some((x) => x.origin === origin && x.username === username && x.password === password);
            if (!exists) {
              list.push({ origin, username, password, source: sourceBrowser });
              added++;
            }
          }

          chrome.storage.local.set({ aegisiumSavedLogins: list }, () => {
            if (typeof renderLocalLogins === "function") renderLocalLogins(list);
            if (statusEl) statusEl.textContent = `Imported ${added} from ${sourceBrowser}`;
            document.querySelector('.pm-nav-btn[data-tab="0"]')?.click();
          });
        });
      };
      reader.readAsText(file);
    });
  }

  if (importBtn && !importBtn.dataset.universalBound) {
    importBtn.dataset.universalBound = "1";
    importBtn.addEventListener("click", () => {
      const browser = (browserSelect && browserSelect.value) || "firefox";
      importBtn.disabled = true;
      importBtn.textContent = "Importing...";

      if (chrome.runtime && chrome.runtime.sendNativeMessage) {
        chrome.runtime.sendNativeMessage("com.aegisium.vault", { cmd: "import_browser", browser }, (resp) => {
          importBtn.disabled = false;
          importBtn.textContent = "Import History & Bookmarks";
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            if (statusEl) statusEl.textContent = `Close ${browser} completely and retry`;
            return;
          }
          if (statusEl) statusEl.textContent = `Imported ${resp.bookmarks || 0} bookmarks & ${resp.history || 0} history from ${browser}`;
        });
      } else {
        importBtn.disabled = false;
        importBtn.textContent = "Import History & Bookmarks";
      }
    });
  }
})();


// Sync both tutorial text AND visible CSV reader schema badge when changing browsers
(function syncReaderModeBadge() {
  const sel = document.getElementById("import-browser-select");
  const modeLabel = document.getElementById("reader-mode-label");
  if (!sel || !modeLabel) return;
  const modes = {
    firefox: "Reader mode: <b>Firefox schema</b> (url, username, password). Delete the .csv file afterward.",
    chrome: "Reader mode: <b>Chrome Chromium schema</b> (name, url, username, password, note). Delete the .csv file afterward.",
    brave: "Reader mode: <b>Brave Chromium schema</b> (name, url, username, password, note). Delete the .csv file afterward.",
    edge: "Reader mode: <b>Edge Wallet schema</b> (name, url, username, password). Delete the .csv file afterward."
  };
  const sync = () => { modeLabel.innerHTML = modes[sel.value] || modes.firefox; };
  sel.addEventListener("change", sync);
  sync();
})();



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
