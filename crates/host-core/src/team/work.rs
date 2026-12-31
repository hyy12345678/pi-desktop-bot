//! Bot-to-bot work (docs/design/bot-team/03-features.md §4).
//!
//! One `team_work` row per work item; the execution truth — status, result,
//! error — lives in the `session_collaboration_messages` row the work points
//! to (02 §7.1). The team owns only what the ledger does not model: the
//! delegation tree, the caller's idempotency, the `waiting` hold of an
//! `ask_back`, and team-side cancellation. Everything else is derived at read
//! time by joining the message, so a host restart can never leave the two
//! disagreeing and no settle hook into the collaboration module is needed.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, Row as SqlRow};
use serde::Serialize;
use serde_json::{json, Value};

use super::bots::{self, Bot};
use super::context::bot_of_session;
use super::rights::Actor;
use super::{parts, TeamError, TeamResult};
use crate::db::Database;
use crate::session_collaboration;

/// The reserved collaboration principal for team traffic (02 §7.1).
pub const TEAM_PRINCIPAL: &str = "@team";
/// Open work items one bot may hold (03 §8).
pub const MAX_OPEN_WORK_PER_BOT: i64 = 200;
const MAX_TITLE_CHARS: usize = 80;
const MAX_BRIEF_CHARS: usize = 16_000;
const MAX_WORK_LIST: usize = 50;

const WORK_SELECT: &str = "SELECT w.id, w.parent_work_id, w.from_bot_id, w.to_bot_id,
    w.collaboration_message_id, w.request_id, w.follow_up_to, w.title, w.brief,
    w.state, w.result, w.error, w.created_at, w.settled_at,
    fb.name, tb.name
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
struct WorkRow {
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
    })
}

