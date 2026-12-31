//! The settle-hook seam (docs/design/bot-team/02-architecture.md §7.2): the
//! collaboration layer asks these two queries when a turn settles, a
//! message is cancelled, or the startup fence runs. A parent whose message
//! finished while a child is open holds its report; the event that closes
//! the last child releases it — once, idempotent by the receipt's own
//! reply uniqueness.

use std::collections::HashMap;

use rusqlite::{params, OptionalExtension};

use super::super::TeamResult;
use super::states::{message_id_of, resolved_state};
use crate::db::Database;

/// True when the report of the message a settle is about to send is a team
/// parent's held result (03 §4.2): the work message completed, but an open
/// child keeps the tree unsettled, so the delegator's receipt waits. The
/// derived `running` state is exactly that hold. Non-team messages are never
/// held.
pub fn holds_open_children(db: &Database, message_id: &str) -> TeamResult<bool> {
    let work_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT id FROM team_work WHERE collaboration_message_id = ?1")?
        .query_row(params![message_id], |row| row.get(0))
        .optional()?;
    let Some(work_id) = work_id else {
        return Ok(false);
    };
    let mut memo = HashMap::new();
    Ok(resolved_state(db, &work_id, &mut memo)? == "running")
}

/// Team parents whose held report is due now (03 §4.2): the message
/// completed with the callback opted in, no receipt exists yet, and every
/// child has settled — the last one usually in the settle or cancel that
/// calls this sweep. Firing stays idempotent through the receipt's own
/// reply uniqueness, so a sweep that finds nothing new is a no-op.
pub fn released_parents(db: &Database) -> TeamResult<Vec<String>> {
    let candidates: Vec<String> = db
        .conn()
        .prepare_cached(
            "SELECT w.id FROM team_work w
             JOIN session_collaboration_messages m ON m.id = w.collaboration_message_id
             WHERE m.status = 'completed' AND m.notify_on_completion = 1
               AND NOT EXISTS (SELECT 1 FROM session_collaboration_messages receipt
                               WHERE receipt.kind = 'completion'
                                 AND receipt.reply_to_message_id = m.id)",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut memo = HashMap::new();
    let mut due = Vec::new();
    for id in candidates {
        if resolved_state(db, &id, &mut memo)? == "completed" {
            if let Some(message_id) = message_id_of(db, &id)? {
                due.push(message_id);
            }
        }
    }
    Ok(due)
}
