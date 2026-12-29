import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("a bot's launch carries its team context and no delegates", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.team-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundleDir = join(temp, "bundle");
    await build({
      stdin: {
        contents: `export * from "./session-launch";`,
        resolveDir: join(root, "apps/desktop/electron/main/runtime"),
      },
      outdir: bundleDir,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      splitting: true,
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "stdin.js")).href);
    const provider = {
      id: "fixture-provider",
      name: "Fixture provider",
      authKind: "none",
      apiStyle: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "fixture-model",
      models: [],
    };
    const context = {
      bot: { id: "bot_1", name: "Chief", role: "Team lead", isMain: true, instructions: "" },
      roster: [],
    };
    let binding;
    let contextError;
    const contextRequests = [];
    const reviewer = { name: "reviewer", description: "Review.", tools: ["Read"], prompt: "Review." };
    const host = {
      isAvailable: () => true,
      async call(method, input) {
        if (method === "session.get") return { session: { mode: "agent" } };
        if (method === "team.context.forSession") {
          contextRequests.push(input);
          if (contextError) throw contextError;
          return { context: binding.state === "active" ? context : null };
        }
        if (method === "commandShells.list") {
          const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") {
          return { subagents: [{ name: "reviewer", content: "---\nname: reviewer\ndescription: Review.\ntools: [Read]\n---\nReview." }] };
        }
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const launchRuntime = createSessionLaunchRuntime({
      runtimeState: { host, sidecar: { setVendorAuthBindings() {}, setRoleValidator() {} }, agentHostBridge: null },
      logger: { app() {} },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: () => undefined,
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    });
    const launch = async () =>
      (await launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        // The caller passes the session as host-core returned it.
        { providerId: provider.id, modelId: provider.defaultModelId, ...(binding ? { team: binding } : {}) },
        { defaultProviderId: provider.id, defaultModelId: provider.defaultModelId, defaultMode: "agent" },
      )).sidecarParams;

    const ordinary = await launch();
    assert.equal("team" in ordinary, false);
    assert.ok(ordinary.subagents.length > 0, "ordinary sessions keep their delegates");
    assert.deepEqual(contextRequests, []);

    binding = { botId: "bot_1", part: 1, state: "active" };
    const bot = await launch();
    assert.deepEqual(bot.team, context);
    assert.deepEqual(bot.subagents, []);
    assert.deepEqual(contextRequests, [{ sessionId: "session-fixture" }]);

    binding = { ...binding, state: "archived" };
    const closed = await launch();
    assert.equal("team" in closed, false);

    binding = { ...binding, state: "active" };
    contextError = new Error("fixture host failure");
    await assert.rejects(launch(), /fixture host failure/);
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
