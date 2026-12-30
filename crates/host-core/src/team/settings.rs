//! Team-wide settings, stored in `team_settings` (schema v1).
//!
//! One row per setting; every field is optional so a missing row means
//! "unset" and the app default applies (03-features §2.2).

use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde::Serialize;

use super::models;
use super::TeamResult;
use crate::db::Database;
use crate::secrets::SecretStore;

const DEFAULT_MODEL_KEY: &str = "default_model";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSettings {
    /// `providerId/modelId` of the model a new bot gets when its creator
    /// names none. Unset means the app default model.
    pub default_model: Option<String>,
}

impl Default for TeamSettings {
    fn default() -> Self {
        Self {
            default_model: None,
        }
    }
}

/// A missing field is left unchanged; an empty string clears the value,
/// the same convention `BotPatch` uses.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    pub default_model: Option<String>,
}

fn read(db: &Database, key: &str) -> TeamResult<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT value FROM team_settings WHERE key = ?1")?
        .query_row([key], |row| row.get(0))
        .optional()?)
}

pub(super) fn get(db: &Database) -> TeamResult<TeamSettings> {
    let default_model = read(db, DEFAULT_MODEL_KEY)?;
    Ok(TeamSettings { default_model })
}

pub(super) fn set(
    db: &Database,
    secrets: &SecretStore,
    patch: SettingsPatch,
) -> TeamResult<TeamSettings> {
    let model = match patch.default_model.as_deref().map(str::trim) {
        Some(key) if !key.is_empty() => Some(models::resolve(db, secrets, key)?),
        _ => None,
    };
    let tx = db.conn().unchecked_transaction()?;
    match &model {
        Some(model) => {
            tx.execute(
                "INSERT INTO team_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (
                    DEFAULT_MODEL_KEY,
                    format!("{}/{}", model.provider_id, model.model_id).as_str(),
                ),
            )?;
        }
        None => {
            tx.execute(
                "DELETE FROM team_settings WHERE key = ?1",
                [DEFAULT_MODEL_KEY],
            )?;
        }
    }
    tx.commit()?;
    get(db)
}

/// The model key a new bot gets when its creator names none, if the team
/// has one. The caller resolves it against ready models; a stored key that
/// is no longer ready falls back to the app default instead of failing the
/// creation (03-features §2.2 names TEAM_MODEL_UNAVAILABLE only for a model
/// the creator named explicitly).
pub(super) fn default_model(db: &Database) -> TeamResult<Option<String>> {
    read(db, DEFAULT_MODEL_KEY)
}
