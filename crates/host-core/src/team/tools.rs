//! Team tools a bot calls. The caller comes from the session; arguments only
//! name what to act on.

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::bots::{self, Bot, BotPatch, NewBot};
use super::context::bot_of_session;
use super::rights::{self, Actor};
use super::work;
use super::{migrations, TeamError, TeamResult};
use crate::db::Database;
use crate::secrets::SecretStore;
use crate::sessions;

pub struct ToolOutcome {
    pub result: Value,
    /// The team changed and open windows should refresh.
    pub changed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArguments {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateArguments {
    name: String,
    role: String,
    instructions: Option<String>,
    model: Option<String>,
    thinking: Option<String>,
    folder: Option<String>,
    section: Option<String>,
}

/// No preset, Main or private fields: a model cannot send them.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateArguments {
    bot: Option<String>,
    name: Option<String>,
    role: Option<String>,
    instructions: Option<String>,
    model: Option<String>,
    thinking: Option<String>,
    folder: Option<String>,
    section: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DelegateArguments {
    to: String,
    title: String,
    brief: String,
    request_id: Option<String>,
    follow_up_to: Option<String>,
    notify: Option<bool>,
    work_dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AskBackArguments {
    work_id: String,
    question: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswerWorkArguments {
    work_id: String,
    answer: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelWorkArguments {
    work_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteBotArguments {
    to: String,
    text: String,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct ListWorkArguments {
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct StopBotArguments {
    #[serde(default)]
    bot: Option<String>,
}

fn arguments<T: DeserializeOwned>(args: Value) -> TeamResult<T> {
    serde_json::from_value(args).map_err(|error| TeamError::invalid(error.to_string()))
}

/// The bot a call acts on: the named one, else the caller.
fn target(db: &Database, caller: &Bot, name: Option<&str>) -> TeamResult<Bot> {
    match name.map(str::trim) {
        Some(name) if !name.is_empty() => bots::get_by_name(db, name),
        _ => Ok(caller.clone()),
    }
}

fn describe(db: &Database, bot: &Bot, caller: &str) -> TeamResult<Value> {
    let working = match &bot.session_id {
        Some(id) => sessions::session_has_running_turn(db, id)?,
        None => false,
    };
    Ok(json!({
        "name": bot.name,
        "role": bot.role,
        "main": bot.is_main,
        "you": bot.id == caller,
        "model": bot.model_key().unwrap_or_else(|| "app default".to_string()),
        "folder": bot.project_path,
        "section": bot.section,
        "status": if working { "working" } else { "idle" },
    }))
}

pub fn execute(
    db: &Database,
    secrets: &SecretStore,
    session_id: &str,
    turn_id: Option<&str>,
    tool: &str,
    args: Value,
) -> TeamResult<ToolOutcome> {
    migrations::require_available(db.conn())?;
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let actor = Actor::Bot(Box::new(caller.clone()));
    match tool {
        "list_bots" => {
            let NoArguments {} = arguments(args)?;
            let bots = bots::list(db)?
                .iter()
                .map(|bot| describe(db, bot, &caller.id))
                .collect::<TeamResult<Vec<_>>>()?;
            Ok(ToolOutcome {
                result: json!({ "bots": bots }),
                changed: false,
            })
        }
        "create_bot" => {
            let input: CreateArguments = arguments(args)?;
            let bot = bots::create(
                db,
                secrets,
                &actor,
                NewBot {
                    name: input.name,
                    role: input.role,
                    instructions: input.instructions,
                    model: input.model,
                    thinking_level: input.thinking,
                    folder: input.folder,
                    section: input.section,
                    ..Default::default()
                },
            )?;
            Ok(ToolOutcome {
                result: json!({ "created": describe(db, &bot, &caller.id)? }),
                changed: true,
            })
        }
        "update_bot" => {
            let input: UpdateArguments = arguments(args)?;
            let target = target(db, &caller, input.bot.as_deref())?;
            // Its own turn is running, so "try again later" would loop forever.
            if input.folder.is_some() && target.id == caller.id && caller.is_main {
                return Err(TeamError::new(
                    "TEAM_BUSY",
                    "You cannot change your own working folder. Ask the user to change it.",
                ));
            }
            let bot = bots::update(
                db,
                secrets,
                &actor,
                &target.id,
                BotPatch {
                    name: input.name,
                    role: input.role,
                    instructions: input.instructions,
                    model: input.model,
                    thinking_level: input.thinking,
                    folder: input.folder,
                    section: input.section,
                    ..Default::default()
                },
            )?;
            Ok(ToolOutcome {
                result: json!({ "updated": describe(db, &bot, &caller.id)? }),
                changed: true,
            })
        }
        "delegate_work" => {
            let input: DelegateArguments = arguments(args)?;
            let result = work::delegate(
                db,
                session_id,
                turn_id,
                work::DelegateWork {
                    to: &input.to,
                    title: &input.title,
                    brief: &input.brief,
                    request_id: input.request_id.as_deref(),
                    follow_up_to: input.follow_up_to.as_deref(),
                    notify: input.notify,
                    work_dir: input.work_dir.as_deref(),
                },
            )?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        "ask_back" => {
            let input: AskBackArguments = arguments(args)?;
            let result = work::ask_back(db, session_id, turn_id, &input.work_id, &input.question)?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        "answer_work" => {
            let input: AnswerWorkArguments = arguments(args)?;
            let result = work::answer_work(db, session_id, turn_id, &input.work_id, &input.answer)?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        "cancel_work" => {
            let input: CancelWorkArguments = arguments(args)?;
            let result = work::cancel_work(db, &actor, &input.work_id, input.reason.as_deref())?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        "note_bot" => {
            let input: NoteBotArguments = arguments(args)?;
            let result = work::note_bot(db, session_id, turn_id, &input.to, &input.text)?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        "list_work" => {
            let input: ListWorkArguments = arguments(args)?;
            let result = work::list_work(db, session_id, input.scope.as_deref().unwrap_or(""))?;
            Ok(ToolOutcome {
                result,
                changed: false,
            })
        }
        "stop_bot" => {
            let input: StopBotArguments = arguments(args)?;
            let result = work::stop(db, session_id, input.bot.as_deref())?;
            Ok(ToolOutcome {
                result,
                changed: true,
            })
        }
        other => Err(TeamError::not_found(format!("unknown team tool: {other}"))),
    }
}

/// The approval host-core raises before a bot changes standing instructions.
/// Text from a web page or a file could otherwise make itself permanent in a
/// bot's system prompt.
pub struct InstructionChange {
    pub bot_id: String,
    pub bot_name: String,
    pub current: String,
    pub proposed: String,
}

/// `Some` when this tool call would change an existing bot's instructions. A
/// call that would be refused anyway fails here, so no card is shown for it.
/// Creating a bot needs no approval: it has no instructions to replace.
pub fn instruction_change(
    db: &Database,
    session_id: &str,
    tool: &str,
    args: &Value,
) -> TeamResult<Option<InstructionChange>> {
    if tool != "update_bot" {
        return Ok(None);
    }
    migrations::require_available(db.conn())?;
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let input: UpdateArguments = arguments(args.clone())?;
    let Some(proposed) = input.instructions.as_deref() else {
        return Ok(None);
    };
    let proposed = bots::instructions(proposed)?;
    let target = target(db, &caller, input.bot.as_deref())?;
    if proposed == target.instructions {
        return Ok(None);
    }
    let patch = BotPatch {
        instructions: Some(proposed.clone()),
        folder: input.folder,
        ..Default::default()
    };
    rights::may_update(
        &Actor::Bot(Box::new(caller)),
        &target,
        &patch,
        &bots::main_names(db)?,
    )?;
    Ok(Some(InstructionChange {
        bot_id: target.id,
        bot_name: target.name,
        current: target.instructions,
        proposed,
    }))
}

/// The Continue / Cancel pause (03 §4.2): a delegation whose exact brief has
/// already settled three times with the same outcome. The fields feed the
/// approval card.
pub struct DelegationLoop {
    pub to: String,
    pub title: String,
    pub brief: String,
    /// Identical settled rounds so far, including the ones the user saw.
    pub rounds: usize,
    /// The identical result or error text, truncated for the card.
    pub repeat: String,
}

/// `Some` when this delegate_work would replay a brief that keeps returning
/// the same outcome. The user confirms the next round instead of the chain
/// spinning between two bots without anyone noticing.
pub fn delegation_loop(
    db: &Database,
    session_id: &str,
    tool: &str,
    args: &Value,
) -> TeamResult<Option<DelegationLoop>> {
    if tool != "delegate_work" {
        return Ok(None);
    }
    migrations::require_available(db.conn())?;
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let input: DelegateArguments = arguments(args.clone())?;
    let target = bots::get_by_name(db, &input.to)?;
    let brief = input.brief.trim();
    let Some((rounds, repeat)) = work::identical_rounds(db, &caller.id, &target.id, brief)? else {
        return Ok(None);
    };
    Ok(Some(DelegationLoop {
        to: target.name,
        title: input.title,
        brief: brief.to_string(),
        rounds,
        repeat,
    }))
}

/// The approval host-core raises when a delegation names a working folder
/// outside the delegator's access set (02 §7.3): crossing a sub-team's
/// workspace boundary is the user's call, not the model's.
pub struct WorkDirRequest {
    pub to: String,
    pub work_dir: String,
    /// The delegator's current access set, shown on the card.
    pub access_set: Vec<String>,
}

/// `Some` when this delegate_work's `work_dir` is a folder the delegator's
/// access set does not cover. A folder inside the set delegates silently.
pub fn work_dir_request(
    db: &Database,
    session_id: &str,
    tool: &str,
    args: &Value,
) -> TeamResult<Option<WorkDirRequest>> {
    if tool != "delegate_work" {
        return Ok(None);
    }
    migrations::require_available(db.conn())?;
    let caller = bot_of_session(db, session_id)?
        .ok_or_else(|| TeamError::forbidden("Team tools work only in a bot's conversation."))?;
    let input: DelegateArguments = arguments(args.clone())?;
    let Some(raw) = input
        .work_dir
        .as_deref()
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
    else {
        return Ok(None);
    };
    // The same gate the delegation itself runs, so the card never shows for
    // a folder the user has not opened: that refusal needs no approval.
    let work_dir = bots::ensure_project_folder(db, raw)?;
    let access_set = bots::access_set(db, &caller.id)?;
    if access_set.contains(&work_dir) {
        return Ok(None);
    }
    Ok(Some(WorkDirRequest {
        to: input.to,
        work_dir,
        access_set,
    }))
}

/// The approval covers one bot and the text the user compared against. The call
/// names its target, so a rename or a newer text means the bot has to ask again.
pub fn ensure_unchanged(db: &Database, change: &InstructionChange) -> TeamResult<()> {
    let bot = bots::get(db, &change.bot_id)?;
    if bot.name == change.bot_name && bot.instructions == change.current {
        Ok(())
    } else {
        Err(TeamError::new(
            "TEAM_CONFLICT",
            "The bot changed while the user was deciding. Check list_bots before retrying.",
        ))
    }
}
