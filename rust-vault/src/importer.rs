//! Firefox CSV importer CLI (`Aegisium import-firefox <csv_path>`).
//!
//! Reads a Firefox password CSV export with `url,username,password` columns
//! (extra Firefox columns are ignored), extracts the http(s) hostname, and
//! bulk-inserts the credentials into the encrypted SQLite vault.

use std::io::{self, IsTerminal, Write};
use std::path::Path;

use zeroize::Zeroizing;

use crate::vault::{normalize_domain, Vault};

#[derive(Clone, Copy)]
struct Columns {
    url: usize,
    username: usize,
    password: usize,
}

pub(crate) fn read_master_passphrase() -> Result<Zeroizing<String>, String> {
    if io::stdin().is_terminal() {
        let passphrase = rpassword::prompt_password("Master passphrase: ")
            .map_err(|e| format!("Could not read master passphrase: {e}"))?;
        elog!();
        Ok(Zeroizing::new(passphrase))
    } else {
        // Piped/scripted stdin: no TTY to disable echo on, read a line instead.
        eprint!("Master passphrase: ");
        io::stderr().flush().ok();
        let stdin = io::stdin();
        let mut locked = stdin.lock();
        #[allow(deprecated)]
        let passphrase = rpassword::read_password_from_bufread(&mut locked)
            .map_err(|e| format!("Could not read master passphrase: {e}"))?;
        Ok(Zeroizing::new(passphrase))
    }
}

fn detect_columns(first: &csv::StringRecord) -> Result<(Columns, bool), String> {
    let normalize = |field: &str| {
        field
            .trim()
            .trim_start_matches('\u{feff}')
            .trim_matches('"')
            .to_ascii_lowercase()
    };

    // Named headers are supported in any column order so both Firefox
    // (`url,username,password,...`) and Chrome (`name,url,username,password,note`)
    // exports map correctly.
    let mut url = None;
    let mut username = None;
    let mut password = None;
    for (index, field) in first.iter().enumerate() {
        match normalize(field).as_str() {
            "url" if url.is_none() => url = Some(index),
            "username" if username.is_none() => username = Some(index),
            "password" if password.is_none() => password = Some(index),
            _ => {}
        }
    }
    if let (Some(url), Some(username), Some(password)) = (url, username, password) {
        return Ok((Columns { url, username, password }, true));
    }

    if first.len() < 3 {
        return Err("CSV rows must contain at least url, username, password columns".to_string());
    }
    Ok((Columns { url: 0, username: 1, password: 2 }, false))
}

fn http_host(raw_url: &str) -> Option<String> {
    let (scheme, rest) = raw_url.trim().split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = match authority.rsplit_once('@') {
        Some((_, host)) => host,
        None => authority,
    };
    let host = if let Some(stripped) = host_port.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host = host.trim().trim_end_matches('.');
    if host.is_empty() {
        None
    } else {
        Some(host.to_string())
    }
}

fn extract_row(record: &csv::StringRecord, columns: Columns) -> Option<(String, String, Zeroizing<String>)> {
    let url = record.get(columns.url)?.trim();
    let username = record.get(columns.username)?.trim();
    let password = record.get(columns.password).unwrap_or("");
    if url.is_empty() || username.is_empty() || password.is_empty() {
        return None;
    }
    let host = http_host(url)?;
    let domain = normalize_domain(&host).ok()?;
    Some((domain, username.to_string(), Zeroizing::new(password.to_string())))
}

fn stage_record(
    record: &csv::StringRecord,
    columns: Columns,
    rows: &mut Vec<(String, String, Zeroizing<String>)>,
    total_rows: &mut usize,
    skipped_rows: &mut usize,
) {
    *total_rows += 1;
    match extract_row(record, columns) {
        Some(row) => rows.push(row),
        None => *skipped_rows += 1,
    }
}

/// Parsed password-CSV rows plus row counters. Passwords stay in
/// `Zeroizing<String>` so they are wiped when the struct is dropped.
pub struct ParsedPasswords {
    pub rows: Vec<(String, String, Zeroizing<String>)>,
    pub total_rows: usize,
    pub skipped_rows: usize,
}

