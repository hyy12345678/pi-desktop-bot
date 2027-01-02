//! Bot-to-bot work (docs/design/bot-team/03-features.md §4).
//!
//! One `team_work` row per work item; the execution truth — status, result,
//! error — lives in the `session_collaboration_messages` row the work points
//! to (02 §7.1), derived at read time in `states.rs` so a host restart can
//! never leave the two disagreeing. The team owns only what the ledger does
//! not model: the delegation tree, the caller's idempotency, the `waiting`
//! hold of an `ask_back`, and team-side cancellation. One settle hook exists:
//! the receipt seam in `receipts.rs`, which holds a parent's report until
//! its children settle.

mod receipts;
mod states;

pub use receipts::{holds_open_children, released_parents};
pub use states::Work;

use std::collections::HashMap;

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::bots::{self, Bot};
use super::context::bot_of_session;
use super::rights::Actor;
use super::{parts, TeamError, TeamResult};
use crate::db::Database;
use crate::session_collaboration;
use states::{
    bounded, get, new_work_id, open_state, query_rows, resolve, resolved_state, row_as_work,
    work_of_turn,
};

/// The reserved collaboration principal for team traffic (02 §7.1).
pub const TEAM_PRINCIPAL: &str = "@team";
/// Open work items one bot may hold (03 §8).
pub const MAX_OPEN_WORK_PER_BOT: i64 = 200;
const MAX_TITLE_CHARS: usize = 80;
const MAX_BRIEF_CHARS: usize = 16_000;
const MAX_WORK_LIST: usize = 50;

/// Refuse a delegation that would close a wait cycle (03 §4.2): the target
/// is the delegator of an open work up the parent chain, so the two would
/// bounce the same task between them forever. The collaboration hop budget
/// stays as the second guard behind this check.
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

/// The per-turn file root of the work a session message rides (02 §7.3):
/// main asks before starting a delivery turn, so the worker runs in the
/// delegator's chosen folder. `None` on every non-team message and on work
/// without a `work_dir`.
pub fn work_dir_for_message(db: &Database, message_id: &str) -> TeamResult<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT work_dir FROM team_work WHERE collaboration_message_id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?)
}

/// `delegate_work` (03 §4.1): create work for another bot.
/// `delegate_work` arguments as one record (03 §4.1): the optional knobs grew
/// past clippy's argument budget one at a time, so they travel together now.
pub struct DelegateWork<'a> {
    pub to: &'a str,
    pub title: &'a str,
    pub brief: &'a str,
    pub request_id: Option<&'a str>,
    pub follow_up_to: Option<&'a str>,
    pub notify: Option<bool>,
    pub work_dir: Option<&'a str>,
}

pub fn delegate(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    input: DelegateWork<'_>,
) -> TeamResult<Value> {
    let DelegateWork {
        to,
        title,
        brief,
        request_id,
        follow_up_to,
        notify,
        work_dir,
    } = input;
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
    // The per-turn folder must be a project the user has opened, and one the
    // delegator's access set covers (02 §7.3): a free-form path would let a
    // bot pick what it can read.
    let work_dir = match work_dir.map(str::trim).filter(|dir| !dir.is_empty()) {
        Some(dir) => Some(bots::ensure_project_folder(db, dir)?),
        None => None,
    };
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
    // The delivered task names its per-turn folder so the worker model sees
    // it, whatever runtime drives the turn.
    let content = match &work_dir {
        Some(dir) => format!(
            "# {title}\n\n{brief}\n\nWorking folder for this task: {dir} — your file tools run there.\n\n— delegated by {}",
            caller.name
        ),
        None => format!("# {title}\n\n{brief}\n\n— delegated by {}", caller.name),
    };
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
            collaboration_message_id, request_id, follow_up_to, title, brief, state, work_dir, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', ?10, ?11)",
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
            work_dir,
            crate::db::now_ms(),
        ],
    )?;
    let work = get(db, &id)?;
    let mut result = json!({ "work": work, "delegated": work.to_bot });
    let warnings = delegation_warnings(&target, brief);
    if !warnings.is_empty() {
        result["warnings"] = json!(warnings);
    }
    Ok(result)
}

