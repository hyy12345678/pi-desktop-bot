//! Conversation parts: which host session belongs to which bot.

use std::collections::HashMap;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{bots, migrations, TeamError, TeamResult};
use crate::db::{now_ms, Database};
use crate::sessions::{self, SessionSummary};

/// The team membership of a session, carried on `SessionSummary`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBinding {
    pub bot_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub part: i64,
    pub state: String,
}

/// Fill `team` on summaries that belong to a bot.
pub fn attach(db: &Database, summaries: &mut [SessionSummary]) -> anyhow::Result<()> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut stmt = db
        .conn()
        .prepare_cached("SELECT session_id, bot_id, group_id, part_index, state FROM team_parts")?;
    let mut bindings = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                TeamBinding {
                    bot_id: row.get(1)?,
                    group_id: row.get(2)?,
                    part: row.get(3)?,
                    state: row.get(4)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    for summary in summaries {
        summary.team = bindings.remove(&summary.id);
    }
    Ok(())
}

pub fn is_part(db: &Database, session_id: &str) -> anyhow::Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS (SELECT 1 FROM team_parts WHERE session_id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?)
}

/// A bot's conversation is history the user deletes through the team, never as
/// an ordinary session.
pub fn ensure_deletable(db: &Database, session_id: &str) -> TeamResult<()> {
    if is_part(db, session_id)? {
        return Err(TeamError::forbidden(
            "This session is a bot's conversation. Delete the bot in the team instead.",
        ));
    }
    Ok(())
}

/// Bots run in Agent mode: Plan, Goal and custom modes are for ordinary
/// sessions.
pub fn ensure_agent_mode(db: &Database, session_id: &str) -> TeamResult<()> {
    if is_part(db, session_id)? {
        return Err(TeamError::forbidden(
            "A bot's conversation runs in Agent mode. Use an ordinary session for Plan or Goal.",
        ));
    }
    Ok(())
}

/// Create the next private part for a bot, or adopt an existing session as a
/// part (plugin store import). An adopted session keeps its history; it only
/// moves to Agent mode, because a bot's conversation is Agent-mode-only.
/// The caller holds the transaction.
pub(super) fn start(db: &Database, bot_id: &str, adopt: Option<&str>) -> TeamResult<String> {
    let name: String = db.conn().query_row(
        "SELECT name FROM team_bots WHERE id = ?1",
        params![bot_id],
        |row| row.get(0),
    )?;
    let session_id = match adopt {
        Some(session_id) => {
            db.conn().execute(
                "UPDATE sessions SET mode = 'agent' WHERE id = ?1",
                params![session_id],
            )?;
            session_id.to_string()
        }
        None => {
            sessions::create_session_with_options(
                db,
                sessions::SessionCreateOptions {
                    title: Some(name),
                    mode: Some("agent".to_string()),
                    ..Default::default()
                },
            )?
            .id
        }
    };
    let next: i64 = db.conn().query_row(
        "SELECT COALESCE(MAX(part_index), 0) + 1 FROM team_parts
         WHERE bot_id = ?1 AND group_id IS NULL",
        params![bot_id],
        |row| row.get(0),
    )?;
    db.conn().execute(
        "INSERT INTO team_parts (session_id, bot_id, part_index, state, created_at)
         VALUES (?1, ?2, ?3, 'active', ?4)",
        params![session_id, bot_id, next, now_ms()],
    )?;
    apply_profile(db, bot_id)?;
    Ok(session_id)
}

/// Copy the profile onto every active part. A running turn keeps the settings
/// it started with.
pub(super) fn apply_profile(db: &Database, bot_id: &str) -> TeamResult<()> {
    db.conn().execute(
        "UPDATE sessions SET
            title = b.name,
            provider_id = b.provider_id,
            model_id = b.model_id,
            thinking_level = COALESCE(b.thinking_level, sessions.thinking_level),
            permission_mode = b.permission_mode,
            project_id = b.project_id
         FROM team_bots b, team_parts tp
         WHERE b.id = ?1 AND tp.bot_id = b.id AND tp.state = 'active'
           AND sessions.id = tp.session_id",
        params![bot_id],
    )?;
    Ok(())
}

/// A conversation with history stays with its folder, so a folder change opens
/// a new part. An empty one just moves. The caller holds the transaction.
pub(super) fn move_to_folder(db: &Database, bot_id: &str) -> TeamResult<()> {
    let has_history: bool = db.conn().query_row(
        "SELECT EXISTS (
            SELECT 1 FROM team_parts tp JOIN sessions s ON s.id = tp.session_id
            WHERE tp.bot_id = ?1 AND tp.group_id IS NULL AND tp.state = 'active'
              AND s.last_seq > 0)",
        params![bot_id],
        |row| row.get(0),
    )?;
    if has_history {
        db.conn().execute(
            "UPDATE team_parts SET state = 'archived'
             WHERE bot_id = ?1 AND group_id IS NULL AND state = 'active'",
            params![bot_id],
        )?;
        start(db, bot_id, None)?;
    }
    Ok(())
}

pub(super) fn ensure_idle(db: &Database, bot_id: &str, action: &str) -> TeamResult<()> {
    let mut stmt = db
        .conn()
        .prepare_cached("SELECT session_id FROM team_parts WHERE bot_id = ?1")?;
    let ids = stmt
        .query_map(params![bot_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        if sessions::session_has_running_turn(db, &id)? {
            return Err(TeamError::new(
                "TEAM_BUSY",
                format!("The bot is working. Wait for it to finish before you {action}."),
            ));
        }
    }
    Ok(())
}

/// The session the user chats with, recreated if it no longer exists.
pub fn open_conversation(db: &Database, bot_id: &str) -> TeamResult<String> {
    migrations::require_available(db.conn())?;
    bots::get(db, bot_id)?;
    let active: Option<String> = db
        .conn()
        .query_row(
            "SELECT tp.session_id FROM team_parts tp JOIN sessions s ON s.id = tp.session_id
             WHERE tp.bot_id = ?1 AND tp.group_id IS NULL AND tp.state = 'active'
               AND s.deleted_at IS NULL",
            params![bot_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(session_id) = active {
        return Ok(session_id);
    }
    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "UPDATE team_parts SET state = 'archived'
         WHERE bot_id = ?1 AND group_id IS NULL AND state = 'active'",
        params![bot_id],
    )?;
    let session_id = start(db, bot_id, None)?;
    tx.commit()?;
    Ok(session_id)
}
