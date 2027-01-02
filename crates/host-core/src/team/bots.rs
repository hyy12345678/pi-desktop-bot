//! Bot profiles. The profile is the source of truth: an update applies model,
//! thinking level, preset and name to the bot's active conversation in the same
//! transaction.

use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::rights::{self, Actor};
use super::{models, parts, settings, TeamError, TeamResult};
use crate::db::{now_ms, Database, REMOTE_PROJECT_PREFIX};
use crate::secrets::SecretStore;
use crate::sessions;

pub(super) const MAX_LIVE_BOTS: i64 = 64;
const MAX_NAME_CHARS: usize = 48;
const MAX_ROLE_CHARS: usize = 80;
const MAX_INSTRUCTION_CHARS: usize = 8_000;
const MAX_SECTION_CHARS: usize = 48;
const MAX_COLOR_CHARS: usize = 32;
/// New bots ask before every action; they never inherit the creator's preset.
const NEW_BOT_PERMISSION_MODE: &str = "ask";

pub(super) const CHIEF_NAME: &str = "Chief";
const CHIEF_ROLE: &str = "Team lead";
const CHIEF_INSTRUCTIONS: &str = "You lead the user's bot team. Create and adjust bots when the user asks. Keep each bot focused on one job and give it clear standing instructions. When asked about the team, report what each bot is for and what it is doing.";
/// The kv key holding the lead bot's id, under the team namespace.
pub(super) const KV_LEAD: &str = "leadBotId";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub role: String,
    pub color: Option<String>,
    pub instructions: String,
    pub is_main: bool,
    /// True only for the team's lead: the Chief that `ensure_lead` created or
    /// adopted. The lead cannot be deleted or demoted, so the team always has
    /// a working Main Bot.
    pub is_lead: bool,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub thinking_level: Option<String>,
    pub permission_mode: String,
    pub project_path: Option<String>,
    pub section: Option<String>,
    pub revision: i64,
    /// The active private conversation.
    pub session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Bot {
    pub(super) fn model_key(&self) -> Option<String> {
        Some(format!(
            "{}/{}",
            self.provider_id.as_deref()?,
            self.model_id.as_deref()?
        ))
    }
}

/// `model` is a `providerId/modelId` key; `folder` is the path of a project the
/// user has already opened. An empty string means "none".
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewBot {
    pub name: String,
    pub role: String,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub folder: Option<String>,
    pub section: Option<String>,
    pub color: Option<String>,
    /// User only.
    pub is_main: Option<bool>,
    /// User only.
    pub permission_mode: Option<String>,
}

/// A missing field is left unchanged; an empty string clears an optional one.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotPatch {
    pub name: Option<String>,
    pub role: Option<String>,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub folder: Option<String>,
    pub section: Option<String>,
    pub color: Option<String>,
    /// User only.
    pub is_main: Option<bool>,
    /// User only.
    pub permission_mode: Option<String>,
}

const BOT_SELECT: &str = "SELECT b.id, b.name, b.role, b.color, b.instructions, b.is_main,
        b.provider_id, b.model_id, b.thinking_level, b.permission_mode, p.path,
        b.sort_section, b.revision, tp.session_id, b.created_at, b.updated_at
   FROM team_bots b
   LEFT JOIN projects p ON p.id = b.project_id
   LEFT JOIN team_parts tp
     ON tp.bot_id = b.id AND tp.group_id IS NULL AND tp.state = 'active'
  WHERE b.deleted_at IS NULL";

