//! What a team session is told about itself. The runtime renders it as an
//! authoritative system section, so it holds only host data.

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::{bots, migrations, TeamResult};
use crate::db::Database;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBot {
    pub id: String,
    pub name: String,
    pub role: String,
    pub is_main: bool,
    pub instructions: String,
    /// The bot's working folder (03 §2), or none: the prompt turns this into
    /// concrete guidance instead of the bot discovering an empty workspace.
    pub folder: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterEntry {
    pub name: String,
    pub role: String,
    pub is_main: bool,
    /// Where this teammate works, so the lead can route file work to a bot
    /// whose folder covers it (02 §7).
    pub folder: Option<String>,
}

/// Live status is left out to keep the prompt cache stable; bots read it with
/// `list_bots`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamContext {
    pub bot: ContextBot,
    pub roster: Vec<RosterEntry>,
}

/// The bot that owns a session: an active part of a live bot.
pub(super) fn bot_of_session(db: &Database, session_id: &str) -> TeamResult<Option<bots::Bot>> {
    let bot_id: Option<String> = db
        .conn()
        .query_row(
            "SELECT bot_id FROM team_parts WHERE session_id = ?1 AND state = 'active'",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?;
    match bot_id {
        Some(id) => bots::find(db, &id),
        None => Ok(None),
    }
}

/// `None` for every session that is not a bot's conversation.
pub fn context_for_session(db: &Database, session_id: &str) -> TeamResult<Option<TeamContext>> {
    // A newer team disables itself; ordinary launches must still work.
    if migrations::require_available(db.conn()).is_err() {
        return Ok(None);
    }
    let Some(bot) = bot_of_session(db, session_id)? else {
        return Ok(None);
    };
    let roster = bots::list(db)?
        .into_iter()
        .filter(|other| other.id != bot.id)
        .map(|other| RosterEntry {
            name: other.name,
            role: other.role,
            is_main: other.is_main,
            folder: other.project_path,
        })
        .collect();
    Ok(Some(TeamContext {
        bot: ContextBot {
            id: bot.id,
            name: bot.name,
            role: bot.role,
            is_main: bot.is_main,
            instructions: bot.instructions,
            folder: bot.project_path,
        },
        roster,
    }))
}
