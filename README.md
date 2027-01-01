# Aegisium Browser

**Aegisium** is a lightweight, privacy-hardened Windows Chromium fork designed to close the everyday security, authentication, and data-portability gaps of de-Googled browsersâ€”without bloat, telemetry, or cloud lock-in.

Built atop [`ungoogled-chromium`](https://github.com) with native C++ engine patches and an integrated **Rust** cryptographic vault host (`aegisium-host.exe`), Aegisium keeps all sensitive credentials, 2FA secrets, and browser migration tools encrypted locally on your machine.

---

## Key Features

### 1. Native C++ Hardening & Clean Branding
* **Zero Google Telemetry:** Inherits `ungoogled-chromium`'s compile-time removal of background Google services, Safe Browsing pings, and tracking endpoints.
* **Engine-Level ClickFix & FileFix Guard:** Patches Blink's `ClipboardWriter` in C++ (`clipboard_writer.cc`) alongside page-level monitors to intercept and block malicious clipboard hijacks (`powershell`, `mshta`, `cmd.exe`, encoded payloads, and remote UNC paths) before they reach the Windows clipboard.
* **Built-In Component Architecture:** Integrates `aegisium_core` directly via Chromium's `ComponentLoader` and adds native **Aegisium Security & Vault** controls inside `chrome://settings`.

### 2. Local Rust Encrypted Vault (`aegisium-host.exe`)
* **Modern Memory-Safe Cryptography:** Derived with **Argon2id** (`64 MiB` memory cost, `3` iterations) and encrypted at rest using **ChaCha20-Poly1305** inside a local SQLite database.
* **Zero-Knowledge Memory Hygiene:** Master keys and decrypted secrets are wrapped in `Zeroizing` buffers and automatically wiped after a configurable inactivity timeout (default: `15 minutes`).
* **Offline 2FA (TOTP) & Passkeys:** Built-in 6-digit RFC 6238 TOTP code generator and local P-256 ECDSA Passkey supportâ€”no phone app or cloud account required.
* **Exact-Origin Autofill & Typosquat Protection:** Restricts credential filling strictly to exact HTTPS host matches and warns when visiting look-alike domains close to your saved logins.

### 3. Local Browser Migration & Web Compatibility
* **1-Click Offline Profile Importer:** Reads local bookmarks, search history, and exported `.csv` logins directly from **Mozilla Firefox**, **Google Chrome**, **Brave**, and **Microsoft Edge** on your PC with zero cloud uploads.
* **Web Compatibility User-Agent Switcher:** Switch HTTP `User-Agent` headers and Client Hints (`Sec-CH-UA`) between **Google Chrome**, **Mozilla Firefox**, **Microsoft Edge**, **Apple Safari**, and **Brave** for site compatibility testing.
* **Clean Start Page & Local Doodles:** Includes an uncluttered New Tab page with dynamic Most Visited shortcuts and offline calendar Doodles.

---

## Installation

### Option 1: Download Prebuilt Windows x64 Release (Recommended)
1. Open the [**Actions**](https://github.com) tab (or [**Releases**](https://github.com)) in this repository.
2. Select the latest completed **`Build Aegisium Browser (Windows x64)`** workflow run.
3. Under **Artifacts**, download **`Aegisium-Windows-x64.zip`**.
4. Extract the archive and run the **`Aegisium`** installer (or launch `Aegisium.exe` directly from the portable package).

### Option 2: Build in the Cloud via GitHub Actions
Because compiling Chromium from source requires significant disk space and RAM, this repository includes a self-contained GitHub Actions pipeline (`.github/workflows/build-aegisium.yml`):
1. Fork **`Goldihhh6969/Aegisium-browser`** on GitHub.
2. Navigate to **Actions** -> **`Build Aegisium Browser (Windows x64)`** -> **Run workflow**.
3. GitHub's Windows runner will automatically compile `rust-vault` (`aegisium-host.exe`), apply the C++ branding and Blink security patches, bundle `aegisium_core`, and publish the installer artifact.

---

## Repository Structure

```text
Aegisium-browser/
â”œâ”€â”€ .github/workflows/
â”‚   â””â”€â”€ build-aegisium.yml        # Automated Windows x64 cloud build pipeline
â”œâ”€â”€ branding/
â”‚   â””â”€â”€ aegisium.ico              # Application & installer icon resources
â”œâ”€â”€ builtin-ui/                   # Built-in component UI (Settings, Vault drawer, New Tab, Shields)
â”œâ”€â”€ rust-vault/                   # Rust native host (Argon2id, ChaCha20-Poly1305, TOTP, Migrator)
â””â”€â”€ scripts/
    â””â”€â”€ apply_aegisium_patches.py # Applies C++ branding, Blink clipboard guard & Settings patches
```

---


---

## Troubleshooting & Engineering Notes

Real-world Chromium quirks encountered and solved while building **Aegisium**:

* **Blank Default New Tab or `ERR_BLOCKED_BY_CLIENT` on Launch:** Chromium 159 blocks direct command-line or `startup_urls` navigation to `chrome-extension://.../newtab.html` (`ERR_BLOCKED_BY_CLIENT`), while opening `chrome://newtab` before unpacked/component extensions finish mounting can briefly show the stock page. **Fix:** Keep **On startup** set to *Open the new tab page* and handle `chrome.runtime.onStartup` in `background.js` to redirect any initial `chrome://newtab/*` tab via `chrome.tabs.update`.
* **Windows 11 Taskbar Icon Still Showing Default Chromium Emblem:** Setting an icon on a wrapper `.exe` only changes the shortcut icon; Chromium's `BrowserWindow` loads its runtime Taskbar and `Alt+Tab` icon from `IDR_MAINFRAME` inside `chrome.dll`. **Fix:** Stamp `aegisium.ico` directly onto both `chromite.exe` and `<version>\chrome.dll` using `rcedit-x64.exe` (or replace `chrome/app/theme/chromium/win/chromium.ico` before compiling).
* **Binary-Patching Compressed `.pak` Files Breaks Startup:** Chromium's `.pak` archive entries use a custom 8-byte Brotli framing header; recompressing entries with standard Brotli tools causes immediate exit on startup. **Fix:** Apply string rebrands at the `.grd` source level (`chromium_strings.grd` and `generated_resources.grd`) prior to compilation.
* **Microsoft Store (MSIX) Firefox Profile Detection:** Windows Store installs of Firefox store `places.sqlite` and `logins.json` inside `%LOCALAPPDATA%\Packages\Mozilla.Firefox_*\LocalCache\Roaming\Mozilla\Firefox\Profiles\` rather than `%APPDATA%\Mozilla\Firefox\Profiles\`. **Fix:** Scan both paths when importing local bookmarks and history.

## License

* Chromium source modifications and build scripts follow the **BSD 3-Clause License**.
* Original **Aegisium** Rust vault and component UI code are open-source under the **MIT License**.