fn from_row(row: &Row<'_>) -> rusqlite::Result<Bot> {
    Ok(Bot {
        id: row.get(0)?,
        name: row.get(1)?,
        role: row.get(2)?,
        color: row.get(3)?,
        instructions: row.get(4)?,
        is_main: row.get(5)?,
        is_lead: false,
        provider_id: row.get(6)?,
        model_id: row.get(7)?,
        thinking_level: row.get(8)?,
        permission_mode: row.get(9)?,
        project_path: row.get(10)?,
        section: row.get(11)?,
        revision: row.get(12)?,
        session_id: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

pub(super) fn list(db: &Database) -> TeamResult<Vec<Bot>> {
    let sql = format!("{BOT_SELECT} ORDER BY b.is_main DESC, b.sort_index, b.created_at, b.id");
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let bots = stmt
        .query_map([], from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    mark_lead(db, bots)
}

/// The lead's id, or None while no team exists yet.
pub(super) fn lead_id(db: &Database) -> TeamResult<Option<String>> {
    Ok(db
        .kv_get(super::KV_NS, KV_LEAD)
        .ok()
        .flatten()
        .and_then(|value| value.as_str().map(str::to_string)))
}

/// Stamp `is_lead` on every read path. The kv read is one cheap lookup.
fn mark_lead(db: &Database, mut bots: Vec<Bot>) -> TeamResult<Vec<Bot>> {
    let lead = lead_id(db)?;
    if let Some(lead) = lead {
        for bot in &mut bots {
            bot.is_lead = bot.id == lead;
        }
    }
    Ok(bots)
}

pub(super) fn find(db: &Database, id: &str) -> TeamResult<Option<Bot>> {
    let sql = format!("{BOT_SELECT} AND b.id = ?1");
    let bot = db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id], from_row)
        .optional()?;
    mark_lead(db, bot.into_iter().collect()).map(|mut bots| bots.pop())
}

pub(super) fn get(db: &Database, id: &str) -> TeamResult<Bot> {
    find(db, id)?.ok_or_else(|| TeamError::not_found("bot not found"))
}

/// Names are what a model knows bots by.
pub(super) fn get_by_name(db: &Database, name: &str) -> TeamResult<Bot> {
    let name = name.trim();
    let bots = list(db)?;
    let listed: Vec<&str> = bots.iter().map(|bot| bot.name.as_str()).collect();
    let listed = listed.join(", ");
    bots.iter()
        .find(|bot| bot.name.eq_ignore_ascii_case(name))
        .cloned()
        .ok_or_else(|| TeamError::not_found(format!("No bot named \"{name}\". Bots: {listed}")))
}

pub(super) fn main_names(db: &Database) -> TeamResult<Vec<String>> {
    Ok(list(db)?
        .into_iter()
        .filter(|bot| bot.is_main)
        .map(|bot| bot.name)
        .collect())
}

fn line(value: &str, field: &str, max: usize) -> TeamResult<String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(TeamError::invalid(format!("{field} must not be empty")));
    }
    if value.chars().count() > max {
        return Err(TeamError::invalid(format!(
            "{field} must be at most {max} characters"
        )));
    }
    if value.chars().any(char::is_control) {
        return Err(TeamError::invalid(format!(
            "{field} must be a single line of plain text"
        )));
    }
    Ok(value.to_string())
}

fn optional_line(value: &str, field: &str, max: usize) -> TeamResult<Option<String>> {
    if value.trim().is_empty() {
        Ok(None)
    } else {
        line(value, field, max).map(Some)
    }
}

pub(super) fn instructions(value: &str) -> TeamResult<String> {
    let value = value.trim();
    if value.chars().count() > MAX_INSTRUCTION_CHARS {
        return Err(TeamError::invalid(format!(
            "instructions must be at most {MAX_INSTRUCTION_CHARS} characters"
        )));
    }
    Ok(value.to_string())
}

fn thinking_level(value: &str) -> TeamResult<Option<String>> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if !sessions::is_valid_thinking_level(value) {
        return Err(TeamError::invalid(format!(
            "thinking level must be one of {}",
            sessions::THINKING_LEVELS.join(", ")
        )));
    }
    Ok(Some(value.to_string()))
}

fn permission_mode(value: &str) -> TeamResult<String> {
    if !sessions::is_valid_permission_mode(value) {
        return Err(TeamError::invalid(format!(
            "permissionMode must be one of {}",
            sessions::PERMISSION_MODES.join(", ")
        )));
    }
    Ok(value.to_string())
}

/// Only folders the user has already opened as local projects. A free-form
/// path would let a bot choose what it can read.
/// A folder the user has already opened, in its canonical spelling: the gate
/// a bot's working folder and a delegation's per-turn `work_dir` share, so a
/// bot can never pick a path the user did not open.
pub fn ensure_project_folder(db: &Database, folder: &str) -> TeamResult<String> {
    let folder = folder.trim();
    if folder.starts_with(REMOTE_PROJECT_PREFIX) {
        project_id(db, folder)?;
        return Ok(folder.to_string());
    }
    let canonical = crate::db::canonical_project_path(folder)
        .ok_or_else(|| TeamError::invalid(format!("\"{folder}\" is not a usable folder path.")))?;
    project_id(db, &canonical)?;
    Ok(canonical)
}

