//! One-time import from the PI Bot plugin prototype
//! (docs/design/bot-team/02-architecture.md §10). The plugin's `bots.json`
//! stores are read, never written: every record whose session is still live
//! becomes a bot that adopts that session as its first conversation part, and
//! the files are left untouched. Lead sessions are not bound; they simply stay
//! ordinary sessions once the plugin is retired.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::{bots, migrations, parts, Actor, NewBot, TeamResult};
use crate::db::Database;
use crate::secrets::SecretStore;

/// The prototype existed under two plugin ids; both stores are read.
const PLUGIN_IDS: [&str; 2] = ["local.pi-bot", "io.github.hyy12345678.pi-bot"];
const STORE_FILE: &str = "bots.json";
const KV_NS: &str = "team";
const KV_DISMISSED: &str = "import.piBotStore.dismissed";

/// What the onboarding card needs to know about the plugin store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiBotStoreStatus {
    /// A plugin store file exists at all.
    pub available: bool,
    /// Records whose session is live and not yet a bot's part.
    pub importable: usize,
    /// The user imported or dismissed the card; it never shows again.
    pub dismissed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedBot {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedBot {
    pub name: String,
    /// Stable machine reason; the renderer words it for the user.
    pub reason: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PiBotImportReport {
    pub imported: Vec<ImportedBot>,
    pub skipped: Vec<SkippedBot>,
}

/// One record of the plugin's `bots.json`, as the retired prototype wrote
/// it (`sanitizeRecord` in its `main.js`; the plugin was removed in P1d and
/// the format survives in the stores users still have on disk). Only the fields the
/// import maps onto a bot profile are read; unknown fields are ignored, and a
/// record without the required fields is skipped, exactly as the plugin itself
/// skipped unwritable records.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginBot {
    name: String,
    role: String,
    #[serde(default)]
    persona: String,
    session_id: String,
    #[serde(default)]
    model_key: Option<String>,
    #[serde(default)]
    thinking_level: Option<String>,
}

fn store_path(data_dir: &Path, plugin_id: &str) -> std::path::PathBuf {
    data_dir
        .join("plugins")
        .join("data")
        .join(plugin_id)
        .join(STORE_FILE)
}

/// Both stores, in plugin-id order. Unreadable files and malformed records are
/// skipped, never fatal: the import must not fail because one record is odd.
fn read_records(data_dir: &Path) -> Vec<PluginBot> {
    let mut records = Vec::new();
    for plugin_id in PLUGIN_IDS {
        let Ok(raw) = std::fs::read_to_string(store_path(data_dir, plugin_id)) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(entries) = parsed.get("bots").and_then(|bots| bots.as_array()) else {
            continue;
        };
        for entry in entries {
            if let Ok(record) = serde_json::from_value::<PluginBot>(entry.clone()) {
                if !record.name.trim().is_empty() && !record.session_id.trim().is_empty() {
                    records.push(record);
                }
            }
        }
    }
    records
}

/// A session the user can still open: present and not soft-deleted.
fn session_is_live(db: &Database, session_id: &str) -> TeamResult<bool> {
    let live: bool = db.conn().query_row(
        "SELECT EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![session_id],
        |row| row.get(0),
    )?;
    Ok(live)
}

fn is_dismissed(db: &Database) -> bool {
    db.kv_get(KV_NS, KV_DISMISSED)
        .ok()
        .flatten()
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

fn set_dismissed(db: &Database) -> TeamResult<()> {
    db.kv_set(KV_NS, KV_DISMISSED, &serde_json::json!(true))
        .map_err(Into::into)
}

/// What the onboarding card shows: importable records, unless the user already
/// imported or dismissed it.
pub fn pi_bot_store_status(db: &Database, data_dir: &Path) -> TeamResult<PiBotStoreStatus> {
    migrations::require_available(db.conn())?;
    let available = PLUGIN_IDS
        .iter()
        .any(|plugin_id| store_path(data_dir, plugin_id).is_file());
    let mut importable = 0;
    if available {
        importable = live_unbound(db, read_records(data_dir))?.len();
    }
    Ok(PiBotStoreStatus {
        available,
        importable,
        dismissed: is_dismissed(db),
    })
}

/// The user asked not to import; the card never shows again.
pub fn dismiss_pi_bot_store(db: &Database) -> TeamResult<()> {
    migrations::require_available(db.conn())?;
    set_dismissed(db)
}

/// Records whose session is live and not already a bot's part, one per session.
fn live_unbound(db: &Database, records: Vec<PluginBot>) -> TeamResult<Vec<PluginBot>> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut live = Vec::new();
    for record in records {
        if !seen.insert(record.session_id.clone()) {
            continue;
        }
        if parts::is_part(db, &record.session_id)? {
            continue;
        }
        if !session_is_live(db, &record.session_id)? {
            continue;
        }
        live.push(record);
    }
    Ok(live)
}

/// A per-record failure that only loses that one record. Anything else aborts
/// the whole import.
fn skip_reason(error: &super::TeamError) -> Option<&'static str> {
    match error.code {
        "TEAM_NAME_TAKEN" => Some("name-taken"),
        "TEAM_INVALID_ARGUMENT" => Some("invalid"),
        "TEAM_LIMIT" => Some("limit"),
        _ => None,
    }
}

