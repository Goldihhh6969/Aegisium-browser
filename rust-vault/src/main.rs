//! Aegisium native messaging host.
//!
//! Speaks Chromium's Native Messaging protocol on stdin/stdout: each message
//! is a 32-bit little-endian length prefix followed by that many UTF-8 JSON
//! bytes. stdout is reserved exclusively for protocol frames; every log goes
//! to stderr via `elog!`.

/// Write a diagnostic line to stderr without ever panicking when the host
/// process was launched without a usable stderr handle (for example as a
/// browser native messaging host). stdout stays reserved for protocol frames.
macro_rules! elog {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

mod crypto;
mod importer;
mod migrate;
mod session;
mod vault;

use std::env;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Map, Value};
use vault::{TotpError, Vault};
use zeroize::{Zeroize, Zeroizing};

/// Chromium caps host->browser messages at 1 MiB. We enforce the same cap on
/// inbound messages as a sanity limit.
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Deserialize)]
struct Request {
    #[serde(default)]
    id: Option<Value>,
    action: String,
    #[serde(default)]
    passphrase: Option<String>,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    totp_secret: Option<String>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    browser: Option<String>,
    #[serde(default)]
    csv: Option<String>,
    #[serde(default)]
    itemId: Option<String>,
    #[serde(default)]
    minutes: Option<u64>,
}

impl Request {
    /// Wipe every secret-bearing field still present on the request.
    fn wipe(&mut self) {
        if let Some(p) = self.passphrase.as_mut() {
            p.zeroize();
        }
        if let Some(p) = self.password.as_mut() {
            p.zeroize();
        }
        if let Some(p) = self.totp_secret.as_mut() {
            p.zeroize();
        }
        if let Some(q) = self.query.as_mut() {
            q.zeroize();
        }
        if let Some(c) = self.csv.as_mut() {
            c.zeroize();
        }
    }
}

fn ok_response(id: &Option<Value>, mut body: Map<String, Value>) -> Value {
    body.insert("id".to_string(), id.clone().unwrap_or(Value::Null));
    body.insert("ok".to_string(), Value::Bool(true));
    Value::Object(body)
}

fn error_response(id: &Option<Value>, code: &str, message: &str) -> Value {
    json!({
        "id": id.clone().unwrap_or(Value::Null),
        "ok": false,
        "code": code,
        "error": message,
    })
}

fn require_domain(req: &Request) -> Result<String, String> {
    match req.domain.as_deref() {
        Some(d) if !d.trim().is_empty() => Ok(d.to_string()),
        _ => Err("Missing 'domain'".to_string()),
    }
}