/// One bot's workspace access set (02 §7.3): its own working folder plus the
/// current folders of the bots it created. Derived from current state, never
/// a snapshot — a child's folder change follows, and the old folder leaves.
pub fn access_set(db: &Database, bot_id: &str) -> TeamResult<Vec<String>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT p.path FROM team_bots b
         JOIN projects p ON p.id = b.project_id
         WHERE b.deleted_at IS NULL
           AND (b.id = ?1 OR b.created_by_bot_id = ?1)",
    )?;
    let set = stmt
        .query_map(params![bot_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(set)
}

fn project_id(db: &Database, folder: &str) -> TeamResult<Option<i64>> {
    let folder = folder.trim();
    if folder.is_empty() {
        return Ok(None);
    }
    if !folder.starts_with(REMOTE_PROJECT_PREFIX) {
        if let Some(id) = db.project_id_at_path(folder)? {
            return Ok(Some(id));
        }
    }
    let mut stmt = db
        .conn()
        .prepare_cached("SELECT path FROM projects ORDER BY last_opened_at DESC LIMIT 30")?;
    let known = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .filter(|path| !path.starts_with(REMOTE_PROJECT_PREFIX))
        .collect::<Vec<_>>();
    Err(TeamError::invalid(if known.is_empty() {
        "No project folder is open yet. Leave folder empty, or ask the user to open the project first.".to_string()
    } else {
        format!(
            "\"{folder}\" is not one of the user's projects. Leave folder empty or use one of: {}",
            known.join(", ")
        )
    }))
}

fn ensure_name_free(db: &Database, name: &str, except: Option<&str>) -> TeamResult<()> {
    let taken = list(db)?
        .iter()
        .any(|bot| Some(bot.id.as_str()) != except && bot.name.eq_ignore_ascii_case(name));
    if taken {
        return Err(TeamError::new(
            "TEAM_NAME_TAKEN",
            format!("A bot named \"{name}\" already exists. Pick another name or update that bot."),
        ));
    }
    Ok(())
}

/// The checked fields of a `NewBot`, shared by creation and by the plugin store
/// import, which adopts an existing session as the bot's first part.
struct ValidatedBot {
    name: String,
    role: String,
    instructions: String,
    thinking: Option<String>,
    section: Option<String>,
    color: Option<String>,
    model: Option<models::ModelRef>,
    project_id: Option<i64>,
    preset: String,
    is_main: bool,
    /// Who built the bot (02 §7): the creator's workspace access set covers
    /// the current folders of the bots it created. NULL for the user and the
    /// lead, who have no creator.
    created_by_bot_id: Option<String>,
}

fn validate_new(
    db: &Database,
    secrets: &SecretStore,
    actor: &Actor,
    input: &NewBot,
) -> TeamResult<ValidatedBot> {
    rights::may_create(actor, input, &main_names(db)?)?;
    let name = line(&input.name, "name", MAX_NAME_CHARS)?;
    let role = line(&input.role, "role", MAX_ROLE_CHARS)?;
    let instructions = instructions(input.instructions.as_deref().unwrap_or_default())?;
    let thinking = thinking_level(input.thinking_level.as_deref().unwrap_or_default())?;
    let section = optional_line(
        input.section.as_deref().unwrap_or_default(),
        "section",
        MAX_SECTION_CHARS,
    )?;
    let color = optional_line(
        input.color.as_deref().unwrap_or_default(),
        "color",
        MAX_COLOR_CHARS,
    )?;
    let model = match input.model.as_deref().map(str::trim) {
        Some(key) if !key.is_empty() => Some(models::resolve(db, secrets, key)?),
        // The team default model (03-features §2.2), else the app default.
        // A stored team default that is no longer ready falls back to the
        // app default instead of failing the creation.
        _ => settings::default_model(db)?
            .as_deref()
            .and_then(|key| models::resolve(db, secrets, key).ok()),
    };
    // A bot created without a folder works where its creator works.
    let folder = match (&input.folder, actor) {
        (Some(folder), _) => Some(folder.clone()),
        (None, Actor::Bot(creator)) => creator.project_path.clone(),
        (None, Actor::User) => None,
    };
    let project_id = project_id(db, folder.as_deref().unwrap_or_default())?;
    let preset = match input.permission_mode.as_deref() {
        Some(mode) => permission_mode(mode)?,
        None => NEW_BOT_PERMISSION_MODE.to_string(),
    };
    Ok(ValidatedBot {
        name,
        role,
        instructions,
        thinking,
        section,
        color,
        model,
        project_id,
        preset,
        is_main: input.is_main.unwrap_or(false),
        created_by_bot_id: match actor {
            Actor::Bot(creator) => Some(creator.id.clone()),
            Actor::User => None,
        },
    })
}

/// Insert the bot row inside the caller's transaction and return its id.
fn insert_validated(db: &Database, bot: &ValidatedBot) -> TeamResult<String> {
    ensure_name_free(db, &bot.name, None)?;
    let live: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM team_bots WHERE deleted_at IS NULL",
        [],
        |row| row.get(0),
    )?;
    if live >= MAX_LIVE_BOTS {
        return Err(TeamError::new(
            "TEAM_LIMIT",
            format!("The team already has {MAX_LIVE_BOTS} bots. Ask the user to remove one."),
        ));
    }
    let id = format!("bot_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_ms();
    db.conn().execute(
        "INSERT INTO team_bots (
            id, name, role, color, instructions, is_main, provider_id, model_id,
            thinking_level, permission_mode, project_id, sort_section,
            created_by_bot_id, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)",
        params![
            id,
            bot.name,
            bot.role,
            bot.color,
            bot.instructions,
            bot.is_main,
            bot.model.as_ref().map(|model| model.provider_id.as_str()),
            bot.model.as_ref().map(|model| model.model_id.as_str()),
            bot.thinking,
            bot.preset,
            bot.project_id,
            bot.section,
            bot.created_by_bot_id,
            now,
        ],
    )?;
    Ok(id)
}

