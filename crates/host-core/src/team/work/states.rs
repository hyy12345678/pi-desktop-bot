//! The work read model: a `team_work` row's live state is derived by
//! joining the collaboration message it points to (docs/design/bot-team/
//! 02-architecture.md §7.1). Nothing here mutates; the operations in
//! `mod.rs` and the receipt seam in `receipts.rs` read through it.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, Row as SqlRow};
use serde::Serialize;

use super::super::{TeamError, TeamResult};
use crate::db::Database;

const WORK_SELECT: &str = "SELECT w.id, w.parent_work_id, w.from_bot_id, w.to_bot_id,
    w.collaboration_message_id, w.request_id, w.follow_up_to, w.title, w.brief,
    w.state, w.result, w.error, w.created_at, w.settled_at,
    fb.name, tb.name, w.work_dir
  FROM team_work w
  LEFT JOIN team_bots fb ON fb.id = w.from_bot_id
  JOIN team_bots tb ON tb.id = w.to_bot_id";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_work_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_bot_id: Option<String>,
    pub to_bot_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_bot: Option<String>,
    pub to_bot: String,
    /// The per-turn file root the delegator attached (02 §7.3); the worker's
    /// delivery turn runs there, and `None` means its own folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_dir: Option<String>,
    /// The collaboration message the work rides; the renderer's work cards
    /// join session messages to work state through it (03 §4.2).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow_up_to: Option<String>,
    pub title: String,
    pub brief: String,
    /// The derived lifecycle state; see `state_of`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<i64>,
}

/// The stored row before its state is resolved.
pub(super) struct WorkRow {
    id: String,
    parent_work_id: Option<String>,
    from_bot_id: Option<String>,
    to_bot_id: String,
    collaboration_message_id: Option<String>,
    request_id: Option<String>,
    follow_up_to: Option<String>,
    title: String,
    brief: String,
    stored_state: String,
    result: Option<String>,
    error: Option<String>,
    created_at: i64,
    settled_at: Option<i64>,
    from_bot: Option<String>,
    to_bot: String,
    work_dir: Option<String>,
}

fn work_row(row: &SqlRow<'_>) -> rusqlite::Result<WorkRow> {
    Ok(WorkRow {
        id: row.get(0)?,
        parent_work_id: row.get(1)?,
        from_bot_id: row.get(2)?,
        to_bot_id: row.get(3)?,
        collaboration_message_id: row.get(4)?,
        request_id: row.get(5)?,
        follow_up_to: row.get(6)?,
        title: row.get(7)?,
        brief: row.get(8)?,
        stored_state: row.get(9)?,
        result: row.get(10)?,
        error: row.get(11)?,
        created_at: row.get(12)?,
        settled_at: row.get(13)?,
        from_bot: row.get(14)?,
        to_bot: row.get(15)?,
        work_dir: row.get(16)?,
    })
}

