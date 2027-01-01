//! Encrypted local SQLite vault.
//!
//! The database holds exactly one row: the Argon2 salt, the ChaCha20-Poly1305
//! nonce, and the authenticated ciphertext of the JSON-encoded credential
//! list. While unlocked, the derived key and the decrypted entries live in
//! memory; `lock()` wipes both with `zeroize`.

use std::collections::{HashMap, HashSet};
use std::env;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use strsim::levenshtein;
use totp_rs::{Algorithm, Secret, TOTP};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::crypto::{self, KEY_LEN, NONCE_LEN, SALT_LEN};
use crate::session;

pub const TOTP_DIGITS: usize = 6;
pub const TOTP_PERIOD_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct Credential {
    pub domain: String,
    pub username: String,
    pub password: String,
    /// Optional Base32-encoded TOTP secret. `serde(default)` keeps vaults
    /// created before TOTP support readable.
    #[serde(default)]
    pub totp_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DomainCheck {
    /// Normalized domain that was checked.
    pub domain: String,
    /// True when the domain is a non-exact near match (edit distance 1..=2)
    /// of a saved vault domain.
    pub flagged: bool,
    /// The closest saved domain, if the vault is not empty.
    pub closest: Option<String>,
    /// Levenshtein distance to `closest`.
    pub distance: Option<usize>,
    /// True when the checked domain exactly matches a saved domain.
    pub exact: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TotpCode {
    pub domain: String,
    pub username: String,
    pub code: String,
    pub seconds_remaining: u64,
    pub period: u64,
}

#[derive(Debug)]
pub enum TotpError {
    Locked,
    InvalidRequest(String),
    NotFound,
    NoTotp,
    InvalidSecret,
    Generation(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupInfo {
    pub path: String,
    pub filename: String,
    pub bytes: u64,
}

/// A saved page imported from another browser's local profile.
#[derive(Debug, Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct Bookmark {
    pub title: String,
    pub url: String,
    /// Folder path inside the source browser, e.g. `Bookmarks bar/Dev`.
    #[serde(default)]
    pub folder: String,
    /// Unix timestamp in seconds from the source browser (0 when unknown).
    #[serde(default)]
    pub date_added: i64,
    /// Ordering hint within its source folder.
    #[serde(default)]
    pub position: i64,
    /// Source browser profile label (`firefox`, `chrome`, `brave`, `edge`).
    #[serde(default)]
    pub source: String,
}

/// A browsing/search history entry imported from another browser's profile.
#[derive(Debug, Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct HistoryEntry {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub visit_count: i64,
    /// Unix timestamp in seconds of the last visit (0 when unknown).
    #[serde(default)]
    pub last_visit: i64,
    #[serde(default)]
    pub source: String,
}

/// Autocomplete suggestion returned by `search_history`.
#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub url: String,
    pub title: String,
    /// `bookmark` for a saved page, `history` for a visited page.
    pub kind: &'static str,
    pub visit_count: i64,
    pub last_visit: i64,
    pub folder: Option<String>,
    pub source: String,
}

fn is_http_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn host_of_url(url: &str) -> &str {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = match authority.rsplit_once('@') {
        Some((_, host)) => host,
        None => authority,
    };
    if let Some(stripped) = host_port.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    }
}

fn match_score(title: &str, url: &str, query: &str, tokens: &[&str]) -> Option<i64> {
    let title_lower = title.to_lowercase();
    let url_lower = url.to_lowercase();
    let host = host_of_url(&url_lower).to_string();
    let haystack = format!("{title_lower} {url_lower}");
    if !tokens.iter().all(|token| haystack.contains(token)) {
        return None;
    }
    let mut score: i64 = 20;
    if title_lower.starts_with(query) {
        score += 60;
    } else if title_lower.split_whitespace().any(|word| word.starts_with(query)) {
        score += 40;
    } else if title_lower.contains(query) {
        score += 30;
    }
    if host.starts_with(query) {
        score += 55;
    } else if host.contains(query) {
        score += 35;
    } else if url_lower.contains(query) {
        score += 15;
    }
    if tokens.len() > 1 {
        score += 5;
    }
    Some(score)
}

