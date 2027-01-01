//! Universal local browser profile migrator (`Aegisium migrate ...`).
//!
//! Reads local Firefox (`places.sqlite`) or Chromium-family
//! (`History` + `Bookmarks`) profile data from a temporary copy so migration
//! works even while the source browser is running and holding SQLite locks.
//! Extracted bookmarks and history are merged into encrypted tables in the
//! Aegisium vault; passwords come from an explicit `--passwords-csv` export.

use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde_json::Value;

use crate::importer::{parse_passwords_csv, read_master_passphrase};
use crate::vault::{Bookmark, HistoryEntry, Vault};

const MAX_HISTORY_ROWS: usize = 10_000;
/// Seconds between the WebKit/Chromium epoch (1601-01-01) and Unix epoch.
const WEBKIT_EPOCH_DELTA_SECS: i64 = 11_644_473_600;

pub const USAGE: &str =
    "Usage: Aegisium migrate --browser firefox|chrome|brave|edge [--passwords-csv <path>] [--profile <path>]";

#[derive(Debug)]
struct MigrateArgs {
    browser: String,
    passwords_csv: Option<PathBuf>,
    profile: Option<PathBuf>,
}

fn parse_args(args: &[String]) -> Result<MigrateArgs, String> {
    let mut browser: Option<String> = None;
    let mut passwords_csv: Option<PathBuf> = None;
    let mut profile: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        let (flag, inline_value) = match arg.split_once('=') {
            Some((name, value)) => (name, Some(value.to_string())),
            None => (arg.as_str(), None),
        };
        let mut take_value = |name: &str| -> Result<String, String> {
            if let Some(value) = inline_value.clone() {
                return Ok(value);
            }
            index += 1;
            args.get(index)
                .cloned()
                .ok_or_else(|| format!("Missing value for {name}"))
        };
        match flag {
            "--browser" => browser = Some(take_value("--browser")?),
            "--passwords-csv" => {
                passwords_csv = Some(PathBuf::from(take_value("--passwords-csv")?))
            }
            "--profile" => profile = Some(PathBuf::from(take_value("--profile")?)),
            other => return Err(format!("Unknown migrate option: {other}")),
        }
        index += 1;
    }
    let browser = browser
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Missing --browser (firefox|chrome|brave|edge)".to_string())?;
    if !matches!(browser.as_str(), "firefox" | "chrome" | "brave" | "edge") {
        return Err(format!(
            "Unsupported browser '{browser}'. Use firefox, chrome, brave, or edge."
        ));
    }
    Ok(MigrateArgs {
        browser,
        passwords_csv,
        profile,
    })
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn firefox_profiles_root() -> Result<PathBuf, String> {
    if let Some(appdata) = non_empty_env("APPDATA") {
        return Ok(PathBuf::from(appdata)
            .join("Mozilla")
            .join("Firefox")
            .join("Profiles"));
    }
    if let Some(profile) = non_empty_env("USERPROFILE") {
        return Ok(PathBuf::from(profile)
            .join("AppData")
            .join("Roaming")
            .join("Mozilla")
            .join("Firefox")
            .join("Profiles"));
    }
    Err("APPDATA is not set; cannot locate Firefox profiles".to_string())
}

fn file_mtime_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn detect_firefox_profile() -> Result<PathBuf, String> {
    let root = firefox_profiles_root()?;
    let entries = fs::read_dir(&root).map_err(|e| {
        format!(
            "Firefox profiles directory not found at {}: {e}",
            root.display()
        )
    })?;
    // (path, is_default_release, modified_unix_secs)
    let mut candidates: Vec<(PathBuf, bool, u64)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let places = path.join("places.sqlite");
        if !places.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_default_release = name.to_ascii_lowercase().contains(".default-release");
        let modified = file_mtime_secs(&places).max(file_mtime_secs(&path));
        candidates.push((path, is_default_release, modified));
    }
    if candidates.is_empty() {
        return Err(format!(
            "No Firefox profile containing places.sqlite was found in {}",
            root.display()
        ));
    }
    // Prefer *.default-release profiles, then the most recently modified one.
    candidates.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then(b.2.cmp(&a.2))
            .then(a.0.cmp(&b.0))
    });
    Ok(candidates.remove(0).0)
}

