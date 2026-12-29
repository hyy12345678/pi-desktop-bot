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
use crate::state::AppState;
use crate::team::{self, Actor, BotPatch, NewBot, TeamError};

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
    /// Sent by the sidecar for every host proxy call.
    #[serde(default)]
    #[allow(dead_code)]
    turn_id: Option<String>,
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

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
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
        "team.tools.execute" => {
            let p: Tool = parse(params)?;
            let outcome = team::execute(&st.db, &st.secrets, &p.session_id, &p.tool_name, p.args)
                .map_err(error)?;
            (outcome.result, outcome.changed)
        }
        _ => return Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    };
    drop(st);
    if changed {
        emit_notification(tx, "team.changed", json!({})).await;
    }
    Ok(response)
}