pub struct Vault {
    conn: Connection,
    db_path: PathBuf,
    /// Argon2 salt read from (or written to) the database.
    salt: Option<[u8; SALT_LEN]>,
    /// Present only while unlocked. Wiped when dropped.
    key: Option<Zeroizing<[u8; KEY_LEN]>>,
    /// Decrypted credentials, present only while unlocked. Each entry wipes
    /// its strings when dropped.
    entries: Vec<Credential>,
    /// Decrypted migrated bookmarks, present only while unlocked.
    bookmarks: Vec<Bookmark>,
    /// Decrypted migrated browsing/search history, present only while unlocked.
    history: Vec<HistoryEntry>,
    /// In-memory set of saved domains for O(1) exact lookups and fast
    /// typosquat scans. Rebuilt whenever the vault is unlocked or modified.
    domain_set: HashSet<String>,
    /// Expiration of the persisted unlocked session, if any.
    session_expires_at_ms: Option<u64>,
}

/// Normalize a hostname for exact-domain storage and comparison.
/// Lowercases, trims whitespace and trailing root dots, and rejects anything
/// that is not a plain hostname.
pub fn normalize_domain(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return Err("Domain must not be empty".to_string());
    }
    if trimmed.len() > 253 {
        return Err("Domain is too long".to_string());
    }
    let normalized = trimmed.to_ascii_lowercase();
    if !normalized
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_')
    {
        return Err("Domain contains invalid characters".to_string());
    }
    Ok(normalized)
}

/// Clean and validate a Base32 TOTP secret. Returns `Ok(None)` for an empty
/// input (meaning "no TOTP secret"), or the canonical uppercase Base32 text.
pub fn normalize_totp_secret(raw: &str) -> Result<Option<String>, String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '=' && *c != '-')
        .collect::<String>()
        .to_ascii_uppercase();
    if cleaned.is_empty() {
        return Ok(None);
    }
    if !cleaned.bytes().all(|b| matches!(b, b'A'..=b'Z' | b'2'..=b'7')) {
        return Err("TOTP secret must contain only Base32 characters (A-Z, 2-7)".to_string());
    }
    let bytes = Secret::Encoded(cleaned.clone())
        .to_bytes()
        .map_err(|_| "TOTP secret is not valid Base32".to_string())?;
    TOTP::new(Algorithm::SHA1, TOTP_DIGITS, 1, TOTP_PERIOD_SECS, bytes)
        .map_err(|_| "TOTP secret is too short; it must decode to at least 128 bits".to_string())?;
    Ok(Some(cleaned))
}

fn build_totp(secret_base32: &str) -> Result<TOTP, TotpError> {
    let bytes = Secret::Encoded(secret_base32.to_string())
        .to_bytes()
        .map_err(|_| TotpError::InvalidSecret)?;
    TOTP::new(Algorithm::SHA1, TOTP_DIGITS, 1, TOTP_PERIOD_SECS, bytes)
        .map_err(|_| TotpError::InvalidSecret)
}

fn downloads_dir() -> PathBuf {
    if let Ok(custom) = env::var("Aegisium_DOWNLOAD_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(profile) = env::var("USERPROFILE") {
        if !profile.is_empty() {
            return PathBuf::from(profile).join("Downloads");
        }
    }
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home).join("Downloads");
        }
    }
    PathBuf::from("Downloads")
}