/// Import every live plugin bot as a team bot that adopts its session as part
/// one. The store files are never modified; re-running skips sessions that are
/// already parts, so the import is idempotent.
pub fn import_pi_bot_store(
    db: &Database,
    secrets: &SecretStore,
    data_dir: &Path,
) -> TeamResult<PiBotImportReport> {
    migrations::require_available(db.conn())?;
    let mut report = PiBotImportReport::default();
    let mut seen: HashSet<String> = HashSet::new();
    for record in read_records(data_dir) {
        let skipped = |name: String, reason: &'static str| SkippedBot { name, reason };
        if !seen.insert(record.session_id.clone()) {
            report
                .skipped
                .push(skipped(record.name.clone(), "duplicate"));
            continue;
        }
        if parts::is_part(db, &record.session_id)? {
            report
                .skipped
                .push(skipped(record.name.clone(), "already-imported"));
            continue;
        }
        if !session_is_live(db, &record.session_id)? {
            report
                .skipped
                .push(skipped(record.name.clone(), "session-gone"));
            continue;
        }
        let input = |model: Option<String>| NewBot {
            name: record.name.clone(),
            role: record.role.clone(),
            // The plugin's persona is the bot's standing instructions.
            instructions: Some(record.persona.clone()),
            model,
            thinking_level: record.thinking_level.clone(),
            folder: None,
            section: None,
            color: None,
            is_main: None,
            permission_mode: None,
        };
        let user = Actor::User;
        let created = match bots::create_with_part_one(
            db,
            secrets,
            &user,
            input(record.model_key.clone()),
            &record.session_id,
        ) {
            Ok(bot) => Some(bot),
            // A model the plugin pinned that is no longer configured falls
            // back to the team default instead of failing the import.
            Err(error) if error.code == "TEAM_MODEL_UNAVAILABLE" => {
                match bots::create_with_part_one(
                    db,
                    secrets,
                    &user,
                    input(None),
                    &record.session_id,
                ) {
                    Ok(bot) => Some(bot),
                    Err(retry) => match skip_reason(&retry) {
                        Some(reason) => {
                            report.skipped.push(skipped(record.name.clone(), reason));
                            None
                        }
                        None => return Err(retry),
                    },
                }
            }
            Err(error) => match skip_reason(&error) {
                Some(reason) => {
                    report.skipped.push(skipped(record.name.clone(), reason));
                    None
                }
                None => return Err(error),
            },
        };
        if let Some(created) = created {
            report.imported.push(ImportedBot {
                id: created.id,
                name: created.name,
            });
        }
    }
    // One-time card: an import, even a partial one, settles it.
    set_dismissed(db)?;
    Ok(report)
}
