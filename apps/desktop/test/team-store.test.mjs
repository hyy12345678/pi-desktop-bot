import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/** The real store and sync, with the preload bridge and host status faked. */
test("the team store recovers with the host and follows team changes", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.team-store-test-"));
  try {
    const hostStatusListeners = [];
    globalThis.__hostStatusListeners = hostStatusListeners;
    await build({
      stdin: {
        contents: `export * from "./team-sync"; export * from "./team-store";`,
        resolveDir: join(root, "apps/desktop/src/features/team"),
        loader: "ts",
      },
      outfile: join(temp, "bundle.mjs"),
      bundle: true,
      format: "esm",
      nodePaths: [join(root, "apps/desktop/node_modules")],
      plugins: [
        {
          name: "fake-api",
          setup(builder) {
            builder.onResolve({ filter: /lib\/api$/ }, () => ({ path: "api", namespace: "fake" }));
            builder.onLoad({ filter: /^api$/, namespace: "fake" }, () => ({
              contents: `
                export const invoke = (...args) => globalThis.__invoke(...args);
                export const api = { onHostStatus: (listener) => {
                  globalThis.__hostStatusListeners.push(listener);
                  return () => { const list = globalThis.__hostStatusListeners; const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
                } };`,
            }));
          },
        },
      ],
    });

    const listeners = new Map();
    globalThis.window = {
      piDesktop: {
        on: (channel, listener) => {
          listeners.set(channel, listener);
          return () => listeners.delete(channel);
        },
      },
    };
    let bots = [{ id: "bot_1", name: "Chief", role: "Team lead", isMain: true, sessionId: "s1" }];
    let failure = new Error("host unavailable");
    const calls = [];
    globalThis.__invoke = async (channel) => {
      calls.push(channel);
      if (channel === "pi-desktop/team/open") {
        if (failure) throw failure;
        return { bots };
      }
      if (channel === "pi-desktop/team/bot/delete") return { ok: true };
      throw new Error(`unexpected channel ${channel}`);
    };

    const { startTeamSync, useTeamStore } = await import(
      pathToFileURL(join(temp, "bundle.mjs")).href
    );
    const settled = () => new Promise((resolve) => setTimeout(resolve, 10));
    const stop = startTeamSync();
    await settled();
    // A failed first load keeps the store unloaded without wiping state.
    assert.equal(useTeamStore.getState().loaded, false);
    assert.deepEqual(useTeamStore.getState().bots, []);

    // A sidecar coming back says nothing about the team.
    failure = null;
    for (const listener of [...hostStatusListeners]) listener({ ok: true, component: "sidecar" });
    await settled();
    assert.equal(useTeamStore.getState().loaded, false, "a sidecar restart does not reload the team");

    // The host coming back reloads the roster.
    for (const listener of [...hostStatusListeners]) listener({ ok: true, component: "host" });
    await settled();
    assert.equal(useTeamStore.getState().loaded, true);
    assert.deepEqual(useTeamStore.getState().bots, bots);
    assert.equal(useTeamStore.getState().botById("bot_1")?.name, "Chief");
    assert.equal(useTeamStore.getState().botById("bot_2"), undefined);

    // A team change (for example a bot created by Chief) refreshes the roster.
    bots = [
      ...bots,
      { id: "bot_2", name: "Reviewer", role: "Reviews", isMain: false, sessionId: "s2" },
    ];
    listeners.get("pi-desktop/team/event/changed")();
    await settled();
    assert.equal(useTeamStore.getState().bots.length, 2);

    // The sidebar's management entries route through the store: "+" and the
    // row menu leave a one-shot editor request for the settings page.
    useTeamStore.getState().openTeamEditor({ kind: "new" });
    assert.deepEqual(useTeamStore.getState().pendingEditor, { kind: "new" });
    useTeamStore.getState().openTeamEditor({ kind: "bot", botId: "bot_2" });
    assert.deepEqual(useTeamStore.getState().pendingEditor, { kind: "bot", botId: "bot_2" });
    useTeamStore.getState().clearPendingEditor();
    assert.equal(useTeamStore.getState().pendingEditor, null);

    // The context menu's delete goes through the same soft-delete RPC the
    // settings page uses, then refreshes the roster.
    await useTeamStore.getState().deleteBot("bot_2");
    assert.ok(calls.includes("pi-desktop/team/bot/delete"), "delete RPC not forwarded");
    assert.ok(calls.lastIndexOf("pi-desktop/team/bot/delete") < calls.lastIndexOf("pi-desktop/team/open"),
      "the roster was not refreshed after the delete");

    stop();
    assert.equal(listeners.size, 0, "the team change listener is unsubscribed");
    assert.equal(hostStatusListeners.length, 0, "the host status listener is unsubscribed");
  } finally {
    delete globalThis.window;
    delete globalThis.__invoke;
    delete globalThis.__hostStatusListeners;
    await rm(temp, { recursive: true, force: true });
  }
});
