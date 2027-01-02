//! Thin adapter for the bot team: the `team.*` methods and the `team.changed`
//! notification. Every rule lives in `crate::team`.
//!
//! Electron main calls every method except `team.tools.execute` on the user's
//! behalf; the agent sidecar may reach only that one.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, rpc_err, JsonRpcError};
use crate::permissions::{PermissionDecision, PermissionRequestParams};
use crate::state::AppState;
use crate::team::{
    self, Actor, BotPatch, DelegationLoop, InstructionChange, NewBot, SettingsPatch, TeamError,
    WorkDirRequest,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoParams {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotId {
    bot_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkList {
    bot_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessageId {
    message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkCancel {
    work_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    bot_id: String,
    patch: BotPatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionId {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Tool {
    session_id: String,
    #[serde(default)]
    turn_id: Option<String>,
    /// Ties an approval card to the call, so stopping the call withdraws it.
    tool_call_id: String,
    tool_name: String,
    args: Value,
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(value)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))
}

fn error(error: TeamError) -> JsonRpcError {
    let code = match error.code {
        "TEAM_NOT_FOUND" => 1007,
        "TEAM_FORBIDDEN" => 1001,
        "TEAM_BUSY" | "TEAM_NAME_TAKEN" => 1008,
        "INTERNAL" => 1000,
        _ => 1002,
    };
    rpc_err(code, error.to_string(), error.code)
}

/// Ask the user before a bot changes standing instructions. The card is shown
/// whatever the session's permission mode is, and no session grant skips it.
/// The state lock is released while the user decides.
async fn confirm_instructions(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    p: &Tool,
    change: &InstructionChange,
) -> Result<(), JsonRpcError> {
    let refused = || {
        error(TeamError::forbidden(
            "The user did not approve the new instructions. Do not retry unless they ask.",
        ))
    };
    let (request, decision, mut stopped) = {
        let mut st = state.lock().await;
        // Also catches a Stop that arrived before this request did.
        let stopped = st
            .register_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name)
            .map_err(|code| rpc_err(1008, code.clone(), &code))?;
        if *stopped.borrow() {
            st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
            return Err(refused());
        }
        let (request, decision) =
            st.permissions
                .create_full_preview_request(PermissionRequestParams {
                    session_id: &p.session_id,
                    turn_id: p.turn_id.as_deref(),
                    tool_call_id: &p.tool_call_id,
                    tool_name: &p.tool_name,
                    args_preview: json!({
                        "bot": change.bot_name,
                        "newInstructions": change.proposed,
                        "currentInstructions": change.current,
                    }),
                    reason: "Changes a bot's standing instructions",
                    declared_risk: None,
                    command_shell_id: None,
                });
        st.register_pending_permission(
            &request.request_id,
            &request.session_id,
            &request.tool_call_id,
        );
        (request, decision, stopped)
    };
    emit_notification(tx, "permissions.request", json!(request)).await;
    let approved = tokio::select! {
        decision = decision => matches!(
            decision,
            Ok(PermissionDecision::AllowOnce | PermissionDecision::AllowSession)
        ),
        // `changed` also ends when the host shuts down.
        _ = stopped.changed() => false,
    };
    let mut st = state.lock().await;
    st.cancel_pending_permission(&p.session_id, &p.tool_call_id);
    st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
    if approved {
        Ok(())
    } else {
        Err(refused())
    }
}

/// The Continue / Cancel card of the no-change pause (03 §4.2): the same brief
/// has settled with the same outcome three times, so the next round is the
/// user's call. Same shape as the instruction card, including Stop
/// withdrawing it.
async fn confirm_delegation_loop(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    p: &Tool,
    paused: &DelegationLoop,
) -> Result<(), JsonRpcError> {
    let refused = || {
        error(TeamError::new(
            "TEAM_PAUSED",
            format!(
                "The user stopped the repeat: this brief has returned the same \
                 outcome {} times. Ask them how to proceed instead of \
                 delegating it again.",
                paused.rounds
            ),
        ))
    };
    let (request, decision, mut stopped) = {
        let mut st = state.lock().await;
        let stopped = st
            .register_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name)
            .map_err(|code| rpc_err(1008, code.clone(), &code))?;
        if *stopped.borrow() {
            st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
            return Err(refused());
        }
        let (request, decision) =
            st.permissions
                .create_full_preview_request(PermissionRequestParams {
                    session_id: &p.session_id,
                    turn_id: p.turn_id.as_deref(),
                    tool_call_id: &p.tool_call_id,
                    tool_name: &p.tool_name,
                    args_preview: json!({
                        "to": paused.to,
                        "title": paused.title,
                        "brief": paused.brief,
                        "rounds": paused.rounds,
                        "repeat": paused.repeat,
                    }),
                    reason: "The same delegated work keeps returning the same outcome",
                    declared_risk: None,
                    command_shell_id: None,
                });
        st.register_pending_permission(
            &request.request_id,
            &request.session_id,
            &request.tool_call_id,
        );
        (request, decision, stopped)
    };
    emit_notification(tx, "permissions.request", json!(request)).await;
    let approved = tokio::select! {
        decision = decision => matches!(
            decision,
            Ok(PermissionDecision::AllowOnce | PermissionDecision::AllowSession)
        ),
        _ = stopped.changed() => false,
    };
    let mut st = state.lock().await;
    st.cancel_pending_permission(&p.session_id, &p.tool_call_id);
    st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
    if approved {
        Ok(())
    } else {
        Err(refused())
    }
}

/// The workspace-boundary card (02 §7.3): a delegation naming a folder the
/// delegator's access set does not cover waits for the user's Continue.
/// Same shape as the other team cards, including Stop withdrawing it.
async fn confirm_work_dir(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    p: &Tool,
    request_info: &WorkDirRequest,
) -> Result<(), JsonRpcError> {
    let refused = || {
        error(TeamError::forbidden(format!(
            "The user did not approve running the work in \"{}\", which is outside \
             your workspace. Delegate inside your access set: {}.",
            request_info.work_dir,
            request_info.access_set.join(", ")
        )))
    };
    let (request, decision, mut stopped) = {
        let mut st = state.lock().await;
        let stopped = st
            .register_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name)
            .map_err(|code| rpc_err(1008, code.clone(), &code))?;
        if *stopped.borrow() {
            st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
            return Err(refused());
        }
        let (request, decision) =
            st.permissions
                .create_full_preview_request(PermissionRequestParams {
                    session_id: &p.session_id,
                    turn_id: p.turn_id.as_deref(),
                    tool_call_id: &p.tool_call_id,
                    tool_name: &p.tool_name,
                    args_preview: json!({
                        "to": request_info.to,
                        "workDir": request_info.work_dir,
                        "accessSet": request_info.access_set,
                    }),
                    reason: "Names a working folder outside the delegator's workspace",
                    declared_risk: None,
                    command_shell_id: None,
                });
        st.register_pending_permission(
            &request.request_id,
            &request.session_id,
            &request.tool_call_id,
        );
        (request, decision, stopped)
    };
    emit_notification(tx, "permissions.request", json!(request)).await;
    let approved = tokio::select! {
        decision = decision => matches!(
            decision,
            Ok(PermissionDecision::AllowOnce | PermissionDecision::AllowSession)
        ),
        _ = stopped.changed() => false,
    };
    let mut st = state.lock().await;
    st.cancel_pending_permission(&p.session_id, &p.tool_call_id);
    st.clear_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name);
    if approved {
        Ok(())
    } else {
        Err(refused())
    }
}

async fn execute_tool(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let p: Tool = parse(params)?;
    let change = {
        let st = state.lock().await;
        team::instruction_change(&st.db, &p.session_id, &p.tool_name, &p.args).map_err(error)?
    };
    if let Some(change) = &change {
        confirm_instructions(&state, tx, &p, change).await?;
    }
    // The no-change pause (03 §4.2): a delegation that would replay the same
    // brief waits for the user's Continue before it runs.
    let paused = {
        let st = state.lock().await;
        team::delegation_loop(&st.db, &p.session_id, &p.tool_name, &p.args).map_err(error)?
    };
    if let Some(paused) = &paused {
        confirm_delegation_loop(&state, tx, &p, paused).await?;
    }
    // A work_dir outside the delegator's access set is a workspace-boundary
    // crossing (02 §7.3): the user approves it or the delegation is refused.
    let work_dir = {
        let st = state.lock().await;
        team::work_dir_request(&st.db, &p.session_id, &p.tool_name, &p.args).map_err(error)?
    };
    if let Some(work_dir) = &work_dir {
        confirm_work_dir(&state, tx, &p, work_dir).await?;
    }
    let outcome = {
        let st = state.lock().await;
        if let Some(change) = &change {
            team::ensure_unchanged(&st.db, change).map_err(error)?;
        }
        team::execute(
            &st.db,
            &st.secrets,
            &p.session_id,
            p.turn_id.as_deref(),
            &p.tool_name,
            p.args.clone(),
        )
        .map_err(error)?
    };
    // The stopped bot's running turn is the runtime's to interrupt: tell main
    // which session (and turn) to stop.
    if p.tool_name == "stop_bot" {
        if let (Some(session), turn) = (
            outcome.result["session"].as_str(),
            outcome.result["turn"].as_str(),
        ) {
            emit_notification(
                tx,
                "team.stop",
                json!({ "sessionId": session, "turnId": turn }),
            )
            .await;
        }
    }
    if outcome.changed {
        emit_notification(tx, "team.changed", json!({})).await;
    }
    Ok(outcome.result)
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    // Takes the lock itself: it may wait for the user.
    if method == "team.tools.execute" {
        return execute_tool(state, tx, params).await;
    }
    let st = state.lock().await;
    let user = Actor::User;
    let (response, changed) = match method {
        "team.open" => {
            let NoParams {} = parse(params)?;
            let before = team::list_bots(&st.db).map_err(error)?.len();
            let bots = team::open(&st.db).map_err(error)?;
            let changed = bots.len() != before;
            (json!({ "bots": bots }), changed)
        }
        "team.bot.list" => {
            let NoParams {} = parse(params)?;
            let bots = team::list_bots(&st.db).map_err(error)?;
            (json!({ "bots": bots }), false)
        }
        "team.bot.get" => {
            let p: BotId = parse(params)?;
            let bot = team::get_bot(&st.db, &p.bot_id).map_err(error)?;
            (json!({ "bot": bot }), false)
        }
        "team.bot.create" => {
            let input: NewBot = parse(params)?;
            let bot = team::create_bot(&st.db, &st.secrets, &user, input).map_err(error)?;
            (json!({ "bot": bot }), true)
        }
        "team.bot.update" => {
            let p: Update = parse(params)?;
            let bot =
                team::update_bot(&st.db, &st.secrets, &user, &p.bot_id, p.patch).map_err(error)?;
            (json!({ "bot": bot }), true)
        }
        "team.bot.delete" => {
            let p: BotId = parse(params)?;
            team::delete_bot(&st.db, &user, &p.bot_id).map_err(error)?;
            (json!({ "ok": true }), true)
        }
        "team.bot.restore" => {
            let p: BotId = parse(params)?;
            let bot = team::restore_bot(&st.db, &user, &p.bot_id).map_err(error)?;
            (json!({ "bot": bot }), true)
        }
        "team.bot.purge" => {
            let p: BotId = parse(params)?;
            team::purge_bot(&st.db, &user, &p.bot_id).map_err(error)?;
            (json!({ "ok": true }), true)
        }
        "team.bot.listDeleted" => {
            let NoParams {} = parse(params)?;
            let bots = team::list_deleted_bots(&st.db).map_err(error)?;
            (json!({ "bots": bots }), false)
        }
        "team.work.list" => {
            let p: WorkList = parse(params)?;
            let work =
                team::list_work_for_user(&st.db, p.bot_id.as_deref().filter(|id| !id.is_empty()))
                    .map_err(error)?;
            (work, false)
        }
        "team.work.forMessage" => {
            let p: MessageId = parse(params)?;
            let work_dir = team::work_dir_for_message(&st.db, &p.message_id).map_err(error)?;
            (json!({ "workDir": work_dir }), false)
        }
        "team.work.cancel" => {
            let p: WorkCancel = parse(params)?;
            team::cancel_work(&st.db, &user, &p.work_id, p.reason.as_deref()).map_err(error)?;
            (json!({ "ok": true }), true)
        }
        "team.work.deliverable" => {
            let NoParams {} = parse(params)?;
            let deliveries = team::deliverable_work(&st.db).map_err(error)?;
            (deliveries, false)
        }
        "team.settings.get" => {
            let NoParams {} = parse(params)?;
            let settings = team::get_settings(&st.db).map_err(error)?;
            (json!({ "settings": settings }), false)
        }
        "team.settings.set" => {
            let patch: SettingsPatch = parse(params)?;
            let settings = team::set_settings(&st.db, &st.secrets, patch).map_err(error)?;
            (json!({ "settings": settings }), false)
        }
        "team.import.piBotStoreStatus" => {
            let NoParams {} = parse(params)?;
            let status: team::PiBotStoreStatus =
                team::pi_bot_store_status(&st.db, &st.data_dir).map_err(error)?;
            (json!({ "status": status }), false)
        }
        "team.import.piBotStore" => {
            let NoParams {} = parse(params)?;
            let report: team::PiBotImportReport =
                team::import_pi_bot_store(&st.db, &st.secrets, &st.data_dir).map_err(error)?;
            (json!({ "report": report }), !report.imported.is_empty())
        }
        "team.import.piBotStoreDismiss" => {
            let NoParams {} = parse(params)?;
            team::dismiss_pi_bot_store(&st.db).map_err(error)?;
            (json!({ "ok": true }), false)
        }
        "team.conversation.open" => {
            let p: BotId = parse(params)?;
            let session_id = team::open_conversation(&st.db, &p.bot_id).map_err(error)?;
            (json!({ "sessionId": session_id }), false)
        }
        "team.context.forSession" => {
            let p: SessionId = parse(params)?;
            let context = team::context_for_session(&st.db, &p.session_id).map_err(error)?;
            (json!({ "context": context }), false)
        }
        _ => return Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    };
    drop(st);
    if changed {
        emit_notification(tx, "team.changed", json!({})).await;
    }
    Ok(response)
}