pub(super) fn create(
    db: &Database,
    secrets: &SecretStore,
    actor: &Actor,
    input: NewBot,
) -> TeamResult<Bot> {
    let bot = validate_new(db, secrets, actor, &input)?;
    let tx = db.conn().unchecked_transaction()?;
    let id = insert_validated(db, &bot)?;
    parts::start(db, &id, None)?;
    tx.commit()?;
    get(db, &id)
}

/// Create a bot whose first conversation part is a session that already exists
/// (the plugin store import). The session is adopted, not recreated, so its
/// history stays; everything else follows `create`.
pub(super) fn create_with_part_one(
    db: &Database,
    secrets: &SecretStore,
    actor: &Actor,
    input: NewBot,
    session_id: &str,
) -> TeamResult<Bot> {
    let bot = validate_new(db, secrets, actor, &input)?;
    let tx = db.conn().unchecked_transaction()?;
    let id = insert_validated(db, &bot)?;
    parts::start(db, &id, Some(session_id))?;
    tx.commit()?;
    get(db, &id)
}

pub(super) fn update(
    db: &Database,
    secrets: &SecretStore,
    actor: &Actor,
    id: &str,
    patch: BotPatch,
) -> TeamResult<Bot> {
    let current = get(db, id)?;
    rights::may_update(actor, &current, &patch, &main_names(db)?)?;

    let name = match &patch.name {
        Some(name) => line(name, "name", MAX_NAME_CHARS)?,
        None => current.name.clone(),
    };
    ensure_name_free(db, &name, Some(id))?;
    let role = match &patch.role {
        Some(role) => line(role, "role", MAX_ROLE_CHARS)?,
        None => current.role.clone(),
    };
    let instructions = match &patch.instructions {
        Some(text) => instructions(text)?,
        None => current.instructions.clone(),
    };
    let thinking = match &patch.thinking_level {
        Some(level) => thinking_level(level)?,
        None => current.thinking_level.clone(),
    };
    let section = match &patch.section {
        Some(section) => optional_line(section, "section", MAX_SECTION_CHARS)?,
        None => current.section.clone(),
    };
    let color = match &patch.color {
        Some(color) => optional_line(color, "color", MAX_COLOR_CHARS)?,
        None => current.color.clone(),
    };
    let (provider_id, model_id) = match patch.model.as_deref().map(str::trim) {
        Some("") => (None, None),
        Some(key) => {
            let model = models::resolve(db, secrets, key)?;
            (Some(model.provider_id), Some(model.model_id))
        }
        None => (current.provider_id.clone(), current.model_id.clone()),
    };
    let preset = match &patch.permission_mode {
        Some(mode) => permission_mode(mode)?,
        None => current.permission_mode.clone(),
    };
    let is_main = patch.is_main.unwrap_or(current.is_main);
    if current.is_lead && current.is_main && !is_main {
        return Err(TeamError::forbidden(
            "The team lead keeps its Main Bot status.",
        ));
    }
    if current.is_main && !is_main && main_names(db)?.len() == 1 {
        return Err(TeamError::forbidden(
            "The team needs at least one Main Bot.",
        ));
    }
    let previous_project: Option<i64> = db.conn().query_row(
        "SELECT project_id FROM team_bots WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    let next_project = match &patch.folder {
        Some(folder) => project_id(db, folder)?,
        None => previous_project,
    };
    let folder_changed = next_project != previous_project;
    if folder_changed {
        parts::ensure_idle(db, id, "change the working folder")?;
    }

    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "UPDATE team_bots SET name = ?2, role = ?3, color = ?4, instructions = ?5,
            is_main = ?6, provider_id = ?7, model_id = ?8, thinking_level = ?9,
            permission_mode = ?10, project_id = ?11, sort_section = ?12,
            revision = revision + 1, updated_at = ?13
         WHERE id = ?1",
        params![
            id,
            name,
            role,
            color,
            instructions,
            is_main,
            provider_id,
            model_id,
            thinking,
            preset,
            next_project,
            section,
            now_ms(),
        ],
    )?;
    if folder_changed {
        parts::move_to_folder(db, id)?;
    }
    parts::apply_profile(db, id)?;
    tx.commit()?;
    get(db, id)
}