fn query_rows(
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

fn open_state(state: &str) -> bool {
    !matches!(state, "completed" | "failed" | "cancelled")
}

/// Resolve the derived state of one work id. Memoized because a tree is read
/// parent-first and the same rows answer both the hold check and the list.
fn resolved_state(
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
fn resolve(db: &Database, rows: Vec<WorkRow>) -> TeamResult<Vec<Work>> {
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

fn get(db: &Database, id: &str) -> TeamResult<Work> {
    let rows = query_rows(db.conn(), "WHERE w.id = ?1", &[&id])?;
    rows.into_iter()
        .next()
        .ok_or_else(|| TeamError::not_found(format!("No work with id {id}.")))
        .and_then(|row| resolve(db, vec![row]).map(|mut works| works.remove(0)))
}

fn new_work_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("W{}", &hex[..12])
}

fn bounded(text: &str, limit: usize) -> TeamResult<&str> {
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
fn work_of_turn(db: &Database, turn_id: Option<&str>) -> TeamResult<Option<Work>> {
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

/// Refuse a delegation that would close a wait cycle (03 §4.2): the target is
/// the delegator of an open work up the parent chain, so the two would bounce
/// the same task between them forever. The collaboration hop budget stays as
/// the second guard behind this check.
fn ensure_no_cycle(db: &Database, parent: Option<&Work>, target_id: &str) -> TeamResult<()> {
    let mut ancestor = parent.cloned();
    let mut memo = HashMap::new();
    while let Some(work) = ancestor {
        if work.from_bot_id.as_deref() == Some(target_id) && open_state(&work.state) {
            return Err(TeamError::new(
                "TEAM_WORK_CYCLE",
                format!(
                    "Delegating back to {} would close a wait cycle. Answer the work instead.",
                    work.from_bot.clone().unwrap_or_else(|| "the bot".into())
                ),
            ));
        }
        match work.parent_work_id.clone() {
            Some(id) => {
                let state = resolved_state(db, &id, &mut memo)?;
                let rows = query_rows(db.conn(), "WHERE w.id = ?1", &[&id])?;
                let row = rows.into_iter().next();
                ancestor = row.map(|row| Work {
                    state,
                    ..row_as_work(row)
                });
            }
            None => break,
        }
    }
    Ok(())
}

/// A bare work view for chain walking; the state is resolved separately.
fn row_as_work(row: WorkRow) -> Work {
    Work {
        id: row.id,
        parent_work_id: row.parent_work_id,
        from_bot_id: row.from_bot_id,
        to_bot_id: row.to_bot_id,
        from_bot: row.from_bot,
        to_bot: row.to_bot,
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

/// One queued collaboration message toward a bot's active part.
fn send_to_part(
    db: &Database,
    source_session: &str,
    source_turn: Option<&str>,
    target_bot: &Bot,
    kind: &str,
    content: &str,
    idempotency_key: &str,
    notify_on_completion: bool,
) -> TeamResult<String> {
    let target_part = parts::open_conversation(db, &target_bot.id)?;
    let response = session_collaboration::handle(
        db,
        "session.collaboration.send",
        &json!({
            "sessionId": target_part,
            "kind": kind,
            "sourceSessionId": source_session,
            "sourceTurnId": source_turn,
            "pluginId": TEAM_PRINCIPAL,
            "content": content,
            "idempotencyKey": idempotency_key,
            "notifyOnCompletion": notify_on_completion,
        }),
    )
    .map_err(|error| TeamError::new("TEAM_UNAVAILABLE", error.to_string()))?;
    Ok(response["message"]["id"]
        .as_str()
        .ok_or_else(|| {
            TeamError::new(
                "TEAM_UNAVAILABLE",
                "The collaboration layer lost the message.",
            )
        })?
        .to_string())
}

/// How many open work items a bot holds, for the per-bot cap.
fn open_work_count(db: &Database, bot_id: &str) -> TeamResult<i64> {
    let rows = query_rows(
        db.conn(),
        "WHERE w.to_bot_id = ?1 AND w.state <> 'cancelled'",
        &[&bot_id],
    )?;
    let works = resolve(db, rows)?;
    Ok(works.iter().filter(|work| open_state(&work.state)).count() as i64)
}

/// `delegate_work` (03 §4.1): create work for another bot.
pub fn delegate(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    to: &str,
    title: &str,
    brief: &str,
    request_id: Option<&str>,
    follow_up_to: Option<&str>,
    notify: Option<bool>,
) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let title = bounded(title, MAX_TITLE_CHARS)?;
    let brief = bounded(brief, MAX_BRIEF_CHARS)?;
    let target = bots::get_by_name(db, to)?;
    if target.id == caller.id {
        return Err(TeamError::new(
            "TEAM_WORK_CYCLE",
            "Work delegated to yourself would wait on itself. Name another bot.",
        ));
    }
    // Idempotency: a retry with the same request id returns the same work.
    if let Some(request_id) = request_id {
        let rows = query_rows(
            db.conn(),
            "WHERE w.from_bot_id = ?1 AND w.request_id = ?2",
            &[&caller.id, &request_id],
        )?;
        if let Some(existing) = resolve(db, rows)?.into_iter().next() {
            if existing.to_bot_id == target.id && existing.brief == brief {
                return Ok(json!({ "work": existing, "duplicate": true }));
            }
            return Err(TeamError::new(
                "TEAM_CONFLICT",
                "This request id was used for a different work item.",
            ));
        }
    }
    if open_work_count(db, &target.id)? >= MAX_OPEN_WORK_PER_BOT {
        return Err(TeamError::new(
            "TEAM_LIMIT",
            format!(
                "{} already holds {MAX_OPEN_WORK_PER_BOT} open work items.",
                target.name
            ),
        ));
    }
    // The work this turn is running is the parent: results report upward only
    // after the children of that work settle.
    let parent = work_of_turn(db, turn_id)?;
    if let Some(parent) = &parent {
        if parent.to_bot_id != caller.id {
            return Err(TeamError::forbidden(
                "This conversation is not running that work item.",
            ));
        }
    }
    ensure_no_cycle(db, parent.as_ref(), &target.id)?;
    if let Some(follow_up) = follow_up_to {
        let origin = get(db, follow_up)?;
        if origin.to_bot_id != target.id {
            return Err(TeamError::invalid(
                "A follow-up goes to the bot that authored the earlier work.",
            ));
        }
        if open_state(&origin.state) {
            return Err(TeamError::invalid(
                "A follow-up starts from settled work; the earlier item is still open.",
            ));
        }
    }
    let id = new_work_id();
    let content = format!("# {title}\n\n{brief}\n\n— delegated by {}", caller.name);
    let message_id = send_to_part(
        db,
        session_id,
        turn_id,
        &target,
        "task",
        &content,
        &id,
        notify.unwrap_or(true),
    )?;
    db.conn().execute(
        "INSERT INTO team_work (id, parent_work_id, from_bot_id, to_bot_id,
            collaboration_message_id, request_id, follow_up_to, title, brief, state, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', ?10)",
        params![
            id,
            parent.as_ref().map(|work| work.id.clone()),
            caller.id,
            target.id,
            message_id,
            request_id,
            follow_up_to,
            title,
            brief,
            crate::db::now_ms(),
        ],
    )?;
    let work = get(db, &id)?;
    Ok(json!({ "work": work, "delegated": work.to_bot }))
}

/// `ask_back` (03 §4.1): the worker asks its delegator; the work waits.
pub fn ask_back(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    work_id: &str,
    question: &str,
) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let question = bounded(question, MAX_BRIEF_CHARS)?;
    let work = get(db, work_id)?;
    if work.to_bot_id != caller.id {
        return Err(TeamError::forbidden(
            "Only the bot a work item is delegated to can ask its delegator.",
        ));
    }
    if !open_state(&work.state) {
        return Err(TeamError::invalid("The work item is already settled."));
    }
    let Some(from_bot_id) = work.from_bot_id.clone() else {
        return Err(TeamError::invalid(
            "The user delegated this work; ask the user directly.",
        ));
    };
    let delegator = bots::get(db, &from_bot_id)?;
    let id = new_work_id();
    let content = format!(
        "# Question about {work_id}\n\n{question}\n\n— asked by {} while working {}",
        caller.name, work_id
    );
    let message_id = send_to_part(
        db, session_id, turn_id, &delegator, "task", &content, &id, true,
    )?;
    db.conn().execute(
        "INSERT INTO team_work (id, parent_work_id, from_bot_id, to_bot_id,
            collaboration_message_id, request_id, follow_up_to, title, brief, state, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, 'queued', ?8)",
        params![
            id,
            work_id,
            caller.id,
            delegator.id,
            message_id,
            format!("Question about {work_id}"),
            question,
            crate::db::now_ms(),
        ],
    )?;
    db.conn().execute(
        "UPDATE team_work SET state = 'waiting' WHERE id = ?1",
        params![work_id],
    )?;
    Ok(json!({ "asked": id, "work": get(db, work_id)? }))
}

/// `answer_work` (03 §4.1): the delegator answers a pending question; the
/// waiting work resumes as the answer's parent.
pub fn answer_work(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    ask_id: &str,
    answer: &str,
) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let answer = bounded(answer, MAX_BRIEF_CHARS)?;
    let ask = get(db, ask_id)?;
    if ask.to_bot_id != caller.id {
        return Err(TeamError::forbidden(
            "Only the bot the question was asked to can answer it.",
        ));
    }
    if !open_state(&ask.state) {
        return Err(TeamError::invalid("The question is already settled."));
    }
    let Some(worker_id) = ask.from_bot_id.clone() else {
        return Err(TeamError::invalid("The question has no asking bot."));
    };
    let worker = bots::get(db, &worker_id)?;
    // The resumed work is the ask's parent; without one the answer stands
    // alone as new work toward the worker.
    let waiting_id = ask.parent_work_id.clone();
    let id = new_work_id();
    let content = format!(
        "# Answer to {ask_id}\n\n{answer}\n\n— answered by {}",
        caller.name
    );
    let message_id = send_to_part(
        db, session_id, turn_id, &worker, "task", &content, &id, true,
    )?;
    db.conn().execute(
        "INSERT INTO team_work (id, parent_work_id, from_bot_id, to_bot_id,
            collaboration_message_id, request_id, follow_up_to, title, brief, state, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, 'queued', ?8)",
        params![
            id,
            waiting_id,
            caller.id,
            worker.id,
            message_id,
            format!("Answer to {ask_id}"),
            answer,
            crate::db::now_ms(),
        ],
    )?;
    if let Some(waiting_id) = &waiting_id {
        db.conn().execute(
            "UPDATE team_work SET state = 'queued' WHERE id = ?1 AND state = 'waiting'",
            params![waiting_id],
        )?;
    }
    Ok(json!({ "answered": id, "work": get(db, ask_id)? }))
}

/// `cancel_work` (03 §4.1): the delegator or a Main Bot cancels; a worker
/// that has not started is never woken.
pub fn cancel_work(
    db: &Database,
    actor: &Actor,
    work_id: &str,
    reason: Option<&str>,
) -> TeamResult<Value> {
    let work = get(db, work_id)?;
    let may = match actor {
        Actor::User => true,
        Actor::Bot(bot) => work.from_bot_id.as_deref() == Some(bot.id.as_str()) || bot.is_main,
    };
    if !may {
        return Err(TeamError::forbidden(
            "Only the delegator or a Main Bot can cancel work.",
        ));
    }
    if !open_state(&work.state) {
        return Ok(json!({ "work": work, "cancelled": false }));
    }
    // Cancel the underlying message: queued ones wake nobody, running ones
    // return a cancelled receipt to the delegator.
    if let Some(message_id) = work_message_id(db, work_id)? {
        let target_part: Option<String> = db
            .conn()
            .prepare_cached(
                "SELECT target_session_id FROM session_collaboration_messages WHERE id = ?1",
            )?
            .query_row(params![message_id], |row| row.get(0))
            .optional()?;
        if let Some(part) = target_part {
            session_collaboration::handle(
                db,
                "session.collaboration.cancel",
                &json!({ "sessionId": part, "messageId": message_id, "pluginId": TEAM_PRINCIPAL }),
            )
            .map_err(|error| TeamError::new("TEAM_UNAVAILABLE", error.to_string()))?;
        }
    }
    db.conn().execute(
        "UPDATE team_work SET state = 'cancelled', error = ?2, settled_at = ?3 WHERE id = ?1",
        params![work_id, reason.unwrap_or("Cancelled."), crate::db::now_ms()],
    )?;
    Ok(json!({ "work": get(db, work_id)?, "cancelled": true }))
}

/// `note_bot` (03 §4.1): a silent note into the target's next turn input.
pub fn note_bot(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    to: &str,
    text: &str,
) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let text = bounded(text, MAX_BRIEF_CHARS)?;
    let target = bots::get_by_name(db, to)?;
    if target.id == caller.id {
        return Err(TeamError::invalid("A note to yourself changes nothing."));
    }
    let content = format!("Note from {}:\n\n{text}", caller.name);
    send_to_part(
        db,
        session_id,
        turn_id,
        &target,
        "message",
        &content,
        &new_work_id(),
        false,
    )?;
    Ok(json!({ "noted": target.name }))
}