impl Vault {
    /// Open (or create) the SQLite database at `path`. Does not unlock it.
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Could not create vault directory: {e}"))?;
            }
        }
        let conn = Connection::open(path).map_err(|e| format!("Could not open vault database: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS vault (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                salt BLOB NOT NULL,
                nonce BLOB NOT NULL,
                ciphertext BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS credentials (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                nonce BLOB NOT NULL,
                ciphertext BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bookmarks (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                nonce BLOB NOT NULL,
                ciphertext BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS history (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                nonce BLOB NOT NULL,
                ciphertext BLOB NOT NULL
            );",
        )
        .map_err(|e| format!("Could not initialize vault schema: {e}"))?;
        let db_path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        Ok(Self {
            conn,
            db_path,
            salt: None,
            key: None,
            entries: Vec::new(),
            bookmarks: Vec::new(),
            history: Vec::new(),
            domain_set: HashSet::new(),
            session_expires_at_ms: None,
        })
    }

    pub fn is_locked(&self) -> bool {
        self.key.is_none()
    }

    /// True once a vault row has been created at this database path.
    pub fn is_initialized(&self) -> bool {
        self.conn
            .query_row("SELECT 1 FROM vault WHERE id = 1", [], |row| row.get::<_, i64>(0))
            .optional()
            .ok()
            .flatten()
            .is_some()
    }

    /// Number of stored credentials. Only meaningful while unlocked.
    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Number of migrated saved pages. Only meaningful while unlocked.
    pub fn bookmark_count(&self) -> usize {
        self.bookmarks.len()
    }

    /// Number of migrated history entries. Only meaningful while unlocked.
    pub fn history_count(&self) -> usize {
        self.history.len()
    }

    /// Keep the encrypted `credentials` table in sync with the canonical
    /// `vault` row. Both hold the same authenticated credentials ciphertext.
    fn mirror_credentials(&self, nonce: &[u8], ciphertext: &[u8]) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO credentials (id, nonce, ciphertext) VALUES (1, ?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext",
                params![nonce, ciphertext],
            )
            .map_err(|e| format!("Could not write credentials table: {e}"))?;
        Ok(())
    }

    /// Decrypt one of the auxiliary encrypted tables (`bookmarks`, `history`).
    /// Returns `Ok(None)` when the table has no row yet.
    fn decrypt_aux<T: DeserializeOwned>(&self, table: &str) -> Result<Option<T>, String> {
        let key = self.key.as_ref().ok_or_else(|| "Vault is locked".to_string())?;
        let row: Option<(Vec<u8>, Vec<u8>)> = self
            .conn
            .query_row(
                &format!("SELECT nonce, ciphertext FROM {table} WHERE id = 1"),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("Could not read {table} table: {e}"))?;
        let Some((nonce_bytes, ciphertext)) = row else {
            return Ok(None);
        };
        let nonce = <[u8; NONCE_LEN]>::try_from(nonce_bytes.as_slice())
            .map_err(|_| format!("Stored {table} nonce is corrupted"))?;
        let plaintext = crypto::decrypt(key, &nonce, &ciphertext)
            .map_err(|_| format!("Could not decrypt {table} table"))?;
        let value = serde_json::from_slice(&plaintext)
            .map_err(|_| format!("Stored {table} contents are corrupted"))?;
        Ok(Some(value))
    }

    /// Serialize and encrypt a value into one of the auxiliary tables.
    fn store_aux<T: Serialize>(&self, table: &str, value: &T) -> Result<(), String> {
        let key = self.key.as_ref().ok_or_else(|| "Vault is locked".to_string())?;
        let plaintext = Zeroizing::new(
            serde_json::to_vec(value).map_err(|e| format!("Could not serialize {table}: {e}"))?,
        );
        let nonce: [u8; NONCE_LEN] = crypto::random_bytes()?;
        let ciphertext = crypto::encrypt(key, &nonce, &plaintext)?;
        self.conn
            .execute(
                &format!(
                    "INSERT INTO {table} (id, nonce, ciphertext) VALUES (1, ?1, ?2)
                     ON CONFLICT(id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext"
                ),
                params![nonce.to_vec(), ciphertext],
            )
            .map_err(|e| format!("Could not write {table} table: {e}"))?;
        Ok(())
    }

    /// Load decrypted bookmarks and history for the current key. Corrupt or
    /// unreadable tables are logged and treated as empty so unlocking the vault
    /// itself never fails because of migrated data.
    fn reload_auxiliary(&mut self) {
        self.bookmarks = match self.decrypt_aux::<Vec<Bookmark>>("bookmarks") {
            Ok(Some(items)) => items,
            Ok(None) => Vec::new(),
            Err(message) => {
                elog!("[Aegisium] could not read bookmarks table: {message}");
                Vec::new()
            }
        };
        self.history = match self.decrypt_aux::<Vec<HistoryEntry>>("history") {
            Ok(Some(items)) => items,
            Ok(None) => Vec::new(),
            Err(message) => {
                elog!("[Aegisium] could not read history table: {message}");
                Vec::new()
            }
        };
    }

    /// Distinct saved domains, sorted. Only available while unlocked.
    pub fn domains(&self) -> Vec<String> {
        let mut domains: Vec<String> = self.domain_set.iter().cloned().collect();
        domains.sort();
        domains
    }

    fn rebuild_domain_set(&mut self) {
        self.domain_set.clear();
        self.domain_set.extend(self.entries.iter().map(|c| c.domain.clone()));
    }

    fn cache_session(&mut self) {
        let expires_at_ms = match session::ttl_ms() {
            0 => None,
            ttl => Some(session::now_ms().saturating_add(ttl)),
        };
        self.session_expires_at_ms = expires_at_ms;
        if expires_at_ms.is_none() {
            return;
        }
        if let (Some(key), Some(salt)) = (self.key.as_ref(), self.salt.as_ref()) {
            if let Err(message) = session::save_session(key, salt) {
                elog!("[Aegisium] could not cache session in OS keyring: {message}");
            }
        }
    }

    /// Try to restore an unexpired unlocked session from the OS keyring.
    /// Returns true when the vault is unlocked and usable.
    pub fn restore_session(&mut self) -> bool {
        if self.key.is_some() {
            return false;
        }
        let cached = match session::load_session() {
            Ok(Some(session)) => session,
            Ok(None) => return false,
            Err(message) => {
                elog!("[Aegisium] session restore skipped: {message}");
                return false;
            }
        };

        let row: Option<(Vec<u8>, Vec<u8>, Vec<u8>)> = self
            .conn
            .query_row("SELECT salt, nonce, ciphertext FROM vault WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()
            .ok()
            .flatten();
        let Some((salt_bytes, nonce_bytes, ciphertext)) = row else {
            session::clear_session();
            return false;
        };
        let Ok(salt) = <[u8; SALT_LEN]>::try_from(salt_bytes.as_slice()) else {
            session::clear_session();
            return false;
        };
        if salt != cached.salt {
            // A different vault is stored at this path; never apply a stale key.
            elog!("[Aegisium] cached session does not match this vault; removing it");
            session::clear_session();
            return false;
        }
        let Ok(nonce) = <[u8; NONCE_LEN]>::try_from(nonce_bytes.as_slice()) else {
            session::clear_session();
            return false;
        };

        let plaintext = match crypto::decrypt(&cached.key, &nonce, &ciphertext) {
            Ok(plaintext) => plaintext,
            Err(_) => {
                elog!("[Aegisium] cached session key could not decrypt this vault; removing it");
                session::clear_session();
                return false;
            }
        };
        let entries: Vec<Credential> = match serde_json::from_slice(&plaintext) {
            Ok(entries) => entries,
            Err(_) => {
                session::clear_session();
                return false;
            }
        };

        if let Err(message) = self.mirror_credentials(&nonce_bytes, &ciphertext) {
            elog!("[Aegisium] could not update credentials mirror: {message}");
        }
        self.entries = entries;
        self.salt = Some(salt);
        self.key = Some(cached.key);
        self.session_expires_at_ms = Some(cached.expires_at_ms);
        self.rebuild_domain_set();
        self.reload_auxiliary();
        let remaining_secs = cached
            .expires_at_ms
            .saturating_sub(session::now_ms())
            / 1000;
        elog!(
            "[Aegisium] restored unlocked session from OS keyring ({} entries, {}s remaining)",
            self.entries.len(),
            remaining_secs
        );
        true
    }

    /// Lock the vault if its cached session has expired. Returns true when
    /// this call performed the timeout lock.
    pub fn enforce_session_expiry(&mut self) -> bool {
        if self.key.is_none() {
            return false;
        }
        let Some(expires_at_ms) = self.session_expires_at_ms else {
            return false;
        };
        if session::now_ms() < expires_at_ms {
            return false;
        }
        self.lock();
        true
    }

    /// Unlock an existing vault with `passphrase`, or initialize a brand-new
    /// vault protected by it when no vault row exists yet.
    pub fn unlock(&mut self, passphrase: &str) -> Result<(), String> {
        if passphrase.is_empty() {
            return Err("Passphrase must not be empty".to_string());
        }

        let row: Option<(Vec<u8>, Vec<u8>, Vec<u8>)> = self
            .conn
            .query_row("SELECT salt, nonce, ciphertext FROM vault WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()
            .map_err(|e| format!("Could not read vault: {e}"))?;

        match row {
            None => {
                // First unlock ever: create a fresh vault.
                let salt: [u8; SALT_LEN] = crypto::random_bytes()?;
                let key = crypto::derive_key(passphrase, &salt)?;
                let nonce: [u8; NONCE_LEN] = crypto::random_bytes()?;
                let plaintext = Zeroizing::new(b"[]".to_vec());
                let ciphertext = crypto::encrypt(&key, &nonce, &plaintext)?;
                self.conn
                    .execute(
                        "INSERT INTO vault (id, salt, nonce, ciphertext) VALUES (1, ?1, ?2, ?3)",
                        params![salt.to_vec(), nonce.to_vec(), ciphertext.clone()],
                    )
                    .map_err(|e| format!("Could not initialize vault: {e}"))?;
                self.mirror_credentials(&nonce, &ciphertext)?;

                self.entries = Vec::new();
                self.bookmarks = Vec::new();
                self.history = Vec::new();
                self.salt = Some(salt);
                self.key = Some(key);
                self.rebuild_domain_set();
                self.cache_session();
                Ok(())
            }
            Some((salt_bytes, nonce_bytes, ciphertext)) => {
                let salt: [u8; SALT_LEN] = salt_bytes
                    .as_slice()
                    .try_into()
                    .map_err(|_| "Stored vault salt is corrupted".to_string())?;
                let nonce: [u8; NONCE_LEN] = nonce_bytes
                    .as_slice()
                    .try_into()
                    .map_err(|_| "Stored vault nonce is corrupted".to_string())?;

                let key = crypto::derive_key(passphrase, &salt)?;
                let plaintext = crypto::decrypt(&key, &nonce, &ciphertext)
                    .map_err(|_| "Invalid passphrase or corrupted vault".to_string())?;
                let entries: Vec<Credential> = serde_json::from_slice(&plaintext)
                    .map_err(|_| "Vault contents are corrupted".to_string())?;
                self.mirror_credentials(&nonce_bytes, &ciphertext)?;

                // Replace any previous in-memory state (old key/entries wipe on drop).
                self.entries = entries;
                self.salt = Some(salt);
                self.key = Some(key);
                self.rebuild_domain_set();
                self.reload_auxiliary();
                self.cache_session();
                Ok(())
            }
        }
    }

    /// Wipe the derived key, decrypted credentials, and cached domain set from
    /// memory without touching the OS keyring. Used on clean process exit so
    /// the persistent session can survive an MV3 service-worker restart.
    pub fn wipe_in_memory(&mut self) {
        // Wipe each credential's strings, then drop the backing allocation.
        self.entries.zeroize();
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.bookmarks.zeroize();
        self.bookmarks.clear();
        self.bookmarks.shrink_to_fit();
        self.history.zeroize();
        self.history.clear();
        self.history.shrink_to_fit();
        self.domain_set.clear();
        // Dropping a Zeroizing<[u8; 32]> overwrites the key bytes first.
        self.key = None;
        self.salt = None;
        self.session_expires_at_ms = None;
    }

    /// Lock the vault: wipe memory and remove the cached session from the OS
    /// keyring. The encrypted blob stays untouched on disk.
    pub fn lock(&mut self) {
        self.wipe_in_memory();
        session::clear_session();
    }

    /// Re-encrypt the in-memory entries with a fresh nonce and write them.
    fn persist(&self) -> Result<(), String> {
        let key = self.key.as_ref().ok_or_else(|| "Vault is locked".to_string())?;
        let plaintext = Zeroizing::new(
            serde_json::to_vec(&self.entries).map_err(|e| format!("Could not serialize vault: {e}"))?,
        );
        let nonce: [u8; NONCE_LEN] = crypto::random_bytes()?;
        let ciphertext = crypto::encrypt(key, &nonce, &plaintext)?;
        let changed = self
            .conn
            .execute(
                "UPDATE vault SET nonce = ?1, ciphertext = ?2 WHERE id = 1",
                params![nonce.to_vec(), ciphertext.clone()],
            )
            .map_err(|e| format!("Could not write vault: {e}"))?;
        if changed != 1 {
            return Err("Vault row is missing; refusing to write".to_string());
        }
        self.mirror_credentials(&nonce, &ciphertext)?;
        Ok(())
    }

    /// Insert or update one credential in memory. Does not persist.
    /// `totp_update`: `None` keeps any existing secret, `Some(None)` clears
    /// it, `Some(Some(secret))` replaces it.
    fn upsert_entry(
        &mut self,
        domain: &str,
        username: &str,
        password: &str,
        totp_update: Option<Option<String>>,
    ) -> Result<(), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let domain = normalize_domain(domain)?;
        let username = username.trim();
        if username.is_empty() {
            return Err("Username must not be empty".to_string());
        }
        if password.is_empty() {
            return Err("Password must not be empty".to_string());
        }

        if let Some(existing) = self
            .entries
            .iter_mut()
            .find(|c| c.domain == domain && c.username == username)
        {
            // Overwrite in place; reuse the allocation after wiping it.
            existing.password.zeroize();
            existing.password.push_str(password);
            if let Some(new_secret) = totp_update {
                if let Some(mut old_secret) = existing.totp_secret.take() {
                    old_secret.zeroize();
                }
                existing.totp_secret = new_secret;
            }
        } else {
            self.domain_set.insert(domain.clone());
            self.entries.push(Credential {
                domain,
                username: username.to_string(),
                password: password.to_string(),
                totp_secret: totp_update.flatten(),
            });
        }
        Ok(())
    }

    /// Save (or update) a credential for the exact normalized `domain`.
    /// Pass `totp_secret: None` to preserve an existing TOTP secret, or
    /// `Some("")` to clear it.
    pub fn save_credential(
        &mut self,
        domain: &str,
        username: &str,
        password: &str,
        totp_secret: Option<&str>,
    ) -> Result<(), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let totp_update = match totp_secret {
            Some(raw) => Some(normalize_totp_secret(raw)?),
            None => None,
        };
        self.upsert_entry(domain, username, password, totp_update)?;
        self.persist()
    }

    /// Bulk-insert credentials (used by the Firefox CSV importer) and persist
    /// once at the end. Passwords are held in `Zeroizing<String>` until copied
    /// into the vault entries.
    pub fn save_credentials_bulk(
        &mut self,
        items: &[(String, String, Zeroizing<String>)],
    ) -> Result<(), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        if items.is_empty() {
            return Ok(());
        }
        for (domain, username, password) in items {
            self.upsert_entry(domain, username, password, None)?;
        }
        self.persist()
    }

    /// Return a page of migrated saved pages plus the total stored count.
    pub fn list_bookmarks(&self, offset: usize, limit: usize) -> Result<(usize, Vec<Bookmark>), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let limit = limit.clamp(1, 1000);
        let total = self.bookmarks.len();
        let page = self.bookmarks.iter().skip(offset).take(limit).cloned().collect();
        Ok((total, page))
    }

    /// Merge imported saved pages into the encrypted `bookmarks` table.
    /// Entries are matched by (url, folder, title) so re-running a migration
    /// is idempotent. Returns `(added, total)`.
    pub fn merge_bookmarks(&mut self, incoming: Vec<Bookmark>) -> Result<(usize, usize), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let mut seen: HashSet<(String, String, String)> = self
            .bookmarks
            .iter()
            .map(|b| (b.url.clone(), b.folder.clone(), b.title.clone()))
            .collect();
        let mut added = 0usize;
        for mut bookmark in incoming {
            bookmark.url = bookmark.url.trim().to_string();
            if !is_http_url(&bookmark.url) {
                continue;
            }
            bookmark.title = bookmark.title.trim().to_string();
            if bookmark.title.is_empty() {
                bookmark.title = host_of_url(&bookmark.url).to_string();
            }
            if bookmark.title.is_empty() {
                bookmark.title = bookmark.url.clone();
            }
            bookmark.folder = bookmark.folder.trim().trim_matches('/').to_string();
            bookmark.source = bookmark.source.trim().to_string();
            let key = (
                bookmark.url.clone(),
                bookmark.folder.clone(),
                bookmark.title.clone(),
            );
            if seen.insert(key) {
                self.bookmarks.push(bookmark);
                added += 1;
            }
        }
        self.bookmarks.sort_by(|a, b| {
            a.folder
                .cmp(&b.folder)
                .then(a.position.cmp(&b.position))
                .then(a.title.cmp(&b.title))
                .then(a.url.cmp(&b.url))
        });
        self.store_aux("bookmarks", &self.bookmarks)?;
        Ok((added, self.bookmarks.len()))
    }

    /// Merge imported browsing history into the encrypted `history` table.
    /// Entries are deduplicated by URL and capped at the 10,000 most visited.
    /// Returns `(added, updated, total)`.
    pub fn merge_history(
        &mut self,
        incoming: Vec<HistoryEntry>,
    ) -> Result<(usize, usize, usize), String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let mut index: HashMap<String, usize> = self
            .history
            .iter()
            .enumerate()
            .map(|(i, h)| (h.url.clone(), i))
            .collect();
        let mut added = 0usize;
        let mut updated = 0usize;
        for mut item in incoming {
            item.url = item.url.trim().to_string();
            if !is_http_url(&item.url) {
                continue;
            }
            item.title = item.title.trim().to_string();
            if item.title.is_empty() {
                item.title = host_of_url(&item.url).to_string();
            }
            if item.visit_count < 0 {
                item.visit_count = 0;
            }
            if item.last_visit < 0 {
                item.last_visit = 0;
            }
            item.source = item.source.trim().to_string();
            if let Some(&i) = index.get(&item.url) {
                let existing = &mut self.history[i];
                let mut changed = false;
                if item.visit_count > existing.visit_count {
                    existing.visit_count = item.visit_count;
                    changed = true;
                }
                if item.last_visit > existing.last_visit {
                    existing.last_visit = item.last_visit;
                    changed = true;
                }
                if !item.title.is_empty() && item.title != existing.title {
                    existing.title = item.title.clone();
                    changed = true;
                }
                if !item.source.is_empty() && item.source != existing.source {
                    existing.source = item.source.clone();
                    changed = true;
                }
                if changed {
                    updated += 1;
                }
            } else {
                index.insert(item.url.clone(), self.history.len());
                self.history.push(item);
                added += 1;
            }
        }
        self.history.sort_by(|a, b| {
            b.visit_count
                .cmp(&a.visit_count)
                .then(b.last_visit.cmp(&a.last_visit))
                .then(a.url.cmp(&b.url))
        });
        if self.history.len() > 10_000 {
            self.history.truncate(10_000);
        }
        self.store_aux("history", &self.history)?;
        Ok((added, updated, self.history.len()))
    }

    /// Local autocomplete search across migrated browsing history and saved
    /// pages. Results are ranked by match quality, then popularity/recency.
    pub fn search_history(&self, query: &str, limit: usize) -> Result<Vec<SearchResult>, String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 50);
        let tokens: Vec<&str> = query.split_whitespace().collect();
        let mut history_by_url: HashMap<&str, &HistoryEntry> = HashMap::new();
        for item in &self.history {
            history_by_url.entry(item.url.as_str()).or_insert(item);
        }

        let mut scored: Vec<(i64, SearchResult)> = Vec::new();
        let mut bookmark_urls: HashSet<&str> = HashSet::new();
        for bookmark in &self.bookmarks {
            if bookmark_urls.contains(bookmark.url.as_str()) {
                continue;
            }
            let Some(score) = match_score(&bookmark.title, &bookmark.url, &query, &tokens) else {
                continue;
            };
            bookmark_urls.insert(bookmark.url.as_str());
            let history = history_by_url.get(bookmark.url.as_str()).copied();
            let visit_count = history.map(|h| h.visit_count).unwrap_or(0);
            let last_visit = history.map(|h| h.last_visit).unwrap_or(bookmark.date_added);
            let mut total = score + 12;
            total += (visit_count.max(0) / 5).min(20);
            scored.push((
                total,
                SearchResult {
                    url: bookmark.url.clone(),
                    title: bookmark.title.clone(),
                    kind: "bookmark",
                    visit_count,
                    last_visit,
                    folder: if bookmark.folder.is_empty() {
                        None
                    } else {
                        Some(bookmark.folder.clone())
                    },
                    source: if bookmark.source.is_empty() {
                        history.map(|h| h.source.clone()).unwrap_or_default()
                    } else {
                        bookmark.source.clone()
                    },
                },
            ));
        }
        for entry in &self.history {
            if bookmark_urls.contains(entry.url.as_str()) {
                continue;
            }
            let Some(score) = match_score(&entry.title, &entry.url, &query, &tokens) else {
                continue;
            };
            let mut total = score;
            total += (entry.visit_count.max(0) / 5).min(20);
            scored.push((
                total,
                SearchResult {
                    url: entry.url.clone(),
                    title: entry.title.clone(),
                    kind: "history",
                    visit_count: entry.visit_count,
                    last_visit: entry.last_visit,
                    folder: None,
                    source: entry.source.clone(),
                },
            ));
        }
        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(b.1.visit_count.cmp(&a.1.visit_count))
                .then(b.1.last_visit.cmp(&a.1.last_visit))
                .then(a.1.title.cmp(&b.1.title))
                .then(a.1.url.cmp(&b.1.url))
        });
        Ok(scored.into_iter().take(limit).map(|(_, item)| item).collect())
    }

    /// Return all credentials whose stored domain exactly equals `domain`.
    pub fn get_credentials(&self, domain: &str) -> Result<Vec<Credential>, String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let domain = normalize_domain(domain)?;
        Ok(self.entries.iter().filter(|c| c.domain == domain).cloned().collect())
    }

    /// Generate the current 6-digit TOTP code for a saved credential.
    /// When `username` is given, only that account is considered; otherwise
    /// the first credential for the domain that has a TOTP secret is used.
    pub fn get_totp(&self, domain: &str, username: Option<&str>) -> Result<TotpCode, TotpError> {
        if self.key.is_none() {
            return Err(TotpError::Locked);
        }
        let domain = normalize_domain(domain).map_err(TotpError::InvalidRequest)?;
        let username = username.map(str::trim).filter(|u| !u.is_empty());

        let domain_entries: Vec<&Credential> =
            self.entries.iter().filter(|c| c.domain == domain).collect();
        if domain_entries.is_empty() {
            return Err(TotpError::NotFound);
        }
        let candidates: Vec<&Credential> = match username {
            Some(wanted) => domain_entries.into_iter().filter(|c| c.username == wanted).collect(),
            None => domain_entries,
        };
        if candidates.is_empty() {
            return Err(TotpError::NotFound);
        }
        let credential = candidates
            .into_iter()
            .find(|c| c.totp_secret.is_some())
            .ok_or(TotpError::NoTotp)?;
        let secret = credential.totp_secret.as_deref().ok_or(TotpError::NoTotp)?;
        let totp = build_totp(secret)?;

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| TotpError::Generation(format!("System clock error: {e}")))?
            .as_secs();
        let code = totp.generate(now);
        let period = totp.step;
        let seconds_remaining = period - (now % period);

        Ok(TotpCode {
            domain,
            username: credential.username.clone(),
            code,
            seconds_remaining,
            period,
        })
    }

    /// Copy the encrypted SQLite database file to the user's Downloads folder
    /// as Aegisium-backup-YYYY-MM-DD.db. Safe to call while locked: the file
    /// only contains salt, nonce, and ciphertext.
    pub fn export_backup(&self) -> Result<BackupInfo, String> {
        let exists: Option<i64> = self
            .conn
            .query_row("SELECT id FROM vault WHERE id = 1", [], |r| r.get(0))
            .optional()
            .map_err(|e| format!("Could not inspect vault: {e}"))?;
        if exists.is_none() {
            return Err("Vault has not been initialized yet; unlock it once before exporting".to_string());
        }

        let directory = downloads_dir();
        std::fs::create_dir_all(&directory)
            .map_err(|e| format!("Could not create Downloads directory: {e}"))?;
        let date = Local::now().format("%Y-%m-%d").to_string();
        let filename = format!("Aegisium-backup-{date}.db");
        let destination = directory.join(&filename);

        // Flush the WAL into the main database file so a plain file copy is a
        // complete, consistent encrypted backup.
        self.conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .map_err(|e| format!("Could not checkpoint vault WAL: {e}"))?;

        let bytes = std::fs::copy(&self.db_path, &destination).map_err(|e| {
            format!(
                "Could not copy vault database to {}: {e}",
                destination.display()
            )
        })?;

        Ok(BackupInfo {
            path: destination.to_string_lossy().into_owned(),
            filename,
            bytes,
        })
    }

    /// Flag `domain` when it is within Levenshtein edit distance 2 of any
    /// saved vault domain but is not an exact match of one.
    pub fn check_domain(&self, domain: &str) -> Result<DomainCheck, String> {
        if self.key.is_none() {
            return Err("Vault is locked".to_string());
        }
        let candidate = normalize_domain(domain)?;

        // Exact hit: O(1) HashSet lookup, no Levenshtein work at all.
        if self.domain_set.contains(&candidate) {
            return Ok(DomainCheck {
                domain: candidate.clone(),
                flagged: false,
                closest: Some(candidate),
                distance: Some(0),
                exact: true,
            });
        }

        let mut best: Option<(usize, String)> = None;
        for saved in &self.domain_set {
            let distance = levenshtein(&candidate, saved);
            let is_better = match &best {
                None => true,
                Some((best_distance, best_domain)) => {
                    distance < *best_distance
                        || (distance == *best_distance && saved < best_domain)
                }
            };
            if is_better {
                best = Some((distance, saved.clone()));
            }
        }

        let (distance, closest) = match best {
            Some((distance, closest)) => (Some(distance), Some(closest)),
            None => (None, None),
        };
        let flagged = matches!(distance, Some(d) if (1..=2).contains(&d));

        Ok(DomainCheck { domain: candidate, flagged, closest, distance, exact: false })
    }
}