/// Soft delete: the conversation and its history stay.
pub(super) fn delete(db: &Database, actor: &Actor, id: &str) -> TeamResult<()> {
    rights::may_delete(actor)?;
    let bot = get(db, id)?;
    if bot.is_lead {
        return Err(TeamError::forbidden(
            "The team lead cannot be deleted. The team always needs its lead.",
        ));
    }
    if bot.is_main && main_names(db)?.len() == 1 {
        return Err(TeamError::forbidden(
            "The team needs at least one Main Bot.",
        ));
    }
    parts::ensure_idle(db, id, "delete the bot")?;
    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "UPDATE team_bots SET deleted_at = ?2, updated_at = ?2 WHERE id = ?1",
        params![id, now_ms()],
    )?;
    tx.execute(
        "UPDATE team_parts SET state = 'archived' WHERE bot_id = ?1",
        params![id],
    )?;
    tx.commit()?;
    Ok(())
}

/// Soft-deleted bots the user can restore (03-features §2.6). Their parts are
/// archived, so their conversation resumes as a new part on the next open.
pub(super) fn list_deleted(db: &Database) -> TeamResult<Vec<Bot>> {
    let sql = format!(
        "{} ORDER BY b.deleted_at DESC, b.created_at",
        BOT_SELECT.replace(
            "WHERE b.deleted_at IS NULL",
            "WHERE b.deleted_at IS NOT NULL"
        )
    );
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let bots = stmt
        .query_map([], from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    mark_lead(db, bots)
}

/// Bring a soft-deleted bot back (03-features §2.6). The archived parts of
/// the deleted period stay archived; opening the conversation again starts
/// the next part.
pub(super) fn restore(db: &Database, actor: &Actor, id: &str) -> TeamResult<Bot> {
    rights::may_delete(actor)?;
    let deleted = db
        .conn()
        .prepare_cached("SELECT name FROM team_bots WHERE id = ?1 AND deleted_at IS NOT NULL")?
        .query_row(params![id], |row| row.get::<_, String>(0))
        .optional()?
        .ok_or_else(|| {
            TeamError::not_found("No deleted bot with this id. Only a deleted bot can be restored.")
        })?;
    ensure_name_free(db, &deleted, None)?;
    let live: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM team_bots WHERE deleted_at IS NULL",
        [],
        |row| row.get(0),
    )?;
    if live >= MAX_LIVE_BOTS {
        return Err(TeamError::new(
            "TEAM_LIMIT",
            format!("The team already has {MAX_LIVE_BOTS} bots. Remove one first."),
        ));
    }
    db.conn().execute(
        "UPDATE team_bots SET deleted_at = NULL, updated_at = ?2 WHERE id = ?1",
        params![id, now_ms()],
    )?;
    get(db, id)
}

