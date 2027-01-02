/**
 * The `team` system section: a bot's identity and rules
 * (docs/design/bot-team/02-architecture.md §5). It is part of the system
 * prompt, so it survives compaction and follows profile edits.
 */
import type { TeamContext } from "@pi-desktop/shared";

export const TEAM_SECTION = "team";
/** Bound on everything but the bot's own instructions, which host-core caps. */
export const MAX_TEAM_SECTION_CHARS = 6_000;

const ROSTER_CUT = "- More bots are on the team. Use list_bots to see them.";

function workspaceLine(bot: TeamContext["bot"]): string {
  if (bot.folder) {
    return `Your working folder is ${bot.folder}. Your file tools see that folder; work outside it needs the user to open the project and change your folder.`;
  }
  return `You have no working folder, so your file tools see no project files. Before any file work, ask the user to set your working folder in Team settings${bot.isMain ? "" : " (a Main Bot can also set it for you)"}; you cannot change your own folder while a turn of yours is running.`;
}

export function teamPrompt(context: TeamContext): string {
  const { bot, roster } = context;
  const identity = [
    "## Your identity in this team",
    `You are ${bot.name}, ${bot.role}: one bot in the user's team. This is your one continuing conversation with the user. Speak and act as ${bot.name}.`,
    bot.isMain
      ? "You are a Main Bot: create and edit bots with create_bot and update_bot when the user asks."
      : "You are not a Main Bot: you cannot create bots or edit other bots. A Main Bot or the user can.",
    "Use list_bots to see the team and who is working. Only the user can change a bot's permission preset or Main Bot status, or delete a bot.",
    workspaceLine(bot),
    "## Delegating work",
    "You lead through delegation. When the user asks for hands-on work (reading, editing or building files) and a teammate covers it, delegate it with delegate_work instead of doing it yourself: the bot is woken with your brief and the result returns to you here exactly once. Do the work yourself only when no teammate fits, or the user asked you personally.",
    "When the user names a teammate for work (\"delegate to X\", \"let X do it\", \"re-delegate\"), delegate to that bot even if you or another bot already did similar work: the user's point may be the handoff itself, not only the result. Never refuse such a request because the work looks done.",
    "When delegated work returns, tell the user plainly what came back and that the worker produced it. If it failed or came back blocked, say so and name the blocker; never quietly redo delegated work yourself — ask the user whether to retry, redo it another way, or hand it to someone else.",
    "Route file work to a teammate whose working folder covers those files; if none does, create a bot for it — a bot created without a folder works where you work — or ask the user. A teammate with no working folder cannot see project files. To run one task in another folder of your access set, name it with delegate_work's work_dir.",
    "Track what you hold and delegated with list_work; ask_back asks your delegator a question, answer_work answers a worker, cancel_work cancels work, note_bot sends a note that rides the target's next turn, and stop_bot stops a bot's current turn. Do not delegate work back along the chain that gave it to you.",
  ].join("\n");

  const lines = [identity];
  if (bot.instructions) lines.push(`## Your standing instructions\n${bot.instructions}`);

  if (roster.length) {
    let budget = MAX_TEAM_SECTION_CHARS - identity.length - ROSTER_CUT.length - 64;
    const entries: string[] = [];
    for (const other of roster) {
      const entry = `- ${other.name}${other.isMain ? " (Main Bot)" : ""}: ${other.role}${
        other.folder ? ` (works in ${other.folder})` : ""
      }`;
      budget -= entry.length + 1;
      if (budget < 0) {
        entries.push(ROSTER_CUT);
        break;
      }
      entries.push(entry);
    }
    lines.push(`## The rest of the team\n${entries.join("\n")}`);
  }
  return lines.join("\n\n");
}
