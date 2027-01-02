//! The persistent bot team (docs/design/bot-team/).
//!
//! host-core owns every team row and every rights check. A bot is a profile
//! plus a chain of ordinary durable sessions ("parts") tagged in `team_parts`.
//! The caller of a team tool is resolved from its session, never from the
//! arguments the model sent.

mod bots;
mod context;
mod import;
pub mod migrations;
mod models;
mod parts;
mod rights;
mod settings;
#[cfg(test)]
mod tests;
mod tools;
/// The work domain owns report timing for team traffic: the collaboration
/// settle hook asks it, so a parent's receipt waits for open children
/// (02-architecture §7.2, 03-features §4.2).
pub mod work;

pub use bots::{Bot, BotPatch, NewBot};
pub use context::context_for_session;
pub use import::{
    dismiss_pi_bot_store, import_pi_bot_store, pi_bot_store_status, PiBotImportReport,
    PiBotStoreStatus,
};
pub use parts::{
    attach, ensure_agent_mode, ensure_deletable, is_part, open_conversation, TeamBinding,
};
pub use rights::Actor;
pub use settings::{SettingsPatch, TeamSettings};
pub use work::TEAM_PRINCIPAL;

/// The team's kv namespace, shared by the store records the import reads and
/// the lead bot's id.
pub(super) const KV_NS: &str = "team";
pub use tools::{
    delegation_loop, ensure_unchanged, execute, instruction_change, work_dir_request,
    DelegationLoop, InstructionChange, WorkDirRequest,
};

/// Work items for the user surface (work cards): one bot's, or the whole
/// team's when no bot is named.
pub fn list_work_for_user(db: &Database, bot_id: Option<&str>) -> TeamResult<serde_json::Value> {
    migrations::require_available(db.conn())?;
    work::list_for_user(db, bot_id)
}

/// The user cancels work the same way a delegator does (03 §4.1).
pub fn cancel_work(
    db: &Database,
    actor: &Actor,
    work_id: &str,
    reason: Option<&str>,
) -> TeamResult<serde_json::Value> {
    migrations::require_available(db.conn())?;
    work::cancel_work(db, actor, work_id, reason)
}

/// What main's team delivery wakes: queued team tasks with their riding notes.
pub fn deliverable_work(db: &Database) -> TeamResult<serde_json::Value> {
    migrations::require_available(db.conn())?;
    work::deliverable(db)
}

/// The per-turn file root of the work a session message rides (02 §7.3), for
/// main's prompt injection. `None` on every ordinary message.
pub fn work_dir_for_message(db: &Database, message_id: &str) -> TeamResult<Option<String>> {
    migrations::require_available(db.conn())?;
    work::work_dir_for_message(db, message_id)
}

use crate::db::Database;

/// A refusal or failure with a stable code. The model sees only the message,
/// so the message says what to do next.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct TeamError {
    pub code: &'static str,
    pub message: String,
}

impl TeamError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("TEAM_INVALID_ARGUMENT", message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("TEAM_FORBIDDEN", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("TEAM_NOT_FOUND", message)
    }
}

impl From<anyhow::Error> for TeamError {
    fn from(error: anyhow::Error) -> Self {
        Self::new("INTERNAL", error.to_string())
    }
}

impl From<rusqlite::Error> for TeamError {
    fn from(error: rusqlite::Error) -> Self {
        Self::new("INTERNAL", error.to_string())
    }
}

pub type TeamResult<T> = Result<T, TeamError>;

/// The bots, creating the lead (and with it the team) when the team is empty.
pub fn open(db: &Database) -> TeamResult<Vec<Bot>> {
    migrations::require_available(db.conn())?;
    bots::ensure_lead(db)?;
    bots::list(db)
}

pub fn list_bots(db: &Database) -> TeamResult<Vec<Bot>> {
    migrations::require_available(db.conn())?;
    bots::list(db)
}

pub fn get_bot(db: &Database, id: &str) -> TeamResult<Bot> {
    migrations::require_available(db.conn())?;
    bots::get(db, id)
}

pub fn create_bot(
    db: &Database,
    secrets: &crate::secrets::SecretStore,
    actor: &Actor,
    input: NewBot,
) -> TeamResult<Bot> {
    migrations::require_available(db.conn())?;
    bots::create(db, secrets, actor, input)
}

pub fn update_bot(
    db: &Database,
    secrets: &crate::secrets::SecretStore,
    actor: &Actor,
    id: &str,
    patch: BotPatch,
) -> TeamResult<Bot> {
    migrations::require_available(db.conn())?;
    bots::update(db, secrets, actor, id, patch)
}

pub fn delete_bot(db: &Database, actor: &Actor, id: &str) -> TeamResult<()> {
    migrations::require_available(db.conn())?;
    bots::delete(db, actor, id)
}

pub fn restore_bot(db: &Database, actor: &Actor, id: &str) -> TeamResult<Bot> {
    migrations::require_available(db.conn())?;
    bots::restore(db, actor, id)
}

pub fn purge_bot(db: &Database, actor: &Actor, id: &str) -> TeamResult<()> {
    migrations::require_available(db.conn())?;
    bots::purge(db, actor, id)
}

pub fn list_deleted_bots(db: &Database) -> TeamResult<Vec<Bot>> {
    migrations::require_available(db.conn())?;
    bots::list_deleted(db)
}

pub fn get_settings(db: &Database) -> TeamResult<TeamSettings> {
    migrations::require_available(db.conn())?;
    settings::get(db)
}

pub fn set_settings(
    db: &Database,
    secrets: &crate::secrets::SecretStore,
    patch: SettingsPatch,
) -> TeamResult<TeamSettings> {
    migrations::require_available(db.conn())?;
    settings::set(db, secrets, patch)
}