/// Remove a soft-deleted bot forever, together with every conversation it
/// ever had (03-features §2.6). Only a deleted bot can be purged: deletion is
/// the reversible step, this is the irreversible one. The sessions go through
/// the same cleanup as `sessions::delete_session` — rows plus transcript
/// files plus session-experts state — with the file removals after the
/// commit so a failed transaction leaves no half-deleted state on disk.
pub(super) fn purge(db: &Database, actor: &Actor, id: &str) -> TeamResult<()> {
    rights::may_delete(actor)?;
    let deleted_at: Option<i64> = db
        .conn()
        .prepare_cached("SELECT deleted_at FROM team_bots WHERE id = ?1")?
        .query_row(params![id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| TeamError::not_found("bot not found"))?;
    if deleted_at.is_none() {
        return Err(TeamError::forbidden(
            "Only a deleted bot can be removed permanently. Delete it first.",
        ));
    }
    if Some(id) == lead_id(db)?.as_deref() {
        return Err(TeamError::forbidden("The team lead cannot be deleted."));
    }
    parts::ensure_idle(db, id, "remove the bot permanently")?;
    let mut stmt = db
        .conn()
        .prepare_cached("SELECT session_id FROM team_parts WHERE bot_id = ?1")?;
    let session_ids = stmt
        .query_map(params![id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let tx = db.conn().unchecked_transaction()?;
    for session_id in &session_ids {
        tx.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])?;
    }
    tx.execute("DELETE FROM team_parts WHERE bot_id = ?1", params![id])?;
    tx.execute("DELETE FROM team_bots WHERE id = ?1", params![id])?;
    tx.commit()?;
    for session_id in &session_ids {
        crate::transcripts::remove_session_files(db.data_dir(), session_id);
        crate::session_experts::remove_session_state(db.data_dir(), session_id);
    }
    Ok(())
}

/// A team that has no bot yet starts with its Main Bot.
///
/// Only the bot row is materialized here. The chief conversation part and
/// its session are created lazily by `open_conversation` on the first user
/// click (or by `bot::create` for non-chief bots), so a fresh profile does
/// not gain a session row before the user opens any conversation.
pub(super) fn ensure_chief(db: &Database) -> TeamResult<()> {
    let any: bool = db.conn().query_row(
        "SELECT EXISTS (SELECT 1 FROM team_bots WHERE deleted_at IS NULL)",
        [],
        |row| row.get(0),
    )?;
    if any {
        return Ok(());
    }
    let id = format!("bot_{}", &Uuid::new_v4().simple().to_string()[..12]);
    db.conn().execute(
        "INSERT INTO team_bots (
            id, name, role, instructions, is_main, permission_mode, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?6)",
        params![
            id,
            CHIEF_NAME,
            CHIEF_ROLE,
            CHIEF_INSTRUCTIONS,
            NEW_BOT_PERMISSION_MODE,
            now_ms(),
        ],
    )?;
    db.kv_set(super::KV_NS, KV_LEAD, &serde_json::json!(id))?;
    Ok(())
}

/// Every team has exactly one lead, recorded the first time the team is
/// opened. New profiles get the Chief that `ensure_chief` just created;
/// profiles from before the lead existed adopt their first Main Bot (the
/// original Chief by sort order), so no migration is needed.
pub(super) fn ensure_lead(db: &Database) -> TeamResult<()> {
    if lead_id(db)?.is_some() {
        return Ok(());
    }
    ensure_chief(db)?;
    if lead_id(db)?.is_some() {
        return Ok(());
    }
    let first: Option<String> = db
        .conn()
        .query_row(
            "SELECT id FROM team_bots WHERE deleted_at IS NULL
             ORDER BY is_main DESC, sort_index, created_at, id LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = first {
        db.kv_set(super::KV_NS, KV_LEAD, &serde_json::json!(id))?;
    }
    Ok(())
}