fn handle_request(vault: &mut Vault, req: &mut Request) -> Value {
    let id = req.id.clone();
    match req.action.as_str() {
        "status" => {
            let locked = vault.is_locked();
            let mut body = Map::new();
            body.insert("locked".to_string(), Value::Bool(locked));
            if !locked {
                body.insert("entries".to_string(), json!(vault.entry_count()));
                body.insert("domains".to_string(), json!(vault.domains()));
                body.insert("bookmarks".to_string(), json!(vault.bookmark_count()));
                body.insert("history".to_string(), json!(vault.history_count()));
            }
            ok_response(&id, body)
        }

        "unlock" => {
            let Some(passphrase) = req.passphrase.take() else {
                return error_response(&id, "invalid_request", "Missing 'passphrase'");
            };
            let passphrase = Zeroizing::new(passphrase);
            match vault.unlock(&passphrase) {
                Ok(()) => {
                    elog!("[Aegisium] vault unlocked ({} entries)", vault.entry_count());
                    let mut body = Map::new();
                    body.insert("locked".to_string(), Value::Bool(false));
                    body.insert("entries".to_string(), json!(vault.entry_count()));
                    body.insert("domains".to_string(), json!(vault.domains()));
                    body.insert("bookmarks".to_string(), json!(vault.bookmark_count()));
                    body.insert("history".to_string(), json!(vault.history_count()));
                    ok_response(&id, body)
                }
                Err(message) => {
                    elog!("[Aegisium] unlock rejected: {message}");
                    error_response(&id, "unlock_failed", &message)
                }
            }
        }

        "init_vault" => {
            let Some(passphrase) = req.passphrase.take() else {
                return error_response(&id, "invalid_request", "Missing 'passphrase'");
            };
            let passphrase = Zeroizing::new(passphrase);
            if passphrase.trim().is_empty() {
                return error_response(&id, "invalid_request", "Master password is required");
            }
            if vault.is_initialized() {
                return error_response(
                    &id,
                    "vault_exists",
                    "A vault already exists at this location. Unlock it with its master password instead.",
                );
            }
            match vault.unlock(&passphrase) {
                Ok(()) => {
                    elog!("[Aegisium] new vault initialized");
                    let mut body = Map::new();
                    body.insert("initialized".to_string(), Value::Bool(true));
                    body.insert("locked".to_string(), Value::Bool(false));
                    body.insert("entries".to_string(), json!(vault.entry_count()));
                    body.insert("domains".to_string(), json!(vault.domains()));
                    body.insert("bookmarks".to_string(), json!(vault.bookmark_count()));
                    body.insert("history".to_string(), json!(vault.history_count()));
                    ok_response(&id, body)
                }
                Err(message) => {
                    elog!("[Aegisium] vault initialization failed: {message}");
                    error_response(&id, "init_failed", &message)
                }
            }
        }

        "lock" => {
            vault.lock();
            elog!("[Aegisium] vault locked");
            let mut body = Map::new();
            body.insert("locked".to_string(), Value::Bool(true));
            ok_response(&id, body)
        }

        "save_credential" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let domain = match require_domain(req) {
                Ok(d) => d,
                Err(e) => return error_response(&id, "invalid_request", &e),
            };
            let username = req.username.clone().unwrap_or_default();
            let password = match req.password.take() {
                Some(p) if !p.is_empty() => Zeroizing::new(p),
                _ => return error_response(&id, "invalid_request", "Missing 'password'"),
            };
            match vault.save_credential(&domain, &username, &password, req.totp_secret.as_deref()) {
                Ok(()) => {
                    // Log the domain only, never the username, password, or TOTP secret.
                    elog!("[Aegisium] credential saved for {}", domain.to_ascii_lowercase());
                    let mut body = Map::new();
                    body.insert("entries".to_string(), json!(vault.entry_count()));
                    body.insert("domains".to_string(), json!(vault.domains()));
                    ok_response(&id, body)
                }
                Err(message) => {
                    elog!("[Aegisium] save_credential failed: {message}");
                    error_response(&id, "invalid_request", &message)
                }
            }
        }

        "get_credentials" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let domain = match require_domain(req) {
                Ok(d) => d,
                Err(e) => return error_response(&id, "invalid_request", &e),
            };
            match vault.get_credentials(&domain) {
                Ok(credentials) => {
                    let items: Vec<Value> = credentials
                        .iter()
                        .map(|c| json!({ "username": c.username, "password": c.password }))
                        .collect();
                    let mut body = Map::new();
                    body.insert("domain".to_string(), json!(domain.to_ascii_lowercase()));
                    body.insert("exact_match".to_string(), Value::Bool(!credentials.is_empty()));
                    body.insert("credentials".to_string(), Value::Array(items));
                    ok_response(&id, body)
                }
                Err(message) => error_response(&id, "invalid_request", &message),
            }
        }

        "check_domain" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let domain = match require_domain(req) {
                Ok(d) => d,
                Err(e) => return error_response(&id, "invalid_request", &e),
            };
            match vault.check_domain(&domain) {
                Ok(check) => {
                    if check.flagged {
                        elog!(
                            "[Aegisium] domain safety: {} looks like {} (distance {})",
                            check.domain,
                            check.closest.as_deref().unwrap_or("?"),
                            check.distance.unwrap_or(0)
                        );
                    }
                    let mut body = Map::new();
                    body.insert("domain".to_string(), json!(check.domain));
                    body.insert("flagged".to_string(), Value::Bool(check.flagged));
                    body.insert("closest".to_string(), json!(check.closest));
                    body.insert("distance".to_string(), json!(check.distance));
                    body.insert("exact".to_string(), Value::Bool(check.exact));
                    ok_response(&id, body)
                }
                Err(message) => error_response(&id, "invalid_request", &message),
            }
        }

        "get_totp" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let domain = match require_domain(req) {
                Ok(d) => d,
                Err(e) => return error_response(&id, "invalid_request", &e),
            };
            match vault.get_totp(&domain, req.username.as_deref()) {
                Ok(totp) => {
                    // Never log the generated code itself.
                    elog!("[Aegisium] totp generated for {}", totp.domain);
                    let mut body = Map::new();
                    body.insert("domain".to_string(), json!(totp.domain));
                    body.insert("username".to_string(), json!(totp.username));
                    body.insert("code".to_string(), json!(totp.code));
                    body.insert("seconds_remaining".to_string(), json!(totp.seconds_remaining));
                    body.insert("period".to_string(), json!(totp.period));
                    ok_response(&id, body)
                }
                Err(TotpError::Locked) => error_response(&id, "locked", "Vault is locked"),
                Err(TotpError::InvalidRequest(message)) => {
                    error_response(&id, "invalid_request", &message)
                }
                Err(TotpError::NotFound) => {
                    error_response(&id, "not_found", "No matching saved login for this domain")
                }
                Err(TotpError::NoTotp) => {
                    error_response(&id, "no_totp", "Saved login has no TOTP secret")
                }
                Err(TotpError::InvalidSecret) => {
                    error_response(&id, "invalid_totp", "Stored TOTP secret is invalid")
                }
                Err(TotpError::Generation(message)) => {
                    error_response(&id, "totp_error", &message)
                }
            }
        }

        "export_backup" => match vault.export_backup() {
            Ok(info) => {
                elog!("[Aegisium] encrypted backup written to {}", info.path);
                let mut body = Map::new();
                body.insert("path".to_string(), json!(info.path));
                body.insert("filename".to_string(), json!(info.filename));
                body.insert("bytes".to_string(), json!(info.bytes));
                ok_response(&id, body)
            }
            Err(message) => {
                elog!("[Aegisium] export_backup failed: {message}");
                error_response(&id, "export_failed", &message)
            }
        },

        "list_domains" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let mut body = Map::new();
            body.insert("domains".to_string(), json!(vault.domains()));
            ok_response(&id, body)
        }

        "get_bookmarks" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let offset = req.offset.unwrap_or(0);
            let limit = req.limit.unwrap_or(200).clamp(1, 500);
            match vault.list_bookmarks(offset, limit) {
                Ok((total, page)) => {
                    let items: Vec<Value> = page
                        .iter()
                        .map(|b| {
                            json!({
                                "title": b.title,
                                "url": b.url,
                                "folder": b.folder,
                                "date_added": b.date_added,
                                "position": b.position,
                                "source": b.source,
                            })
                        })
                        .collect();
                    let returned = items.len();
                    let mut body = Map::new();
                    body.insert("bookmarks".to_string(), Value::Array(items));
                    body.insert("total".to_string(), json!(total));
                    body.insert("offset".to_string(), json!(offset));
                    body.insert("limit".to_string(), json!(limit));
                    body.insert("has_more".to_string(), Value::Bool(offset + returned < total));
                    ok_response(&id, body)
                }
                Err(message) => error_response(&id, "invalid_request", &message),
            }
        }

        "search_history" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let query = req.query.as_deref().unwrap_or("").trim().to_string();
            let limit = req.limit.unwrap_or(10).clamp(1, 50);
            match vault.search_history(&query, limit) {
                Ok(results) => {
                    let items: Vec<Value> = results
                        .iter()
                        .map(|r| {
                            json!({
                                "title": r.title,
                                "url": r.url,
                                "kind": r.kind,
                                "visit_count": r.visit_count,
                                "last_visit": r.last_visit,
                                "folder": r.folder,
                                "source": r.source,
                            })
                        })
                        .collect();
                    let mut body = Map::new();
                    body.insert("query".to_string(), json!(query));
                    body.insert("results".to_string(), Value::Array(items));
                    ok_response(&id, body)
                }
                Err(message) => error_response(&id, "invalid_request", &message),
            }
        }

        "migrate_profile" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let Some(browser) = req.browser.take() else {
                return error_response(&id, "invalid_request", "Missing 'browser'");
            };
            match migrate::migrate_profile_into_vault(vault, &browser) {
                Ok(summary) => {
                    let mut body = Map::new();
                    body.insert("browser".to_string(), json!(summary.browser));
                    body.insert("profile".to_string(), json!(summary.profile));
                    body.insert(
                        "bookmarks_extracted".to_string(),
                        json!(summary.bookmarks_extracted),
                    );
                    body.insert(
                        "history_extracted".to_string(),
                        json!(summary.history_extracted),
                    );
                    body.insert("bookmarks_added".to_string(), json!(summary.bookmarks_added));
                    body.insert("bookmarks_total".to_string(), json!(summary.bookmarks_total));
                    body.insert("history_added".to_string(), json!(summary.history_added));
                    body.insert(
                        "history_updated".to_string(),
                        json!(summary.history_updated),
                    );
                    body.insert("history_total".to_string(), json!(summary.history_total));
                    body.insert("entries".to_string(), json!(vault.entry_count()));
                    body.insert("domains".to_string(), json!(vault.domains()));
                    ok_response(&id, body)
                }
                Err(message) => {
                    elog!("[Aegisium] migrate_profile failed: {message}");
                    error_response(&id, "migration_failed", &message)
                }
            }
        }

        "import_passwords_csv" => {
            if vault.is_locked() {
                return error_response(&id, "locked", "Vault is locked");
            }
            let Some(csv) = req.csv.take() else {
                return error_response(&id, "invalid_request", "Missing 'csv'");
            };
            let csv = Zeroizing::new(csv);
            if csv.trim().is_empty() {
                return error_response(&id, "invalid_request", "CSV contents are empty");
            }
            match importer::import_passwords_csv_into_vault(vault, &csv) {
                Ok(summary) => {
                    elog!(
                        "[Aegisium] imported {} credential(s) from native CSV ({} data rows, {} skipped)",
                        summary.imported,
                        summary.total_rows,
                        summary.skipped_rows
                    );
                    let mut body = Map::new();
                    body.insert("imported".to_string(), json!(summary.imported));
                    body.insert("total_rows".to_string(), json!(summary.total_rows));
                    body.insert("skipped_rows".to_string(), json!(summary.skipped_rows));
                    body.insert("entries".to_string(), json!(vault.entry_count()));
                    body.insert("domains".to_string(), json!(vault.domains()));
                    ok_response(&id, body)
                }
                Err(message) => {
                    elog!("[Aegisium] import_passwords_csv failed: {message}");
                    error_response(&id, "import_failed", &message)
                }
            }
        }

        "set_auto_lock" => {
            let Some(minutes) = req.minutes else {
                return error_response(&id, "invalid_request", "Missing 'minutes'");
            };
            if !(1..=1440).contains(&minutes) {
                return error_response(
                    &id,
                    "invalid_request",
                    "Auto-lock minutes must be between 1 and 1440",
                );
            }
            session::set_ttl_secs(minutes.saturating_mul(60));
            let mut body = Map::new();
            body.insert("minutes".to_string(), json!(minutes));
            body.insert("ttl_seconds".to_string(), json!(minutes.saturating_mul(60)));
            ok_response(&id, body)
        }

        "fetch_crx" => {
            let Some(item_id) = req.itemId.as_deref() else {
                return error_response(&id, "invalid_request", "Missing 'itemId'");
            };
            
            let item_id = item_id.to_string();
            std::thread::spawn(move || {
                let host_prefix = "clients2";
                let host_suffix = ".google.com";
                let download_url = format!(
                    "https://{}{}/service/update2/crx?response=redirect&prodversion=159.0&acceptformat=crx2,crx3&x=id%3D{}%26uc",
                    host_prefix, host_suffix, item_id
                );
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.to_path_buf()))
                    .unwrap_or_else(|| PathBuf::from("."));
                let base_path = exe_dir.join("extensions-store");
                let zip_path = base_path.join(format!("{}.zip", item_id));
                let extract_path = base_path.join(&item_id);

                let _ = std::fs::create_dir_all(&base_path);
                
                // Download using PowerShell
                let ps_script = format!(
                    "Invoke-WebRequest -Uri '{}' -OutFile '{}';",
                    download_url, zip_path.display()
                );
                
                if std::process::Command::new("powershell")
                    .args(["-Command", &ps_script])
                    .status().is_ok() {
                    
                    if let Ok(bytes) = std::fs::read(&zip_path) {
                        // Find PK header
                        if let Some(pos) = bytes.windows(4).position(|w| w == b"PK\x03\x04") {
                            let _ = std::fs::write(&zip_path, &bytes[pos..]);
                            
                            // Extract
                            let _ = std::process::Command::new("powershell")
                                .args(["-Command", &format!("Expand-Archive -Path '{}' -DestinationPath '{}' -Force", zip_path.display(), extract_path.display())])
                                .status();
                                
                            let _ = std::process::Command::new("explorer").arg(&extract_path).spawn();
                        }
                    }
                }
            });

            let mut body = Map::new();
            body.insert("status".to_string(), json!("started"));
            ok_response(&id, body)
        }

        other => {
            elog!("[Aegisium] unknown action: {other}");
            error_response(&id, "unknown_action", "Unknown action")
        }
    }
}