/// `list_work` (03 §4.1): open and recent work, own or team-wide for a Main
/// Bot.
pub fn list_work(db: &Database, session_id: &str, scope: &str) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let team_wide = match scope {
        "team" => {
            if !caller.is_main {
                return Err(TeamError::forbidden(
                    "Only a Main Bot can list the team's work.",
                ));
            }
            true
        }
        "own" | "" => false,
        other => return Err(TeamError::invalid(format!("Unknown scope: {other}."))),
    };
    let rows = if team_wide {
        query_rows(db.conn(), "ORDER BY w.created_at DESC", &[])?
    } else {
        query_rows(
            db.conn(),
            "WHERE w.to_bot_id = ?1 OR w.from_bot_id = ?1 ORDER BY w.created_at DESC",
            &[&caller.id],
        )?
    };
    let works = resolve(db, rows)?;
    // Open work first, then the most recent settled items.
    let mut open: Vec<Work> = works
        .iter()
        .filter(|w| open_state(&w.state))
        .cloned()
        .collect();
    let mut settled: Vec<Work> = works
        .iter()
        .filter(|w| !open_state(&w.state))
        .cloned()
        .collect();
    open.truncate(MAX_WORK_LIST);
    settled.truncate(MAX_WORK_LIST);
    Ok(json!({ "open": open, "settled": settled }))
}

