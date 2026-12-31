/**
 * Electron IPC handlers for the bot team (`team:*`). Thin forwarding to
 * host-core's `team.*` methods; every rule lives in the Rust side. Write
 * operations come from the main window only, and host-core emits
 * `team.changed` which `runtime/host.ts` forwards to the renderer.
 */
import { ErrorCodes, IPC, type PiBotImportReport, type PiBotStoreStatus, type TeamBot, type TeamSettings } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type TeamIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
};

function requireHost(getHost: () => HostProcess | null): HostProcess {
  const host = getHost();
  if (!host) {
    throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
  }
  return host;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw Object.assign(new Error(`${label} is invalid`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
  return value.trim();
}

/** Optional string fields: pass through trimmed, empty string means "none". */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function registerTeamIpc({ registrar, getHost }: TeamIpcDependencies): void {
  registrar.handle(IPC.invoke.teamOpen, async () => {
    const host = requireHost(getHost);
    return host.call<{ bots: TeamBot[] }>("team.open");
  });

  registrar.handle(IPC.invoke.teamBotList, async () => {
    const host = requireHost(getHost);
    return host.call<{ bots: TeamBot[] }>("team.bot.list");
  });

  registrar.handle(IPC.invoke.teamBotGet, async (req: { botId?: unknown }) => {
    const host = requireHost(getHost);
    const botId = requireNonEmptyString(req?.botId, "botId");
    return host.call<{ bot: TeamBot }>("team.bot.get", { botId });
  });

  registrar.handleWithEvent(
    IPC.invoke.teamBotCreate,
    async (event, req: { name?: unknown; role?: unknown; instructions?: unknown; model?: unknown; thinkingLevel?: unknown; folder?: unknown; section?: unknown; color?: unknown }) => {
      registrar.assertMainWindowSender(event);
      const host = requireHost(getHost);
      const name = requireNonEmptyString(req?.name, "name");
      const role = requireNonEmptyString(req?.role, "role");
      const instructions = optionalString(req?.instructions);
      const model = optionalString(req?.model);
      const thinkingLevel = optionalString(req?.thinkingLevel);
      const folder = optionalString(req?.folder);
      const section = optionalString(req?.section);
      const color = optionalString(req?.color);
      return host.call<{ bot: TeamBot }>("team.bot.create", {
        name,
        role,
        ...(instructions !== undefined ? { instructions } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(folder !== undefined ? { folder } : {}),
        ...(section !== undefined ? { section } : {}),
        ...(color !== undefined ? { color } : {}),
      });
    },
  );

  registrar.handleWithEvent(
    IPC.invoke.teamBotUpdate,
    async (event, req: { botId?: unknown; patch?: Record<string, unknown> }) => {
      registrar.assertMainWindowSender(event);
      const host = requireHost(getHost);
      const botId = requireNonEmptyString(req?.botId, "botId");
      const patch = req?.patch;
      if (!patch || typeof patch !== "object") {
        throw Object.assign(new Error("patch is invalid"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      return host.call<{ bot: TeamBot }>("team.bot.update", { botId, patch });
    },
  );

  registrar.handleWithEvent(IPC.invoke.teamBotDelete, async (event, req: { botId?: unknown }) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    const botId = requireNonEmptyString(req?.botId, "botId");
    return host.call<{ ok: true }>("team.bot.delete", { botId });
  });

  registrar.handleWithEvent(IPC.invoke.teamBotRestore, async (event, req: { botId?: unknown }) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    const botId = requireNonEmptyString(req?.botId, "botId");
    return host.call<{ bot: TeamBot }>("team.bot.restore", { botId });
  });

  registrar.handleWithEvent(IPC.invoke.teamBotPurge, async (event, req: { botId?: unknown }) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    const botId = requireNonEmptyString(req?.botId, "botId");
    return host.call<{ ok: true }>("team.bot.purge", { botId });
  });

  registrar.handle(IPC.invoke.teamBotListDeleted, async () => {
    const host = requireHost(getHost);
    return host.call<{ bots: TeamBot[] }>("team.bot.listDeleted");
  });

  registrar.handle(IPC.invoke.teamWorkList, async (req: { botId?: unknown } | undefined) => {
    const host = requireHost(getHost);
    const botId =
      typeof req?.botId === "string" && req.botId.trim() ? req.botId.trim() : undefined;
    return host.call("team.work.list", { botId });
  });

  registrar.handleWithEvent(IPC.invoke.teamWorkCancel, async (event, req: { workId?: unknown; reason?: unknown }) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    const workId = requireNonEmptyString(req?.workId, "workId");
    const reason = optionalString(req?.reason);
    return host.call<{ ok: true }>("team.work.cancel", {
      workId,
      ...(reason !== undefined ? { reason } : {}),
    });
  });

  registrar.handle(IPC.invoke.teamSettingsGet, async () => {
    const host = requireHost(getHost);
    return host.call<{ settings: TeamSettings }>("team.settings.get");
  });

  registrar.handleWithEvent(
    IPC.invoke.teamSettingsSet,
    async (event, req: { defaultModel?: unknown }) => {
      registrar.assertMainWindowSender(event);
      const host = requireHost(getHost);
      const defaultModel = optionalString(req?.defaultModel);
      return host.call<{ settings: TeamSettings }>("team.settings.set", {
        ...(defaultModel !== undefined ? { defaultModel } : {}),
      });
    },
  );

  registrar.handleWithEvent(IPC.invoke.teamConversationOpen, async (event, req: { botId?: unknown }) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    const botId = requireNonEmptyString(req?.botId, "botId");
    return host.call<{ sessionId: string }>("team.conversation.open", { botId });
  });

  registrar.handle(IPC.invoke.teamImportPiBotStoreStatus, async () => {
    const host = requireHost(getHost);
    return host.call<{ status: PiBotStoreStatus }>("team.import.piBotStoreStatus");
  });

  registrar.handleWithEvent(IPC.invoke.teamImportPiBotStore, async (event) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    return host.call<{ report: PiBotImportReport }>("team.import.piBotStore");
  });

  registrar.handleWithEvent(IPC.invoke.teamImportPiBotStoreDismiss, async (event) => {
    registrar.assertMainWindowSender(event);
    const host = requireHost(getHost);
    return host.call<{ ok: true }>("team.import.piBotStoreDismiss");
  });
}
