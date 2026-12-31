import type { TeamContext } from "@pi-desktop/shared";
import { TEAM_TOOL_NAMES } from "@pi-desktop/shared";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import { MAX_TEAM_SECTION_CHARS, teamPrompt } from "./team-prompt.js";

const chief: TeamContext = {
  bot: { id: "bot_1", name: "Chief", role: "Team lead", isMain: true, instructions: "Keep bots focused." },
  roster: [{ name: "Reviewer", role: "Reviews diffs", isMain: false }],
};
const reviewer: TeamContext = {
  bot: { id: "bot_2", name: "Reviewer", role: "Reviews diffs", isMain: false, instructions: "" },
  roster: [{ name: "Chief", role: "Team lead", isMain: true }],
};

function createRuntime(team: TeamContext | undefined, call = vi.fn()) {
  return new DesktopAgentRuntime({
    host: { call, onNotification: () => () => {} } as never,
    sessionId: "session-1",
    mode: "agent",
    team,
    provider: {
      id: "local",
      name: "Local",
      modelId: "m1",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "",
      authKind: "none",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    thinkingLevel: "off",
    onEvent: () => {},
  });
}

type RuntimeView = {
  activeTools(): Array<{ name: string; execute(id: string, args: unknown): Promise<unknown> }>;
  agent: { state: { messages: Parameters<typeof getCurrentSystemMessage>[0] } };
};

const view = (runtime: DesktopAgentRuntime) => runtime as unknown as RuntimeView;
const toolNames = (runtime: DesktopAgentRuntime) => view(runtime).activeTools().map((tool) => tool.name);
const sections = (runtime: DesktopAgentRuntime) =>
  getCurrentSystemMessage(view(runtime).agent.state.messages)?.sections ?? {};

describe("team prompt", () => {
  it("states the bot's identity, instructions and the other bots", () => {
    const prompt = teamPrompt(chief);
    expect(prompt).toContain("You are Chief, Team lead");
    expect(prompt).toContain("You are a Main Bot");
    expect(prompt).toContain("Keep bots focused.");
    expect(prompt).toContain("- Reviewer: Reviews diffs");
    expect(teamPrompt(reviewer)).toContain("You are not a Main Bot");
    expect(teamPrompt(reviewer)).not.toContain("standing instructions");
  });

  it("cuts a long roster and keeps the instructions whole", () => {
    const instructions = "x".repeat(8_000);
    const prompt = teamPrompt({
      bot: { ...chief.bot, instructions },
      roster: Array.from({ length: 63 }, (_, index) => ({
        name: `Bot ${index}`,
        role: "r".repeat(80),
        isMain: false,
      })),
    });
    expect(prompt).toContain(instructions);
    expect(prompt).toContain("Use list_bots to see them.");
    expect(prompt.length - instructions.length).toBeLessThanOrEqual(MAX_TEAM_SECTION_CHARS);
  });
});

describe("a bot's runtime", () => {
  it("declares the team tools up front and offers no delegation or plan switch", () => {
    const names = toolNames(createRuntime(chief));
    expect(names).toEqual(expect.arrayContaining([...TEAM_TOOL_NAMES, "asktool", "Bash"]));
    for (const absent of ["Task", "TaskSend", "TaskList", "TaskStop", "EnterPlanMode"]) {
      expect(names).not.toContain(absent);
    }
  });

  it("teaches delegation instead of turning the bot away", () => {
    const prompt = teamPrompt(chief);
    expect(prompt).toContain("You lead through delegation");
    expect(prompt).toContain("delegate it with delegate_work");
    expect(prompt).toContain("Do the work yourself only when no teammate fits, or the user asked you personally");
    expect(prompt).toContain("Route file work to a teammate whose working folder covers those files");
    expect(prompt).toContain("the result returns to you here exactly once");
    expect(prompt).toContain("Do not delegate work back along the chain");
    expect(prompt).not.toContain("Bots cannot message each other");
  });

  it("binds the delegation rules the live runs showed missing", () => {
    const prompt = teamPrompt(chief);
    // A named teammate is delegated to even when the work looks done: the
    // user's point may be the handoff itself (live case: "re-delegate to
    // Coder" answered with "I already did this").
    expect(prompt).toContain("delegate to that bot even if you or another bot already did similar work");
    expect(prompt).toContain("Never refuse such a request because the work looks done");
    // A blocked or failed worker is reported, never silently redone by the
    // delegator (live case: the worker reported being blocked and the
    // delegator finished the work itself without telling the user).
    expect(prompt).toContain("If it failed or came back blocked, say so and name the blocker");
    expect(prompt).toContain("never quietly redo delegated work yourself");
    // The result is credited to the worker that produced it.
    expect(prompt).toContain("tell the user plainly what came back and that the worker produced it");
  });

  it("tells a folder-less bot to ask for a folder instead of guessing at files", () => {
    const prompt = teamPrompt(chief);
    expect(prompt).toContain("You have no working folder, so your file tools see no project files");
    expect(prompt).toContain("ask the user to set your working folder in Team settings");
    // A non-Main Bot is told a Main Bot can set it instead.
    expect(teamPrompt(reviewer)).toContain("(a Main Bot can also set it for you)");
  });

  it("names the working folder of the bot and of each teammate", () => {
    const prompt = teamPrompt({
      bot: { ...chief.bot, folder: "/work/repo" },
      roster: [
        { name: "Reviewer", role: "Reviews diffs", isMain: false, folder: "/work/repo" },
        { name: "Coder", role: "Writes code", isMain: false },
      ],
    });
    expect(prompt).toContain("Your working folder is /work/repo");
    expect(prompt).toContain("- Reviewer: Reviews diffs (works in /work/repo)");
    expect(prompt).toContain("- Coder: Writes code");
    expect(prompt).not.toContain("Coder: Writes code (works in");
  });

  it("leaves an ordinary session without team tools or a team section", () => {
    const runtime = createRuntime(undefined);
    expect(toolNames(runtime)).not.toContain("list_bots");
    expect(toolNames(runtime)).toContain("TaskList");
    expect(sections(runtime).team).toBeUndefined();
  });

  it("puts identity in the system prompt and follows profile edits", () => {
    const runtime = createRuntime(chief);
    expect(sections(runtime).team).toContain("You are Chief");
    const keys = Object.keys(sections(runtime));
    expect(keys.indexOf("team")).toBeGreaterThan(keys.indexOf("runtime"));

    runtime.setTeam({ ...chief, bot: { ...chief.bot, instructions: "Answer in French." } });
    expect(sections(runtime).team).toContain("Answer in French.");
    expect(sections(runtime).team).not.toContain("Keep bots focused.");
  });

  it("drops the team section and tools when the session stops being a bot", () => {
    const runtime = createRuntime(chief);
    runtime.setTeam(undefined);
    expect(sections(runtime).team).toBeFalsy();
    expect(toolNames(runtime)).not.toContain("create_bot");
    expect(toolNames(runtime)).toContain("TaskList");
  });

  it("sends tool calls to the host with the session, not a caller argument", async () => {
    const call = vi.fn().mockResolvedValue({ bots: [] });
    const runtime = createRuntime(chief, call);
    const listBots = view(runtime).activeTools().find((tool) => tool.name === "list_bots")!;
    await listBots.execute("call-1", {});
    expect(call).toHaveBeenCalledWith("team.tools.execute", {
      sessionId: "session-1",
      toolCallId: "call-1",
      turnId: undefined,
      toolName: "list_bots",
      args: {},
    });

    call.mockRejectedValueOnce(new Error("TEAM_FORBIDDEN: Only a Main Bot can create bots. Ask Chief."));
    const create = view(runtime).activeTools().find((tool) => tool.name === "create_bot")!;
    await expect(create.execute("call-2", { name: "A", role: "B" })).rejects.toThrow("Ask Chief");
  });

  it("withdraws the pending approval when the call is stopped", async () => {
    let decline: (error: Error) => void = () => {};
    const call = vi.fn((method: string) =>
      method === "team.tools.execute"
        ? new Promise((_, reject) => {
            decline = reject;
          })
        : Promise.resolve({ ok: true }),
    );
    const update = view(createRuntime(chief, call as never))
      .activeTools()
      .find((tool) => tool.name === "update_bot") as unknown as {
      execute(id: string, args: unknown, signal: AbortSignal): Promise<unknown>;
    };
    const stop = new AbortController();
    const pending = update.execute("call-3", { instructions: "New." }, stop.signal);
    stop.abort();
    expect(call).toHaveBeenCalledWith("tools.abort", {
      sessionId: "session-1",
      toolCallId: "call-3",
      toolName: "update_bot",
    });
    decline(new Error("TEAM_FORBIDDEN: not approved"));
    await expect(pending).rejects.toThrow("not approved");
  });
});