fn work_message_id(db: &Database, work_id: &str) -> TeamResult<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT collaboration_message_id FROM team_work WHERE id = ?1")?
        .query_row(params![work_id], |row| row.get(0))
        .optional()?)
}

/// The user-side list for the RPC surface: one bot's work, or the whole
/// team's when no bot is named.
pub fn list_for_user(db: &Database, bot_id: Option<&str>) -> TeamResult<Value> {
    let rows = match bot_id {
        Some(bot_id) if !bot_id.trim().is_empty() => query_rows(
            db.conn(),
            "WHERE w.to_bot_id = ?1 OR w.from_bot_id = ?1 ORDER BY w.created_at DESC",
            &[&bot_id.trim().to_string()],
        )?,
        _ => query_rows(db.conn(), "ORDER BY w.created_at DESC", &[])?,
    };
    let works = resolve(db, rows)?;
    Ok(json!({ "work": works }))
}

/// `stop_bot` (03 §8): stop the bot's current turn; queued input stays. The
/// host cancels the target's queued team work (which wakes nobody); the
/// running turn is the runtime's to interrupt, so the result carries the
/// active part and its turn for main to stop.
pub fn stop(db: &Database, session_id: &str, to: Option<&str>) -> TeamResult<Value> {
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let target = match to.map(str::trim) {
        Some(name) if !name.is_empty() => {
            let bot = bots::get_by_name(db, name)?;
            if bot.id != caller.id && !caller.is_main {
                return Err(TeamError::forbidden(
                    "Only the bot itself or a Main Bot can stop a bot.",
                ));
            }
            bot
        }
        _ => caller.clone(),
    };
    // Cancel the queued team messages toward the target's part: they settle
    // cancelled and their receipts report back, without waking the bot.
    let part = parts::open_conversation(db, &target.id)?;
    session_collaboration::handle(
        db,
        "session.collaboration.cancel",
        &json!({ "sessionId": part, "pluginId": TEAM_PRINCIPAL }),
    )
    .map_err(|error| TeamError::new("TEAM_UNAVAILABLE", error.to_string()))?;
    // The running turn, if any, is reported for the runtime to interrupt.
    let running: Option<(String, Option<String>)> = db
        .conn()
        .prepare_cached(
            "SELECT target_session_id, turn_id FROM session_collaboration_messages
             WHERE target_session_id = ?1 AND status = 'running' AND plugin_id = ?2
             ORDER BY updated_at DESC LIMIT 1",
        )?
        .query_row(params![part, TEAM_PRINCIPAL], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    let (running_session, running_turn) = running.unwrap_or_else(|| (part.clone(), None));
    Ok(json!({
        "stopped": target.name,
        "session": running_session,
        "turn": running_turn,
    }))
}

/// What main's team delivery asks for: every queued team task that should wake
/// its target bot, with the silent notes toward the same conversation riding
/// along in the same admission batch. A note alone never wakes anyone
/// (03 §4.1); it waits for the next task toward that bot.
pub fn deliverable(db: &Database) -> TeamResult<Value> {
    let tasks: Vec<(String, String, String)> = db
        .conn()
        .prepare_cached(
            "SELECT id, target_session_id, content FROM session_collaboration_messages
             WHERE plugin_id = ?1 AND status = 'queued' AND kind = 'task'
             ORDER BY created_at",
        )?
        .query_map(params![TEAM_PRINCIPAL], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut deliveries = Vec::with_capacity(tasks.len());
    let mut seen_targets = std::collections::HashSet::new();
    for (task_id, target_session, content) in tasks {
        // Notes ride the first queued task toward their part; a later task
        // toward the same part delivers without them. The claim in
        // begin_delivery freezes the actual membership.
        let notes: i64 = if seen_targets.insert(target_session.clone()) {
            db.conn()
                .prepare_cached(
                    "SELECT COUNT(*) FROM session_collaboration_messages
                     WHERE plugin_id = ?1 AND status = 'queued' AND kind = 'message'
                       AND target_session_id = ?2",
                )?
                .query_row(params![TEAM_PRINCIPAL, target_session], |row| row.get(0))?
        } else {
            0
        };
        deliveries.push(json!({
            "messageId": task_id,
            "sessionId": target_session,
            "content": content,
            "notes": notes,
        }));
    }
    Ok(json!({ "deliveries": deliveries }))
}