fn local_app_data() -> Result<PathBuf, String> {
    if let Some(local) = non_empty_env("LOCALAPPDATA") {
        return Ok(PathBuf::from(local));
    }
    if let Some(profile) = non_empty_env("USERPROFILE") {
        return Ok(PathBuf::from(profile).join("AppData").join("Local"));
    }
    Err("LOCALAPPDATA is not set; cannot locate Chromium browser profiles".to_string())
}

fn detect_chromium_profile(browser: &str) -> Result<PathBuf, String> {
    let base = local_app_data()?;
    let relative: &[&str] = match browser {
        "chrome" => &["Google", "Chrome", "User Data", "Default"],
        "brave" => &["BraveSoftware", "Brave-Browser", "User Data", "Default"],
        "edge" => &["Microsoft", "Edge", "User Data", "Default"],
        other => return Err(format!("Unsupported Chromium browser: {other}")),
    };
    let mut profile = base;
    for segment in relative {
        profile.push(segment);
    }
    if !profile.is_dir() {
        return Err(format!(
            "{browser} profile directory not found at {}",
            profile.display()
        ));
    }
    Ok(profile)
}

fn detect_profile(args: &MigrateArgs) -> Result<PathBuf, String> {
    if let Some(override_path) = &args.profile {
        if override_path.is_dir() {
            return Ok(override_path.clone());
        }
        return Err(format!(
            "Profile directory not found: {}",
            override_path.display()
        ));
    }
    match args.browser.as_str() {
        "firefox" => detect_firefox_profile(),
        "chrome" | "brave" | "edge" => detect_chromium_profile(&args.browser),
        other => Err(format!("Unsupported browser: {other}")),
    }
}

/// A temporary copy of a locked SQLite database and any sidecar files.
struct TempSqlite {
    dir: PathBuf,
    path: PathBuf,
}

impl Drop for TempSqlite {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn copy_sqlite_for_read(source: &Path) -> Result<TempSqlite, String> {
    if !source.is_file() {
        return Err(format!(
            "SQLite database not found: {}",
            source.display()
        ));
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = env::temp_dir().join(format!(
        "Aegisium-migrate-{}-{stamp}",
        std::process::id()
    ));
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create temporary migration directory: {e}"))?;
    let file_name = source
        .file_name()
        .unwrap_or_else(|| OsStr::new("migrate.sqlite"));
    let dest = dir.join(file_name);
    fs::copy(source, &dest).map_err(|e| {
        format!(
            "Could not copy locked SQLite database {}: {e}",
            source.display()
        )
    })?;
    // SQLite WAL databases may keep recent data in -wal. Copying the sidecars
    // alongside the main file lets SQLite replay them on the temporary copy.
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut side_source = source.as_os_str().to_os_string();
        side_source.push(suffix);
        let side_source = PathBuf::from(side_source);
        if !side_source.is_file() {
            continue;
        }
        let mut side_dest = dest.as_os_str().to_os_string();
        side_dest.push(suffix);
        let _ = fs::copy(&side_source, PathBuf::from(side_dest));
    }
    Ok(TempSqlite { dir, path: dest })
}

fn unix_secs_from_micros(micros: i64) -> i64 {
    if micros <= 0 {
        0
    } else {
        micros / 1_000_000
    }
}

fn webkit_us_to_unix_secs(us: i64) -> i64 {
    if us <= 0 {
        return 0;
    }
    let secs = (us / 1_000_000) - WEBKIT_EPOCH_DELTA_SECS;
    secs.max(0)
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

fn display_title(title: &str, url: &str) -> String {
    let trimmed = title.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let host = host_of_url(url).trim();
    if !host.is_empty() {
        return host.to_string();
    }
    url.trim().to_string()
}

// ---------------------------------------------------------------------------
// Firefox (places.sqlite)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct FirefoxBookmarkNode {
    parent: i64,
    title: String,
    kind: i64,
}

fn firefox_folder_path(nodes: &HashMap<i64, FirefoxBookmarkNode>, parent: i64) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current = parent;
    let mut seen: HashSet<i64> = HashSet::new();
    while current != 0 && seen.insert(current) {
        let Some(node) = nodes.get(&current) else {
            break;
        };
        // Firefox moz_bookmarks types: 1 = bookmark, 2 = folder, 3 = separator.
        // Only folders contribute to the saved-page folder path.
        if node.kind != 2 {
            break;
        }
        let title = node.title.trim();
        if !title.is_empty() && !title.eq_ignore_ascii_case("root") {
            parts.push(title.to_string());
        }
        current = node.parent;
    }
    parts.reverse();
    parts.join("/")
}

