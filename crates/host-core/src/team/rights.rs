//! Who may do what (03-features §3). Every mutation passes through here.

use super::bots::{Bot, BotPatch, NewBot};
use super::{TeamError, TeamResult};

/// The caller: the desktop user, or the bot that owns the calling session.
#[derive(Debug, Clone)]
pub enum Actor {
    User,
    Bot(Box<Bot>),
}

fn ask_main(mains: &[String]) -> String {
    if mains.is_empty() {
        "Ask the user.".to_string()
    } else {
        format!("Ask {}.", mains.join(" or "))
    }
}

pub(super) fn may_create(actor: &Actor, input: &NewBot, mains: &[String]) -> TeamResult<()> {
    match actor {
        Actor::User => Ok(()),
        Actor::Bot(bot) if !bot.is_main => Err(TeamError::forbidden(format!(
            "Only a Main Bot can create bots. {}",
            ask_main(mains)
        ))),
        Actor::Bot(_) if input.is_main.is_some() || input.permission_mode.is_some() => Err(
            TeamError::forbidden("Only the user can set Main Bot status or the permission preset."),
        ),
        Actor::Bot(_) => Ok(()),
    }
}

pub(super) fn may_update(
    actor: &Actor,
    target: &Bot,
    patch: &BotPatch,
    mains: &[String],
) -> TeamResult<()> {
    let bot = match actor {
        Actor::User => return Ok(()),
        Actor::Bot(bot) => bot,
    };
    if patch.is_main.is_some() || patch.permission_mode.is_some() {
        return Err(TeamError::forbidden(
            "Only the user can set Main Bot status or the permission preset.",
        ));
    }
    if bot.id != target.id && !bot.is_main {
        return Err(TeamError::forbidden(format!(
            "Only a Main Bot can edit other bots. {}",
            ask_main(mains)
        )));
    }
    // The folder decides what a bot can read without asking, so an ordinary bot
    // cannot move itself into another project.
    if patch.folder.is_some() && !bot.is_main {
        return Err(TeamError::forbidden(format!(
            "Only a Main Bot or the user can change a bot's working folder. {}",
            ask_main(mains)
        )));
    }
    Ok(())
}

pub(super) fn may_delete(actor: &Actor) -> TeamResult<()> {
    match actor {
        Actor::User => Ok(()),
        Actor::Bot(_) => Err(TeamError::forbidden("Only the user can delete bots.")),
    }
}
