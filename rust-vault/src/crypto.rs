//! Cryptographic primitives for the vault.
//!
//! Key derivation: Argon2id (RFC 9106) with a random per-vault salt.
//! Encryption: ChaCha20-Poly1305 AEAD with a fresh random 96-bit nonce
//! per write and a fixed associated-data tag binding the ciphertext to
//! the vault format.

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use zeroize::Zeroizing;

pub const SALT_LEN: usize = 16;
pub const NONCE_LEN: usize = 12;
pub const KEY_LEN: usize = 32;

/// Argon2id parameters (19 MiB memory, 2 passes, 1 lane).
/// Matches OWASP's minimum recommended Argon2id configuration.
const ARGON2_MEMORY_KIB: u32 = 19_456;
const ARGON2_PASSES: u32 = 2;
const ARGON2_LANES: u32 = 1;

/// Associated data bound into every AEAD tag so ciphertext cannot be
/// replayed into a different context.
const VAULT_AAD: &[u8] = b"Aegisium.vault.v1";

pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::getrandom(&mut buf).map_err(|e| format!("OS random number generator failed: {e}"))?;
    Ok(buf)
}

/// Derive a 32-byte vault key from `passphrase` and `salt` using Argon2id.
/// The returned key is wrapped in `Zeroizing` so it is wiped on drop.
pub fn derive_key(passphrase: &str, salt: &[u8]) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let params = Params::new(ARGON2_MEMORY_KIB, ARGON2_PASSES, ARGON2_LANES, Some(KEY_LEN))
        .map_err(|e| format!("Invalid Argon2 parameters: {e}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);

    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut key[..])
        .map_err(|e| format!("Argon2id key derivation failed: {e}"))?;
    Ok(key)
}

/// Encrypt `plaintext` with ChaCha20-Poly1305. Returns ciphertext + 16-byte tag.
pub fn encrypt(key: &[u8; KEY_LEN], nonce: &[u8; NONCE_LEN], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    let nonce = Nonce::from_slice(nonce);
    cipher
        .encrypt(nonce, Payload { msg: plaintext, aad: VAULT_AAD })
        .map_err(|_| "Encryption failed".to_string())
}

/// Decrypt and authenticate `ciphertext` with ChaCha20-Poly1305.
/// Returns the plaintext wrapped in `Zeroizing` so it is wiped on drop.
pub fn decrypt(
    key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, String> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    let nonce = Nonce::from_slice(nonce);
    let plaintext = cipher
        .decrypt(nonce, Payload { msg: ciphertext, aad: VAULT_AAD })
        .map_err(|_| "Decryption failed (wrong passphrase or corrupted vault)".to_string())?;
    Ok(Zeroizing::new(plaintext))
}