fn extract_firefox_bookmarks(conn: &Connection) -> Result<Vec<Bookmark>, String> {
    let mut places: HashMap<i64, (String, String)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, COALESCE(url, ''), COALESCE(title, '') FROM moz_places")
            .map_err(|e| format!("Could not read Firefox places table: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("Could not query Firefox places table: {e}"))?;
        for row in rows {
            let (id, url, title) =
                row.map_err(|e| format!("Could not read Firefox place row: {e}"))?;
            places.insert(id, (url, title));
        }
    }

    // (id, type, parent, position, dateAdded, title, fk)
    let mut raw: Vec<(i64, i64, i64, i64, i64, String, Option<i64>)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, COALESCE(type, 0), COALESCE(parent, 0), COALESCE(position, 0),
                        COALESCE(dateAdded, 0), COALESCE(title, ''), fk
                 FROM moz_bookmarks",
            )
            .map_err(|e| format!("Could not read Firefox bookmarks table: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            })
            .map_err(|e| format!("Could not query Firefox bookmarks table: {e}"))?;
        for row in rows {
            raw.push(row.map_err(|e| format!("Could not read Firefox bookmark row: {e}"))?);
        }
    }

    let mut nodes: HashMap<i64, FirefoxBookmarkNode> = HashMap::new();
    for (id, kind, parent, _position, _date_added, title, _fk) in &raw {
        nodes.insert(
            *id,
            FirefoxBookmarkNode {
                parent: *parent,
                title: title.clone(),
                kind: *kind,
            },
        );
    }

    let mut bookmarks = Vec::new();
    for (_id, kind, parent, position, date_added, title, fk) in raw {
        if kind != 1 {
            continue;
        }
        let Some(place_id) = fk else {
            continue;
        };
        let Some((url, place_title)) = places.get(&place_id) else {
            continue;
        };
        if !is_http_url(url) {
            continue;
        }
        let bookmark_title = if title.trim().is_empty() {
            display_title(place_title, url)
        } else {
            display_title(&title, url)
        };
        bookmarks.push(Bookmark {
            title: bookmark_title,
            url: url.trim().to_string(),
            folder: firefox_folder_path(&nodes, parent),
            date_added: unix_secs_from_micros(date_added),
            position,
            source: "firefox".to_string(),
        });
    }
    Ok(bookmarks)
}

fn extract_firefox_history(conn: &Connection) -> Result<Vec<HistoryEntry>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(url, ''), COALESCE(title, ''), COALESCE(visit_count, 0),
                    COALESCE(last_visit_date, 0)
             FROM moz_places
             WHERE COALESCE(hidden, 0) = 0
             ORDER BY visit_count DESC, last_visit_date DESC
             LIMIT ?1",
        )
        .map_err(|e| format!("Could not read Firefox history: {e}"))?;
    let rows = stmt
        .query_map([MAX_HISTORY_ROWS as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| format!("Could not query Firefox history: {e}"))?;
    let mut history = Vec::new();
    for row in rows {
        let (url, title, visit_count, last_visit_date) =
            row.map_err(|e| format!("Could not read Firefox history row: {e}"))?;
        if !is_http_url(&url) {
            continue;
        }
        history.push(HistoryEntry {
            title: display_title(&title, &url),
            url: url.trim().to_string(),
            visit_count: visit_count.max(0),
            last_visit: unix_secs_from_micros(last_visit_date),
            source: "firefox".to_string(),
        });
    }
    Ok(history)
}