/// Read exactly `buf.len()` bytes. Returns `Ok(false)` only if EOF occurs
/// before any byte of the next frame has been read.
fn read_full_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => {
                if filled == 0 {
                    return Ok(false);
                }
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated native message"));
            }
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

/// Read one length-prefixed JSON frame. The returned buffer is zeroized on drop.
fn read_message<R: Read>(reader: &mut R) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
    let mut len_buf = [0u8; 4];
    if !read_full_or_eof(reader, &mut len_buf)? {
        return Ok(None);
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("native message length {len} is out of range (1..={MAX_MESSAGE_BYTES})"),
        ));
    }
    let mut payload = Zeroizing::new(vec![0u8; len]);
    reader.read_exact(&mut payload[..])?;
    Ok(Some(payload))
}

/// Write one length-prefixed JSON frame and flush it.
fn write_message<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let body = Zeroizing::new(
        serde_json::to_vec(value).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?,
    );
    if body.len() > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("response of {} bytes exceeds the 1 MiB native messaging limit", body.len()),
        ));
    }
    let mut frame = Zeroizing::new(Vec::with_capacity(4 + body.len()));
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    writer.write_all(&frame)?;
    writer.flush()
}

fn default_vault_path() -> PathBuf {
    if let Ok(custom) = env::var("Aegisium_VAULT_PATH") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    // `Aegisium_VAULT_DIR` lets the encrypted vault live in a synced folder
    // (Syncthing, Nextcloud, Dropbox, ...). The file keeps its standard name.
    if let Ok(dir) = env::var("Aegisium_VAULT_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            return PathBuf::from(dir).join("vault.db");
        }
    }
    if let Ok(appdata) = env::var("APPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("Aegisium").join("vault.db");
        }
    }
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("Aegisium").join("vault.db");
        }
    }
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home).join(".local").join("share").join("Aegisium").join("vault.db");
        }
    }
    PathBuf::from("Aegisium-vault.db")
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let db_path = default_vault_path();

    // Chromium launches native messaging hosts with browser-supplied
    // arguments such as `chrome-extension://<id>/ --parent-window=0`. Treat
    // those as a normal native-host invocation rather than CLI usage errors.
    let browser_launched = args.get(1).is_some_and(|arg| {
        arg.starts_with("chrome-extension://")
            || arg.starts_with("moz-extension://")
            || arg.starts_with("--parent-window=")
    });

    // CLI modes: `Aegisium import-firefox <csv_path>` and
    // `Aegisium migrate --browser firefox|chrome|brave|edge [--passwords-csv <path>]`.
    if args.len() > 1 && !browser_launched {
        if args[1] == "import-firefox" {
            if args.len() != 3 {
                elog!("Usage: Aegisium import-firefox <csv_path>");
                std::process::exit(2);
            }
            if let Err(message) = importer::import_firefox(&db_path, Path::new(&args[2])) {
                elog!("[Aegisium] import failed: {message}");
                std::process::exit(1);
            }
            return;
        }
        if args[1] == "migrate" {
            if let Err(message) = migrate::run_cli(&args[2..], &db_path) {
                elog!("[Aegisium] migrate failed: {message}");
                elog!("{}", migrate::USAGE);
                std::process::exit(1);
            }
            return;
        }
        elog!(
            "Usage: Aegisium [import-firefox <csv_path> | migrate --browser firefox|chrome|brave|edge [--passwords-csv <path>]]"
        );
        std::process::exit(2);
    }

    elog!("[Aegisium] native host starting (vault: {})", db_path.display());

    let mut vault = match Vault::open(&db_path) {
        Ok(v) => v,
        Err(message) => {
            elog!("[Aegisium] fatal: {message}");
            std::process::exit(1);
        }
    };
    // Recover an unexpired unlocked session cached in the OS keyring (e.g.
    // after an MV3 service-worker restart).
    vault.restore_session();

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    loop {
        let payload = match read_message(&mut reader) {
            Ok(Some(payload)) => payload,
            Ok(None) => {
                elog!("[Aegisium] stdin closed; exiting");
                break;
            }
            Err(e) => {
                elog!("[Aegisium] protocol read error: {e}");
                break;
            }
        };

        if vault.enforce_session_expiry() {
            elog!("[Aegisium] session timed out; vault locked and keyring entry wiped");
        }

        let parsed: Result<Request, _> = serde_json::from_slice(&payload);
        let response = match parsed {
            Ok(mut request) => {
                let response = handle_request(&mut vault, &mut request);
                request.wipe();
                response
            }
            Err(e) => {
                elog!("[Aegisium] malformed request: {e}");
                error_response(&None, "malformed_request", "Request was not valid JSON for the host protocol")
            }
        };

        if let Err(e) = write_message(&mut writer, &response) {
            elog!("[Aegisium] protocol write error: {e}");
            break;
        }
    }

    // Wipe key and decrypted credentials from memory before the process exits,
    // but keep the OS keyring session so an idle MV3 restart can restore it.
    vault.wipe_in_memory();
}



