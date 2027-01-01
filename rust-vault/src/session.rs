//! Persistent unlocked session cached in the OS keyring.
//!
//! On Windows this is the Credential Manager (`service = "Aegisium"`,
//! `user = "session_key"`). The cached record contains the derived vault key,
//! a fingerprint of the vault salt it belongs to, and an expiration timestamp.
//! Chromium restarts native messaging hosts after MV3 service-worker idle
//! periods; `Vault::restore_session` can recover an unexpired session without
//! asking for the passphrase again. Explicit lock and timeout wipe the entry.

use std::env;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::crypto::{KEY_LEN, SALT_LEN};

pub const SERVICE: &str = "Aegisium";
pub const USER: &str = "session_key";
pub const DEFAULT_TTL_SECS: u64 = 15 * 60;

const RECORD_VERSION: u8 = 1;

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct SessionRecord {
    v: u8,
    /// Hex-encoded derived master key (32 bytes).
    key: String,
    /// Hex-encoded vault salt fingerprint (16 bytes).
    salt: String,
    expires_at_ms: u64,
}

pub struct Session {
    pub key: Zeroizing<[u8; KEY_LEN]>,
    pub salt: [u8; SALT_LEN],
    pub expires_at_ms: u64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Runtime auto-lock preference chosen during onboarding (`0` = not set).
static TTL_OVERRIDE_SECS: AtomicU64 = AtomicU64::new(0);

/// Set the runtime session lifetime (seconds) from the extension's auto-lock
/// preference. The `Aegisium_SESSION_TTL_SECS` environment variable still wins.
pub fn set_ttl_secs(secs: u64) {
    TTL_OVERRIDE_SECS.store(secs, Ordering::Relaxed);
}

/// Session lifetime in milliseconds. Defaults to 15 minutes; the
/// `Aegisium_SESSION_TTL_SECS` environment variable overrides it (`0` disables
/// keyring persistence entirely, useful for scripted imports/tests). Otherwise
/// a runtime preference set through `set_ttl_secs` is used.
pub fn ttl_ms() -> u64 {
    if let Ok(raw) = env::var("Aegisium_SESSION_TTL_SECS") {
        if let Ok(secs) = raw.trim().parse::<u64>() {
            return secs.saturating_mul(1000);
        }
    }
    let override_secs = TTL_OVERRIDE_SECS.load(Ordering::Relaxed);
    if override_secs > 0 {
        return override_secs.saturating_mul(1000);
    }
    DEFAULT_TTL_SECS * 1000
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, USER).map_err(|e| format!("keyring entry unavailable: {e}"))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode<const N: usize>(text: &str) -> Result<[u8; N], String> {
    if text.len() != N * 2 {
        return Err("cached session has an invalid key length".to_string());
    }
    let mut out = [0u8; N];
    let bytes = text.as_bytes();
    for i in 0..N {
        let hi = hex_val(bytes[i * 2])?;
        let lo = hex_val(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn hex_val(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("cached session contains invalid hex".to_string()),
    }
}

/// Cache the derived master key and expiry in the OS keyring.
pub fn save_session(key: &[u8; KEY_LEN], salt: &[u8; SALT_LEN]) -> Result<(), String> {
    let ttl = ttl_ms();
    if ttl == 0 {
        return Ok(());
    }
    let record = SessionRecord {
        v: RECORD_VERSION,
        key: hex_encode(key),
        salt: hex_encode(salt),
        expires_at_ms: now_ms().saturating_add(ttl),
    };
    let payload = Zeroizing::new(
        serde_json::to_string(&record).map_err(|e| format!("could not encode session: {e}"))?,
    );
    let entry = entry()?;
    entry
        .set_password(payload.as_str())
        .map_err(|e| format!("could not write session key to keyring: {e}"))
}

/// Read and validate the cached session. Expired or malformed entries are
/// deleted. Returns `Ok(None)` when no usable session is cached.
pub fn load_session() -> Result<Option<Session>, String> {
    let entry = entry()?;
    let payload = match entry.get_password() {
        Ok(value) => Zeroizing::new(value),
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(e) => return Err(format!("could not read session key from keyring: {e}")),
    };

    let record: SessionRecord = match serde_json::from_str(payload.as_str()) {
        Ok(record) => record,
        Err(_) => {
            clear_session();
            return Err("cached session in keyring was malformed; removed it".to_string());
        }
    };

    if record.v != RECORD_VERSION {
        clear_session();
        return Err("cached session version is unsupported; removed it".to_string());
    }
    if record.expires_at_ms <= now_ms() {
        clear_session();
        elog!("[Aegisium] cached session expired; keyring entry removed");
        return Ok(None);
    }

    match (hex_decode::<KEY_LEN>(&record.key), hex_decode::<SALT_LEN>(&record.salt)) {
        (Ok(key), Ok(salt)) => Ok(Some(Session {
            key: Zeroizing::new(key),
            salt,
            expires_at_ms: record.expires_at_ms,
        })),
        _ => {
            clear_session();
            Err("cached session in keyring was corrupt; removed it".to_string())
        }
    }
}

/// Remove the cached session from the OS keyring (lock / timeout / invalid).
pub fn clear_session() {
    let Ok(entry) = entry() else {
        return;
    };
    match entry.delete_credential() {
        Ok(()) => {}
        Err(keyring::Error::NoEntry) => {}
        Err(e) => elog!("[Aegisium] could not remove keyring session: {e}"),
    }
}