/// Parse and validate browser password CSV text. Supports both Firefox
/// (`url,username,password,...`) and Chrome (`name,url,username,password,note`)
/// header formats. Does not touch the vault.
pub fn parse_passwords_csv_str(csv_text: &str) -> Result<ParsedPasswords, String> {
    let content = csv_text.strip_prefix('\u{feff}').unwrap_or(csv_text);

    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(content.as_bytes());
    let mut records = reader.records();

    let first = match records.next() {
        Some(Ok(record)) => record,
        Some(Err(e)) => return Err(format!("CSV parse error: {e}")),
        None => return Err("CSV file is empty".to_string()),
    };
    let (columns, first_is_header) = detect_columns(&first)?;

    let mut rows: Vec<(String, String, Zeroizing<String>)> = Vec::new();
    let mut total_rows: usize = 0;
    let mut skipped_rows: usize = 0;

    if !first_is_header {
        stage_record(&first, columns, &mut rows, &mut total_rows, &mut skipped_rows);
    }
    for record in records {
        match record {
            Ok(record) => {
                stage_record(&record, columns, &mut rows, &mut total_rows, &mut skipped_rows)
            }
            Err(_) => {
                total_rows += 1;
                skipped_rows += 1;
            }
        }
    }

    Ok(ParsedPasswords {
        rows,
        total_rows,
        skipped_rows,
    })
}

/// Read and validate a browser password CSV export file.
pub fn parse_passwords_csv(csv_path: &Path) -> Result<ParsedPasswords, String> {
    if !csv_path.is_file() {
        return Err(format!("CSV file not found: {}", csv_path.display()));
    }

    // Keep the raw export (which contains plaintext passwords) in a buffer
    // that is zeroized when dropped.
    let raw = Zeroizing::new(
        std::fs::read_to_string(csv_path)
            .map_err(|e| format!("Could not read CSV file {}: {e}", csv_path.display()))?,
    );
    parse_passwords_csv_str(&raw)
}

/// Summary of a password CSV import performed against an already-unlocked vault.
pub struct PasswordImportSummary {
    pub imported: usize,
    pub total_rows: usize,
    pub skipped_rows: usize,
}

/// Parse `csv_text` and import every valid http(s) credential into an unlocked
/// `vault`. Plaintext passwords from the parsed rows are zeroized before return.
pub fn import_passwords_csv_into_vault(
    vault: &mut Vault,
    csv_text: &str,
) -> Result<PasswordImportSummary, String> {
    if vault.is_locked() {
        return Err("Vault is locked".to_string());
    }
    let mut parsed = parse_passwords_csv_str(csv_text)?;
    let imported = parsed.rows.len();
    let result = if imported > 0 {
        vault.save_credentials_bulk(&parsed.rows)
    } else {
        Ok(())
    };
    // Drop (and zeroize) the staged plaintext passwords before reporting.
    parsed.rows.clear();
    result?;
    Ok(PasswordImportSummary {
        imported,
        total_rows: parsed.total_rows,
        skipped_rows: parsed.skipped_rows,
    })
}

/// Prompt for the vault passphrase, parse the Firefox CSV export, and import
/// every valid http(s) credential into the vault at `db_path`.
pub fn import_firefox(db_path: &Path, csv_path: &Path) -> Result<(), String> {
    let mut parsed = parse_passwords_csv(csv_path)?;

    let mut vault = Vault::open(db_path)?;
    elog!("[Aegisium] Firefox import into {}", db_path.display());
    let passphrase = read_master_passphrase()?;
    vault
        .unlock(&passphrase)
        .map_err(|e| format!("Could not unlock vault: {e}"))?;
    drop(passphrase);

    if parsed.rows.is_empty() {
        vault.lock();
        elog!(
            "[Aegisium] no importable credentials found ({} data rows, {} skipped)",
            parsed.total_rows, parsed.skipped_rows
        );
        return Ok(());
    }

    let accepted = parsed.rows.len();
    let result = vault.save_credentials_bulk(&parsed.rows);
    // Drop (and zeroize) the staged plaintext passwords before reporting.
    parsed.rows.clear();

    result?;
    let entries = vault.entry_count();
    vault.lock();

    elog!(
        "[Aegisium] imported {accepted} credentials from {} data rows ({} skipped); vault now holds {entries} entries",
        parsed.total_rows, parsed.skipped_rows
    );
    Ok(())
}