/// A delegation whose brief reads like file work, to a bot without a working
/// folder, warns in the delegator's tool result at call time: without it the
/// worker only discovers the empty workspace a round trip later and reports
/// being blocked (03 §4.1).
fn delegation_warnings(target: &Bot, brief: &str) -> Vec<String> {
    if target
        .project_path
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
        && brief_reads_files(brief)
    {
        vec![format!(
            "{} has no working folder, so its file tools see no project \
             files. Ask the user to set one in Team settings, or delegate to \
             a bot whose folder covers the files.",
            target.name
        )]
    } else {
        Vec::new()
    }
}

/// Coarse on purpose — the warning is advisory, refusals stay exact: a path
/// separator anywhere, or a token with a file-like extension (`parser.ts`).
fn brief_reads_files(brief: &str) -> bool {
    brief.contains('/') || brief.contains('\\') || has_extension(brief)
}

/// A dot that follows a word character and ends 1–8 letters or digits.
fn has_extension(text: &str) -> bool {
    let bytes = text.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b'.' || index == 0 {
            continue;
        }
        if !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_') {
            continue;
        }
        let mut length = 0;
        while length < 8
            && index + 1 + length < bytes.len()
            && bytes[index + 1 + length].is_ascii_alphanumeric()
        {
            length += 1;
        }
        let end = index + 1 + length;
        if length > 0 && (end >= bytes.len() || !bytes[end].is_ascii_alphanumeric()) {
            return true;
        }
    }
    false
}

/// Settled rounds of one exact brief toward one bot (03 §4.2): the trailing
/// run of settled works with one outcome. Three or more identical rounds in
/// a row — same state, same text — means the chain is spinning; a round with
/// a different outcome, an open or a cancelled item breaks the run, because
/// then something did change. The count is the honest signal the table has;
/// the design's workspace digest has no persisted counterpart yet.
pub fn identical_rounds(
    db: &Database,
    from_bot_id: &str,
    to_bot_id: &str,
    brief: &str,
) -> TeamResult<Option<(usize, String)>> {
    let rows = query_rows(
        db.conn(),
        "WHERE w.from_bot_id = ?1 AND w.to_bot_id = ?2 AND w.brief = ?3
         ORDER BY w.created_at DESC, w.rowid DESC",
        &[&from_bot_id, &to_bot_id, &brief],
    )?;
    let works = resolve(db, rows)?;
    let mut rounds = 0usize;
    let mut sample: Option<String> = None;
    for work in &works {
        let text = match work.state.as_str() {
            "completed" => work.result.as_deref(),
            "failed" => work.error.as_deref(),
            // Open or cancelled work is a change in the chain, not another
            // identical round.
            _ => break,
        };
        let Some(text) = text.map(str::trim).filter(|text| !text.is_empty()) else {
            break;
        };
        if let Some(sample) = sample.as_deref() {
            if sample != text {
                break;
            }
        } else {
            sample = Some(text.to_string());
        }
        rounds += 1;
    }
    if rounds >= 3 {
        Ok(Some((rounds, sample.unwrap().chars().take(400).collect())))
    } else {
        Ok(None)
    }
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

use states::message_id_of as work_message_id;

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
    let tasks: Vec<(String, String, String, Option<String>)> = db
        .conn()
        .prepare_cached(
            "SELECT m.id, m.target_session_id, m.content, w.work_dir
             FROM session_collaboration_messages m
             LEFT JOIN team_work w ON w.collaboration_message_id = m.id
             WHERE m.plugin_id = ?1 AND m.status = 'queued' AND m.kind = 'task'
             ORDER BY m.created_at",
        )?
        .query_map(params![TEAM_PRINCIPAL], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut deliveries = Vec::with_capacity(tasks.len());
    let mut seen_targets = std::collections::HashSet::new();
    for (task_id, target_session, content, work_dir) in tasks {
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
            // The per-turn file root the delegator attached (02 §7.3);
            // the delivery turn runs there instead of the worker's folder.
            "workDir": work_dir,
        }));
    }
    Ok(json!({ "deliveries": deliveries }))
}