fn migrate_firefox_profile(profile: &Path) -> Result<(Vec<Bookmark>, Vec<HistoryEntry>), String> {
    let source = profile.join("places.sqlite");
    let copy = copy_sqlite_for_read(&source)?;
    let conn = Connection::open(&copy.path)
        .map_err(|e| format!("Could not open copied Firefox places database: {e}"))?;
    let bookmarks = extract_firefox_bookmarks(&conn)?;
    let history = extract_firefox_history(&conn)?;
    drop(conn);
    drop(copy);
    Ok((bookmarks, history))
}

// ---------------------------------------------------------------------------
// Chromium (Chrome / Brave / Edge)
// ---------------------------------------------------------------------------

fn value_as_i64(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
}

fn walk_chromium_bookmark_node(
    node: &Value,
    path: &mut Vec<String>,
    position: i64,
    source: &str,
    out: &mut Vec<Bookmark>,
) {
    let Some(object) = node.as_object() else {
        return;
    };
    let kind = object
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let name = object
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if kind == "url" {
        let Some(url) = object.get("url").and_then(|v| v.as_str()) else {
            return;
        };
        if !is_http_url(url) {
            return;
        }
        let date_added = object
            .get("date_added")
            .and_then(value_as_i64)
            .map(webkit_us_to_unix_secs)
            .unwrap_or(0);
        out.push(Bookmark {
            title: display_title(&name, url),
            url: url.trim().to_string(),
            folder: path.join("/"),
            date_added,
            position,
            source: source.to_string(),
        });
        return;
    }

    let pushed = !name.is_empty() && !name.eq_ignore_ascii_case("root");
    if pushed {
        path.push(name);
    }
    if let Some(children) = object.get("children").and_then(|v| v.as_array()) {
        for (index, child) in children.iter().enumerate() {
            walk_chromium_bookmark_node(child, path, index as i64, source, out);
        }
    }
    if pushed {
        path.pop();
    }
}

fn extract_chromium_bookmarks(path: &Path, source: &str) -> Result<Vec<Bookmark>, String> {
    let raw = fs::read_to_string(path).map_err(|e| {
        format!(
            "Could not read Chromium bookmarks file {}: {e}",
            path.display()
        )
    })?;
    let root: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Chromium bookmarks file is not valid JSON: {e}"))?;
    let Some(roots) = root.get("roots").and_then(|v| v.as_object()) else {
        return Err("Chromium bookmarks file has no roots object".to_string());
    };
    let mut out = Vec::new();
    for node in roots.values() {
        if node.is_object() {
            let mut folder_path: Vec<String> = Vec::new();
            walk_chromium_bookmark_node(node, &mut folder_path, 0, source, &mut out);
        }
    }
    Ok(out)
}

fn extract_chromium_history(conn: &Connection, source: &str) -> Result<Vec<HistoryEntry>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(url, ''), COALESCE(title, ''), COALESCE(visit_count, 0),
                    COALESCE(last_visit_time, 0)
             FROM urls
             WHERE COALESCE(hidden, 0) = 0
             ORDER BY visit_count DESC, last_visit_time DESC
             LIMIT ?1",
        )
        .map_err(|e| format!("Could not read Chromium history: {e}"))?;
    let rows = stmt
        .query_map([MAX_HISTORY_ROWS as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| format!("Could not query Chromium history: {e}"))?;
    let mut history = Vec::new();
    for row in rows {
        let (url, title, visit_count, last_visit_time) =
            row.map_err(|e| format!("Could not read Chromium history row: {e}"))?;
        if !is_http_url(&url) {
            continue;
        }
        history.push(HistoryEntry {
            title: display_title(&title, &url),
            url: url.trim().to_string(),
            visit_count: visit_count.max(0),
            last_visit: webkit_us_to_unix_secs(last_visit_time),
            source: source.to_string(),
        });
    }
    Ok(history)
}

