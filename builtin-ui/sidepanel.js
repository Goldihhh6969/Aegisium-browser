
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
const navBtns = document.querySelectorAll(".ff-icon-btn");
const panels = {
  bookmarks: document.getElementById("panel-bookmarks"),
  history: document.getElementById("panel-history"),
  tabs: document.getElementById("panel-tabs"),
  passwords: document.getElementById("panel-passwords")
};

function switchPanel(name) {
  navBtns.forEach((b) => b.classList.toggle("active", b.dataset.panel === name));
  Object.entries(panels).forEach(([k, el]) => el.classList.toggle("hidden", k !== name));
  if (name === "bookmarks") loadBookmarks();
  if (name === "history") loadHistory("");
  if (name === "tabs") loadOpenTabs();
}

navBtns.forEach((btn) => btn.addEventListener("click", () => switchPanel(btn.dataset.panel)));

let allBookmarks = [];
function flattenBookmarks(nodes) {
  for (const n of nodes) {
    if (n.url) allBookmarks.push(n);
    if (n.children) flattenBookmarks(n.children);
  }
}
function renderBookmarks(filter = "") {
  const box = document.getElementById("bm-items");
  box.innerHTML = "";
  const q = filter.toLowerCase();
  allBookmarks.filter((b) => !q || (b.title + " " + b.url).toLowerCase().includes(q)).slice(0, 120).forEach((b) => {
    const row = document.createElement("div");
    row.className = "ff-item";
    row.innerHTML = `<div class="ff-item-text"><div class="ff-item-title">${b.title || b.url}</div><div class="ff-item-url">${b.url}</div></div>`;
    row.onclick = () => chrome.tabs.create({ url: b.url });
    box.appendChild(row);
  });
}
function loadBookmarks() {
  if (!chrome.bookmarks) return;
  chrome.bookmarks.getTree((tree) => {
    allBookmarks = [];
    flattenBookmarks(tree || []);
    renderBookmarks(document.getElementById("bm-search").value);
  });
}
document.getElementById("bm-search").addEventListener("input", (e) => renderBookmarks(e.target.value));

function loadHistory(q) {
  if (!chrome.history) return;
  chrome.history.search({ text: q || "", maxResults: 80 }, (items) => {
    const box = document.getElementById("hist-items");
    box.innerHTML = "";
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      box.innerHTML = '<div class="ff-item-url" style="padding:12px 6px;line-height:1.5;">No search history yet. Visit sites or click the Key icon &rarr; <b>Import</b> to bring over your Firefox or Chrome history.</div>';
      return;
    }
    list.forEach((h) => {
      const row = document.createElement("div");
      row.className = "ff-item";
      row.innerHTML = `<div class="ff-item-text"><div class="ff-item-title">${h.title || h.url}</div><div class="ff-item-url">${h.url}</div></div>`;
      row.onclick = () => chrome.tabs.create({ url: h.url });
      box.appendChild(row);
    });
  });
}
document.getElementById("hist-search").addEventListener("input", (e) => loadHistory(e.target.value));

function loadOpenTabs() {
  chrome.tabs.query({ currentWindow: true }, (tabs) => {
    const box = document.getElementById("tabs-items");
    box.innerHTML = "";
    const list = Array.isArray(tabs) ? tabs : [];
    list.forEach((t) => {
      const row = document.createElement("div");
      row.className = "ff-item";
      const info = document.createElement("div");
      info.className = "ff-item-text";
      info.innerHTML = `<div class="ff-item-title">${t.title || "New Tab"}</div><div class="ff-item-url">${t.url || ""}</div>`;
      info.onclick = () => chrome.tabs.update(t.id, { active: true });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ff-close-tab";
      closeBtn.textContent = "×";
      closeBtn.onclick = (e) => { e.stopPropagation(); chrome.tabs.remove(t.id, loadOpenTabs); };

      row.append(info, closeBtn);
      box.appendChild(row);
    });
  });
}

// Start straight on Bookmarks
loadBookmarks();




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