pub(super) fn query_rows(
    conn: &Connection,
    where_clause: &str,
    params: &[&dyn rusqlite::ToSql],
) -> TeamResult<Vec<WorkRow>> {
    let sql = format!("{WORK_SELECT} {where_clause}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params, work_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The collaboration status of one message, when the row points to one. A
/// missing message (deleted session cascade) is a failed work, never a panic.
fn message_status(conn: &Connection, message_id: Option<&str>) -> TeamResult<Option<String>> {
    let Some(message_id) = message_id else {
        return Ok(None);
    };
    let found: Option<String> = conn
        .prepare_cached("SELECT status FROM session_collaboration_messages WHERE id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    Ok(Some(found.unwrap_or_else(|| "failed".into())))
}

fn message_error(conn: &Connection, message_id: Option<&str>) -> TeamResult<Option<String>> {
    let Some(message_id) = message_id else {
        return Ok(None);
    };
    let found: Option<Option<String>> = conn
        .prepare_cached("SELECT error FROM session_collaboration_messages WHERE id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    Ok(found.flatten())
}

/// The settled work's result is the message's result text: the team layer
/// never copies it, so the two cannot drift.
fn message_result(conn: &Connection, message_id: Option<&str>) -> TeamResult<Option<String>> {
    let Some(message_id) = message_id else {
        return Ok(None);
    };
    let found: Option<Option<String>> = conn
        .prepare_cached("SELECT result FROM session_collaboration_messages WHERE id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    Ok(found.flatten())
}

/// The derived lifecycle (03 §4.1). Team-owned states win: a `waiting` work
/// stays waiting whatever its message did, and a cancelled work stays
/// cancelled. A parent whose message finished holds `running` until every
/// child settles, so its result is reported only after the tree closes.
fn state_of(stored: &str, message_status: Option<&str>, held_open: bool) -> String {
    if stored == "cancelled" {
        return "cancelled".into();
    }
    if stored == "waiting" {
        return "waiting".into();
    }
    let derived = match message_status {
        None | Some("queued") => "queued",
        Some("running") => "running",
        Some("completed") => "completed",
        Some("failed") | Some("interrupted") => "failed",
        Some("cancelled") => "cancelled",
        Some(other) => return other.to_string(),
    };
    if derived == "completed" && held_open {
        return "running".into();
    }
    derived.into()
}

pub(super) fn open_state(state: &str) -> bool {
    !matches!(state, "completed" | "failed" | "cancelled")
}

/// Resolve the derived state of one work id. Memoized because a tree is read
/// parent-first and the same rows answer both the hold check and the list.
pub(super) fn resolved_state(
    db: &Database,
    id: &str,
    memo: &mut HashMap<String, String>,
) -> TeamResult<String> {
    if let Some(state) = memo.get(id) {
        return Ok(state.clone());
    }
    let rows = query_rows(db.conn(), "WHERE w.id = ?1", &[&id])?;
    let Some(row) = rows.into_iter().next() else {
        return Ok("failed".into());
    };
    let status = message_status(db.conn(), row.collaboration_message_id.as_deref())?;
    let mut held_open = false;
    let child_ids: Vec<String> = db
        .conn()
        .prepare_cached("SELECT id FROM team_work WHERE parent_work_id = ?1")?
        .query_map(params![id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for child_id in child_ids {
        if open_state(&resolved_state(db, &child_id, memo)?) {
            held_open = true;
            break;
        }
    }
    let state = state_of(&row.stored_state, status.as_deref(), held_open);
    memo.insert(id.to_string(), state.clone());
    Ok(state)
}

/// Resolve every listed row's live state and build the serializable works.
pub(super) fn resolve(db: &Database, rows: Vec<WorkRow>) -> TeamResult<Vec<Work>> {
    let mut memo = HashMap::new();
    let mut works = Vec::with_capacity(rows.len());
    for row in rows {
        let state = resolved_state(db, &row.id, &mut memo)?;
        let mut error = row.error.clone();
        let mut result = row.result.clone();
        let mut settled_at = row.settled_at;
        if state == "failed" && error.is_none() {
            error = message_error(db.conn(), row.collaboration_message_id.as_deref())?;
        }
        if state == "completed" && result.is_none() {
            result = message_result(db.conn(), row.collaboration_message_id.as_deref())?;
        }
        if !open_state(&state) && settled_at.is_none() {
            // Derived terminal state: the message's own timeline is the truth.
            settled_at = message_settled_at(db.conn(), row.collaboration_message_id.as_deref())?;
        }
        works.push(Work {
            id: row.id,
            parent_work_id: row.parent_work_id,
            from_bot_id: row.from_bot_id,
            to_bot_id: row.to_bot_id,
            from_bot: row.from_bot,
            to_bot: row.to_bot,
            work_dir: row.work_dir.clone(),
            message_id: row.collaboration_message_id.clone(),
            request_id: row.request_id,
            follow_up_to: row.follow_up_to,
            title: row.title,
            brief: row.brief,
            state,
            result,
            error,
            created_at: row.created_at,
            settled_at,
        });
    }
    Ok(works)
}

fn message_settled_at(conn: &Connection, message_id: Option<&str>) -> TeamResult<Option<i64>> {
    let Some(message_id) = message_id else {
        return Ok(None);
    };
    let found: Option<i64> = conn
        .prepare_cached("SELECT updated_at FROM session_collaboration_messages WHERE id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    Ok(found)
}

pub(super) fn get(db: &Database, id: &str) -> TeamResult<Work> {
    let rows = query_rows(db.conn(), "WHERE w.id = ?1", &[&id])?;
    rows.into_iter()
        .next()
        .ok_or_else(|| TeamError::not_found(format!("No work with id {id}.")))
        .and_then(|row| resolve(db, vec![row]).map(|mut works| works.remove(0)))
}

pub(super) fn new_work_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("W{}", &hex[..12])
}

pub(super) fn bounded(text: &str, limit: usize) -> TeamResult<&str> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(TeamError::invalid("The text must not be empty."));
    }
    if trimmed.chars().count() > limit {
        return Err(TeamError::invalid(format!(
            "The text is longer than {limit} characters."
        )));
    }
    Ok(trimmed)
}

/// The work a turn is running, when the turn was admitted for one.
pub(super) fn work_of_turn(db: &Database, turn_id: Option<&str>) -> TeamResult<Option<Work>> {
    let Some(turn_id) = turn_id else {
        return Ok(None);
    };
    let rows = query_rows(
        db.conn(),
        "WHERE w.collaboration_message_id = (SELECT id FROM session_collaboration_messages WHERE turn_id = ?1)",
        &[&turn_id],
    )?;
    Ok(resolve(db, rows)?.into_iter().next())
}

/// A bare work view for chain walking; the state is resolved separately.
pub(super) fn row_as_work(row: WorkRow) -> Work {
    Work {
        id: row.id,
        parent_work_id: row.parent_work_id,
        from_bot_id: row.from_bot_id,
        to_bot_id: row.to_bot_id,
        from_bot: row.from_bot,
        to_bot: row.to_bot,
        work_dir: row.work_dir,
        message_id: row.collaboration_message_id,
        request_id: row.request_id,
        follow_up_to: row.follow_up_to,
        title: row.title,
        brief: row.brief,
        state: row.stored_state,
        result: row.result,
        error: row.error,
        created_at: row.created_at,
        settled_at: row.settled_at,
    }
}

/// The collaboration message one work row rides.
pub(super) fn message_id_of(db: &Database, work_id: &str) -> TeamResult<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT collaboration_message_id FROM team_work WHERE id = ?1")?
        .query_row(params![work_id], |row| row.get(0))
        .optional()?)
}