fn migrate_chromium_profile(
    profile: &Path,
    source: &str,
) -> Result<(Vec<Bookmark>, Vec<HistoryEntry>), String> {
    let bookmarks_path = profile.join("Bookmarks");
    let history_path = profile.join("History");
    if !bookmarks_path.is_file() && !history_path.is_file() {
        return Err(format!(
            "No Bookmarks or History file found in {} profile {}",
            source,
            profile.display()
        ));
    }

    let bookmarks = if bookmarks_path.is_file() {
        extract_chromium_bookmarks(&bookmarks_path, source)?
    } else {
        elog!(
            "[Aegisium] no Chromium Bookmarks file at {}; skipping saved pages",
            bookmarks_path.display()
        );
        Vec::new()
    };

    let history = if history_path.is_file() {
        let copy = copy_sqlite_for_read(&history_path)?;
        let conn = Connection::open(&copy.path)
            .map_err(|e| format!("Could not open copied Chromium history database: {e}"))?;
        let rows = extract_chromium_history(&conn, source)?;
        drop(conn);
        drop(copy);
        rows
    } else {
        elog!(
            "[Aegisium] no Chromium History file at {}; skipping history",
            history_path.display()
        );
        Vec::new()
    };

    Ok((bookmarks, history))
}

// ---------------------------------------------------------------------------
// Native Messaging + CLI entry points
// ---------------------------------------------------------------------------

/// Result of migrating one local browser profile into an unlocked vault.
pub struct MigrationSummary {
    pub browser: String,
    pub profile: String,
    pub bookmarks_extracted: usize,
    pub history_extracted: usize,
    pub bookmarks_added: usize,
    pub bookmarks_total: usize,
    pub history_added: usize,
    pub history_updated: usize,
    pub history_total: usize,
}

/// Detect the default Windows profile for `browser`, extract its local
/// bookmarks and history, and merge them into an already-unlocked `vault`.
/// The vault stays unlocked so the caller can continue onboarding.
pub fn migrate_profile_into_vault(
    vault: &mut Vault,
    browser: &str,
) -> Result<MigrationSummary, String> {
    let browser = browser.trim().to_ascii_lowercase();
    if !matches!(browser.as_str(), "firefox" | "chrome" | "brave" | "edge") {
        return Err(format!(
            "Unsupported browser '{browser}'. Use firefox, chrome, brave, or edge."
        ));
    }
    if vault.is_locked() {
        return Err("Vault is locked".to_string());
    }
    let args = MigrateArgs {
        browser: browser.clone(),
        passwords_csv: None,
        profile: None,
    };
    let profile = detect_profile(&args)?;
    elog!(
        "[Aegisium] migrating from {} profile: {}",
        browser,
        profile.display()
    );
    let (bookmarks, history) = if browser == "firefox" {
        migrate_firefox_profile(&profile)?
    } else {
        migrate_chromium_profile(&profile, &browser)?
    };
    let bookmarks_extracted = bookmarks.len();
    let history_extracted = history.len();
    elog!(
        "[Aegisium] extracted {} saved page(s) and {} history entr{}",
        bookmarks_extracted,
        history_extracted,
        if history_extracted == 1 { "y" } else { "ies" }
    );

    let (bookmarks_added, bookmarks_total) = vault.merge_bookmarks(bookmarks)?;
    let (history_added, history_updated, history_total) = vault.merge_history(history)?;
    elog!(
        "[Aegisium] native migration complete for {browser}: {} saved page(s) (+{bookmarks_added}), {} history entr{} (+{history_added}, {history_updated} updated)",
        bookmarks_total,
        history_total,
        if history_total == 1 { "y" } else { "ies" }
    );
    Ok(MigrationSummary {
        browser,
        profile: profile.display().to_string(),
        bookmarks_extracted,
        history_extracted,
        bookmarks_added,
        bookmarks_total,
        history_added,
        history_updated,
        history_total,
    })
}

/// Import from a profile selected in the desktop onboarding UI. The selected
/// profile is treated as read-only; parsing still uses the same safe-copy
/// routines as the command-line migrator. Passwords are accepted only from an
/// explicit CSV export and are inserted into the already-unlocked vault.
pub fn migrate_profile_into_vault_from(
    vault: &mut Vault,
    browser: &str,
    selected_profile: Option<&Path>,
    passwords_csv: Option<&Path>,
) -> Result<MigrationSummary, String> {
    let browser = browser.trim().to_ascii_lowercase();
    if !matches!(browser.as_str(), "firefox" | "chrome" | "brave" | "edge") {
        return Err(format!("Unsupported browser '{browser}'. Use firefox, chrome, brave, or edge."));
    }
    if vault.is_locked() {
        return Err("Unlock the vault before importing a profile.".to_string());
    }
    let profile = if let Some(path) = selected_profile {
        if !path.is_dir() {
            return Err(format!("Profile directory not found: {}", path.display()));
        }
        path.to_path_buf()
    } else {
        detect_profile(&MigrateArgs { browser: browser.clone(), passwords_csv: None, profile: None })?
    };
    let mut parsed_csv = match passwords_csv {
        Some(path) => {
            if !path.is_file() {
                return Err(format!("Passwords CSV file not found: {}", path.display()));
            }
            Some(parse_passwords_csv(path)?)
        }
        None => None,
    };
    let (bookmarks, history) = if browser == "firefox" {
        migrate_firefox_profile(&profile)?
    } else {
        migrate_chromium_profile(&profile, &browser)?
    };
    let bookmarks_extracted = bookmarks.len();
    let history_extracted = history.len();
    let credentials_imported = if let Some(csv) = parsed_csv.as_mut() {
        let count = csv.rows.len();
        vault.save_credentials_bulk(&csv.rows)?;
        csv.rows.clear();
        count
    } else { 0 };
    let (bookmarks_added, bookmarks_total) = vault.merge_bookmarks(bookmarks)?;
    let (history_added, history_updated, history_total) = vault.merge_history(history)?;
    elog!("[Aegisium] imported {credentials_imported} credential(s), {bookmarks_total} bookmark(s), and {history_total} history entr{} from {}", if history_total == 1 { "y" } else { "ies" }, profile.display());
    Ok(MigrationSummary {
        browser,
        profile: profile.display().to_string(),
        bookmarks_extracted,
        history_extracted,
        bookmarks_added,
        bookmarks_total,
        history_added,
        history_updated,
        history_total,
    })
}

pub fn run_cli(args: &[String], db_path: &Path) -> Result<(), String> {
    let parsed = parse_args(args)?;
    if let Some(csv_path) = &parsed.passwords_csv {
        if !csv_path.is_file() {
            return Err(format!(
                "Passwords CSV file not found: {}",
                csv_path.display()
            ));
        }
    }

    let profile = detect_profile(&parsed)?;
    elog!(
        "[Aegisium] migrating from {} profile: {}",
        parsed.browser,
        profile.display()
    );

    let (bookmarks, history) = if parsed.browser == "firefox" {
        migrate_firefox_profile(&profile)?
    } else {
        migrate_chromium_profile(&profile, &parsed.browser)?
    };
    elog!(
        "[Aegisium] extracted {} saved page(s) and {} history entr{}",
        bookmarks.len(),
        history.len(),
        if history.len() == 1 { "y" } else { "ies" }
    );

    // Parse the password CSV before unlocking so malformed files fail early.
    let mut parsed_csv = match &parsed.passwords_csv {
        Some(csv_path) => Some(parse_passwords_csv(csv_path)?),
        None => None,
    };

    let mut vault = Vault::open(db_path)?;
    elog!("[Aegisium] browser migration into {}", db_path.display());
    let passphrase = read_master_passphrase()?;
    vault
        .unlock(&passphrase)
        .map_err(|e| format!("Could not unlock vault: {e}"))?;
    drop(passphrase);

    if let Some(csv) = parsed_csv.as_mut() {
        let accepted = csv.rows.len();
        if accepted > 0 {
            let result = vault.save_credentials_bulk(&csv.rows);
            csv.rows.clear();
            result?;
        } else {
            csv.rows.clear();
        }
        elog!(
            "[Aegisium] imported {accepted} credential(s) from {} data rows ({} skipped)",
            csv.total_rows, csv.skipped_rows
        );
    }

    let (bookmarks_added, bookmarks_total) = vault.merge_bookmarks(bookmarks)?;
    let (history_added, history_updated, history_total) = vault.merge_history(history)?;
    let entries = vault.entry_count();
    vault.lock();

    elog!(
        "[Aegisium] migration complete: {entries} credential(s), {bookmarks_total} saved page(s) (+{bookmarks_added}), {history_total} history entr{} (+{history_added}, {history_updated} updated)",
        if history_total == 1 { "y" } else { "ies" }
    );
    Ok(())
}

