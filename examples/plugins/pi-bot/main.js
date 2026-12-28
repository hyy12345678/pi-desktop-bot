/**
 * PI Bot Team plugin entry point (CommonJS; the host injects the global `pi`).
 *
 * A lead agent gets a team of persistent specialist bots. Each bot lives in
 * its own durable session; the lead manages the team through agent tools and
 * the user can watch, open, or stop bots from the session-scoped team panel.
 */

const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

const STORE_VERSION = 1;
const STORE_FILE = "bots.json";
const MAX_BOTS_PER_OWNER = 16;
const MAX_ROSTER_ENTRIES = MAX_BOTS_PER_OWNER;
// `session/list` returns every session in scope with full summaries, so the
// roster reuses one read of the permission modes across polls.
const MODE_CACHE_MS = 60_000;
// Collaboration statuses in which the bot still has work in flight.
const WORKING_STATUSES = new Set(["running", "queued", "waiting_permission"]);
// Session-context read policy. Stable across restarts and content edits (the
// host freezes snapshots per context window); change the suffix only when the
// reminder's format or scope changes.
const SESSION_CONTEXT_KEY = "pi-bot.persona.v1";
// The host rejects session context above 4,096 UTF-8 bytes; keep a margin.
const REMINDER_MAX_BYTES = 4000;
const PERSONA_TRUNCATION_MARKER = " … [persona truncated; the full text is in this session's first message]";
const TEAM_RULES =
  "Team rules: do only work the lead assigns through bot messages; do not create, message, list, or manage other bots; finish each task with a short, self-contained report.";
const CLEANUP_COMMAND_ID = "pi-bot.cleanupOrphanedTeams";
// Lead-existence reads run in small batches so a large store cannot flood
// the host within the command's 30-second budget.
const CLEANUP_BATCH = 8;
const CLEANUP_STRINGS = {
  en: {
    title: "PI Bot: Clean up teams of deleted lead sessions",
    unavailable: "PI Bot: the team store is unavailable, so nothing was cleaned up.",
    none: "PI Bot: no teams of deleted lead sessions were found.",
    done: "PI Bot: removed {bots} bot record(s) from {teams} team(s) whose lead session was deleted. Bot sessions were kept.",
    skipped: " {n} team(s) were skipped because they could not be checked or are busy; run the command again later.",
    failed: "PI Bot: cleanup failed and nothing was removed: {message}",
  },
  zh: {
    title: "PI Bot：清理已删除主会话的团队",
    unavailable: "PI Bot：团队数据不可用，未做任何清理。",
    none: "PI Bot：没有发现主会话已删除的团队。",
    done: "PI Bot：已从 {teams} 个主会话已删除的团队中移除 {bots} 条 Bot 记录，Bot 会话均已保留。",
    skipped: "另有 {n} 个团队无法检查或正忙，已跳过，请稍后再运行。",
    failed: "PI Bot：清理失败，未移除任何记录：{message}",
  },
};
const LIMITS = {
  name: 48,
  role: 80,
  persona: 4000,
  message: 32000,
  modelKey: 200,
  idempotencyKey: 200,
  title: 80,
};
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const TOOL_NAMES = [
  "bot_create",
  "bot_list",
  "bot_send",
  "bot_status",
  "bot_result",
  "bot_cancel",
  "bot_update",
  "bot_remove",
];

let state = { version: STORE_VERSION, bots: [] };
let dataFile = null;
let loadPromise = null;
let writeChain = Promise.resolve();
let storeMode = "ready"; // "ready" | "readonly-newer" | "unavailable"
let storeIssue = null; // { code, message } while degraded; no writes are allowed
const creatingNames = new Set();
const mutatingBots = new Set();
const pendingCreates = new Map();
let modeCache = null; // { fetchedAt, modes: Map<sessionId, permissionMode> }

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function describeError(error) {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);
}

const GENERIC_HOST_CODES = new Set(["UNKNOWN", "PLUGIN_API_FAILED"]);

function errorCode(error) {
  if (error && typeof error === "object") {
    for (const field of ["code", "errorCode"]) {
      const value = error[field];
      if (typeof value === "string" && value && !GENERIC_HOST_CODES.has(value)) return value;
    }
  }
  return undefined;
}

function hostFailure(error, fallbackCode, prefix) {
  if (errorCode(error)) throw error;
  fail(fallbackCode, `${prefix}: ${describeError(error)}`);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBoundedString(value, max, allowEmpty = false) {
  if (typeof value !== "string") return false;
  if (value.length > max) return false;
  return allowEmpty ? true : value.trim().length > 0;
}

function parseRequiredText(value, field, max) {
  if (!isBoundedString(value, max)) {
    fail("INVALID_ARGUMENT", `${field} must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

function parseOptionalText(value, field, max) {
  if (value === undefined || value === null) return undefined;
  if (!isBoundedString(value, max, true)) {
    fail("INVALID_ARGUMENT", `${field} must be a string of at most ${max} characters`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseThinkingLevel(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !THINKING_LEVELS.includes(value)) {
    fail("INVALID_ARGUMENT", `thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`);
  }
  return value;
}

function parseOptionalUpdateText(value, field, max) {
  if (value === undefined || value === null) return undefined;
  return parseRequiredText(value, field, max);
}

function parsePersonaUpdate(value) {
  if (value === undefined || value === null) return undefined;
  if (!isBoundedString(value, LIMITS.persona, true)) {
    fail("INVALID_ARGUMENT", `persona must be a string of at most ${LIMITS.persona} characters`);
  }
  return value.trim();
}

function parseBooleanOption(value, field, defaultValue) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    fail("INVALID_ARGUMENT", `${field} must be a boolean`);
  }
  return value;
}

function storeError() {
  return storeIssue || {
    code: "BOT_STORE_UNREADABLE",
    message: "The bot team store is not available; reload the plugin and check file access before changing the team.",
  };
}

function degradeStore(mode, code, message) {
  storeMode = mode;
  storeIssue = { code, message };
  state = { version: STORE_VERSION, bots: [] };
  console.error(`[pi-bot] ${message}`);
}

function assertStoreReady() {
  if (storeMode === "ready") return;
  const issue = storeError();
  fail(issue.code, issue.message);
}

function sanitizeRecord(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isBoundedString(raw.id, 80)) return null;
  if (!isBoundedString(raw.name, LIMITS.name) || CONTROL_CHARS.test(raw.name)) return null;
  if (!isBoundedString(raw.role, LIMITS.role) || CONTROL_CHARS.test(raw.role)) return null;
  if (!isBoundedString(raw.ownerSessionId, 200) || !isBoundedString(raw.sessionId, 200)) return null;
  if (raw.persona !== undefined && typeof raw.persona !== "string") return null;
  const now = new Date().toISOString();
  const record = {
    id: raw.id.trim(),
    name: raw.name.trim(),
    role: raw.role.trim(),
    persona: (raw.persona || "").slice(0, LIMITS.persona),
    ownerSessionId: raw.ownerSessionId.trim(),
    sessionId: raw.sessionId.trim(),
    createdAt: isBoundedString(raw.createdAt, 64) ? raw.createdAt : now,
    updatedAt: isBoundedString(raw.updatedAt, 64) ? raw.updatedAt : now,
  };
  if (isBoundedString(raw.modelKey, LIMITS.modelKey)) record.modelKey = raw.modelKey.trim();
  if (THINKING_LEVELS.includes(raw.thinkingLevel)) record.thinkingLevel = raw.thinkingLevel;
  if (isBoundedString(raw.lastTaskAt, 64)) record.lastTaskAt = raw.lastTaskAt;
  if (isBoundedString(raw.lastMessageId, 200)) record.lastMessageId = raw.lastMessageId.trim();
  return record;
}

async function backupCorruptStore(reason) {
  state.bots = [];
  const backup = `${dataFile}.corrupt-${Date.now()}`;
  console.error(`[pi-bot] Bot store is unreadable (${reason}); moving it to ${path.basename(backup)}`);
  try {
    await fsp.rename(dataFile, backup);
  } catch (error) {
    console.error("[pi-bot] Could not back up the unreadable bot store", describeError(error));
  }
}

async function loadState() {
  const dir = await pi.plugin.getDataPath();
  dataFile = path.join(dir, STORE_FILE);
  state = { version: STORE_VERSION, bots: [] };
  storeMode = "ready";
  storeIssue = null;
  let raw;
  try {
    raw = await fsp.readFile(dataFile, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    degradeStore(
      "unavailable",
      "BOT_STORE_UNREADABLE",
      `The bot team store could not be read (${describeError(error)}). The team is unavailable to protect existing data; check file access for ${dataFile} and reload the plugin.`,
    );
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await backupCorruptStore("invalid JSON");
    return;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.bots) || !Number.isInteger(parsed.version) || parsed.version < 1) {
    await backupCorruptStore("unsupported format");
    return;
  }
  if (parsed.version > STORE_VERSION) {
    degradeStore(
      "readonly-newer",
      "BOT_STORE_UNSUPPORTED_VERSION",
      `The bot team store was written by a newer version of the PI Bot plugin (store version ${parsed.version}; this build reads version ${STORE_VERSION}). Update PI-Desktop or the plugin before changing the team. The store file was left unchanged.`,
    );
    return;
  }
  if (parsed.version < STORE_VERSION) {
    // No older released format exists while STORE_VERSION is 1. A format bump
    // adds its pure migration step here before older files are accepted.
    degradeStore(
      "unavailable",
      "BOT_STORE_UNREADABLE",
      `The bot team store uses an unsupported older format (store version ${parsed.version}). The store file was left unchanged.`,
    );
    return;
  }
  const seenIds = new Set();
  const seenSessions = new Set();
  const bots = [];
  for (const item of parsed.bots) {
    const record = sanitizeRecord(item);
    if (!record || seenIds.has(record.id) || seenSessions.has(record.sessionId)) continue;
    seenIds.add(record.id);
    seenSessions.add(record.sessionId);
    bots.push(record);
  }
  state.bots = bots;
}

function ensureLoaded() {
  if (!loadPromise) {
    loadPromise = loadState().catch((error) => {
      degradeStore(
        "unavailable",
        "BOT_STORE_UNREADABLE",
        `The bot team store could not be loaded (${describeError(error)}). The team is unavailable to protect existing data; check file access for ${dataFile || STORE_FILE} and reload the plugin.`,
      );
    });
  }
  return loadPromise;
}

function persist() {
  const run = async () => {
    if (!dataFile) throw new Error("bot store is not initialized");
    if (storeMode !== "ready") {
      const issue = storeError();
      fail(issue.code, issue.message);
    }
    // Snapshot at write time so a queued write never persists a state that a
    // failed earlier write has already rolled back.
    const snapshot = JSON.stringify({ version: STORE_VERSION, bots: state.bots }, null, 2);
    const tmp = `${dataFile}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    try {
      await fsp.writeFile(tmp, snapshot, "utf8");
      await fsp.rename(tmp, dataFile);
    } catch (error) {
      try {
        await fsp.unlink(tmp);
      } catch {
        // Temp file may not exist.
      }
      throw error;
    }
  };
  const next = writeChain.then(run);
  writeChain = next.catch(() => {});
  return next;
}

// ---------------------------------------------------------------------------
// Team helpers
// ---------------------------------------------------------------------------

function ownedBots(ownerSessionId) {
  return state.bots.filter((bot) => bot.ownerSessionId === ownerSessionId);
}

function findOwnedBot(ownerSessionId, ref) {
  const needle = ref.trim();
  const lower = needle.toLowerCase();
  return (
    state.bots.find((bot) => bot.ownerSessionId === ownerSessionId && bot.id === needle) ||
    state.bots.find((bot) => bot.ownerSessionId === ownerSessionId && bot.name.toLowerCase() === lower)
  );
}

function findBot(ownerSessionId, ref) {
  const bot = findOwnedBot(ownerSessionId, ref);
  if (!bot) {
    const known = ownedBots(ownerSessionId).map((item) => item.name);
    const hint = known.length > 0 ? `Known bots: ${known.join(", ")}.` : "This team has no bots yet; create one with bot_create.";
    fail("BOT_NOT_FOUND", `No bot "${ref.trim()}" in this team. ${hint} Use bot_list to check the team.`);
  }
  return bot;
}

function requireLeadContext(ctx) {
  const sessionId = typeof ctx?.sessionId === "string" ? ctx.sessionId.trim() : "";
  if (!sessionId) {
    fail("INVALID_ARGUMENT", "A session context is required to manage the bot team");
  }
  if (state.bots.some((bot) => bot.sessionId === sessionId)) {
    fail("PERMISSION_DENIED", "Only the lead session can manage the bot team; bot sessions must do the task they are given.");
  }
  return sessionId;
}

function lockBot(botId) {
  if (mutatingBots.has(botId)) {
    fail("BOT_BUSY", "This bot is already being updated or removed. Wait for the operation to finish, then retry.");
  }
  mutatingBots.add(botId);
}

function publicBot(bot) {
  const view = {
    id: bot.id,
    name: bot.name,
    role: bot.role,
    persona: bot.persona,
    sessionId: bot.sessionId,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
  if (bot.modelKey) view.modelKey = bot.modelKey;
  if (bot.thinkingLevel) view.thinkingLevel = bot.thinkingLevel;
  if (bot.lastTaskAt) view.lastTaskAt = bot.lastTaskAt;
  if (bot.lastMessageId) view.lastMessageId = bot.lastMessageId;
  return view;
}

/** Stable bot id for a caller idempotency key, scoped to the lead session. */
function keyedBotId(ownerSessionId, createKey) {
  const digest = crypto.createHash("sha256").update(`${ownerSessionId}\u0000${createKey}`).digest("hex");
  return `bot-${digest.slice(0, 12)}`;
}

function truncateTitle(text) {
  return text.length <= LIMITS.title ? text : `${text.slice(0, LIMITS.title - 1)}…`;
}

function sessionTitleFor(name, role) {
  return truncateTitle(`${name} · ${role}`);
}

function buildBootstrapPrompt({ name, role, persona, initialTask }) {
  const lines = [
    `You are "${name}", a persistent specialist bot on a lead agent's team.`,
    `Your role: ${role}`,
  ];
  if (persona) {
    lines.push("", "Standing instructions:", persona);
  }
  lines.push(
    "",
    "Working rules:",
    "- This session is your long-term working memory; keep it alive across tasks and refer back to earlier work.",
    "- Only do work assigned to you by the lead through bot messages. Do not create, message, list, or manage other bots; you are not the lead.",
    "- When you finish a task, reply with a short, self-contained report: what you did, what you found, and anything the lead should decide next.",
  );
  if (initialTask) {
    lines.push("", "Your first task:", "", initialTask);
  } else {
    lines.push("", "No task has been assigned yet. Briefly confirm your name and role, then wait for the lead to send work.");
  }
  return lines.join("\n");
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

/** Cut at a code-point boundary so the result stays within `maxBytes`. */
function truncateUtf8(text, maxBytes, marker) {
  if (utf8Bytes(text) <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - utf8Bytes(marker));
  let used = 0;
  let kept = "";
  for (const char of text) {
    const size = utf8Bytes(char);
    if (used + size > budget) break;
    kept += char;
    used += size;
  }
  return kept + marker;
}

/**
 * Identity reminder the host replays into the bot's model context for every
 * context window, so compaction cannot drop who the bot is. Bounded to
 * REMINDER_MAX_BYTES; only the persona is ever truncated.
 */
function buildPersonaReminder(bot) {
  const head = [
    "PI Bot Team record for this session, kept by the lead's team:",
    `You are "${bot.name}", a persistent specialist bot on a lead agent's team.`,
    `Your role: ${bot.role}`,
  ];
  if (!bot.persona) return [...head, TEAM_RULES].join("\n");
  const label = "Standing instructions from the lead:";
  const fixedBytes = utf8Bytes([...head, label, "", TEAM_RULES].join("\n"));
  const persona = truncateUtf8(bot.persona, REMINDER_MAX_BYTES - fixedBytes, PERSONA_TRUNCATION_MARKER);
  return [...head, label, persona, TEAM_RULES].join("\n");
}

// ---------------------------------------------------------------------------
// Desktop collaboration bridge
// ---------------------------------------------------------------------------

async function callCollaboration(operation, payload) {
  return pi.desktop.invoke({
    operation: `session/collaboration/${operation}`,
    args: [payload],
  });
}

/** The host reports a missing or deleted session as `NOT_FOUND`. */
function isHostNotFound(error) {
  return errorCode(error) === "NOT_FOUND";
}

/**
 * Refuse to detach a bot that still has work in flight: a detached bot keeps
 * running and its completion notice would reach a lead that can no longer
 * address it. A missing session has nothing running, so cleanup proceeds;
 * any other read failure is surfaced instead of guessing.
 */
async function assertBotNotWorking(bot) {
  let status;
  try {
    status = await callCollaboration("status", { sessionId: bot.sessionId });
  } catch (error) {
    if (isHostNotFound(error)) return;
    hostFailure(error, "BOT_STATUS_FAILED", `Could not check whether bot "${bot.name}" is working`);
  }
  if (isPlainObject(status) && WORKING_STATUSES.has(status.status)) {
    fail(
      "BOT_RUNNING",
      `Bot "${bot.name}" is still working (${status.status}). Stop it with bot_cancel or from the team panel, then remove it.`,
    );
  }
}

/**
 * Remove one record and persist, restoring it at its previous index when the
 * write fails. Callers hold the bot's mutation lock.
 */
async function removeRecord(bot) {
  const index = state.bots.indexOf(bot);
  if (index < 0) return;
  state.bots.splice(index, 1);
  try {
    await persist();
  } catch (error) {
    state.bots.splice(index, 0, bot);
    throw error;
  }
}

function liveView(source, includeUpdatedAt) {
  const live = { title: source.title, status: source.status };
  if (includeUpdatedAt) live.updatedAt = source.updatedAt;
  if (source.modelKey) live.modelKey = source.modelKey;
  if (source.providerName) live.providerName = source.providerName;
  if (source.modelName) live.modelName = source.modelName;
  return live;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

async function handleCreate(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const name = parseRequiredText(args?.name, "name", LIMITS.name);
  if (CONTROL_CHARS.test(name)) fail("INVALID_ARGUMENT", "name must not contain control characters");
  const role = parseRequiredText(args?.role, "role", LIMITS.role);
  if (CONTROL_CHARS.test(role)) fail("INVALID_ARGUMENT", "role must not contain control characters");
  const persona = parseOptionalText(args?.persona, "persona", LIMITS.persona) || "";
  const initialTask = parseOptionalText(args?.initialTask, "initialTask", LIMITS.message);
  const modelKey = parseOptionalText(args?.modelKey, "modelKey", LIMITS.modelKey);
  const thinkingLevel = parseThinkingLevel(args?.thinkingLevel);
  const createKey = parseOptionalText(args?.idempotencyKey, "idempotencyKey", LIMITS.idempotencyKey);
  if (createKey !== undefined && CONTROL_CHARS.test(createKey)) {
    fail("INVALID_ARGUMENT", "idempotencyKey must not contain control characters");
  }

  // A caller key names one creation: the bot id (and so the host spawn key)
  // is derived from it, so a retry after a lost response or a failed save
  // returns the same bot and session instead of a duplicate.
  const id = createKey ? keyedBotId(ownerSessionId, createKey) : `bot-${crypto.randomBytes(6).toString("hex")}`;
  if (createKey) {
    const prior = state.bots.find((bot) => bot.id === id);
    if (prior) {
      const same =
        prior.ownerSessionId === ownerSessionId &&
        prior.name === name &&
        prior.role === role &&
        prior.persona === persona &&
        (modelKey === undefined || prior.modelKey === modelKey) &&
        (thinkingLevel === undefined || prior.thinkingLevel === thinkingLevel);
      if (!same) {
        fail(
          "BOT_IDEMPOTENCY_CONFLICT",
          `idempotencyKey "${createKey}" already created bot "${prior.name}" with different settings. Use a new key for a different bot.`,
        );
      }
      return { ok: true, bot: publicBot(prior), replayed: true };
    }
  }

  const lowerName = name.toLowerCase();
  const lockKey = `${ownerSessionId}\u0000${lowerName}`;
  const existing = ownedBots(ownerSessionId);
  if (creatingNames.has(lockKey) || existing.some((bot) => bot.name.toLowerCase() === lowerName)) {
    fail(
      "BOT_NAME_TAKEN",
      `A bot named "${name}" already exists in this team. Pick another name, or message the existing bot with bot_send.`,
    );
  }
  if (existing.length + (pendingCreates.get(ownerSessionId) || 0) >= MAX_BOTS_PER_OWNER) {
    fail(
      "BOT_LIMIT_REACHED",
      `This team already has the maximum of ${MAX_BOTS_PER_OWNER} bots. Reuse an existing bot.`,
    );
  }

  creatingNames.add(lockKey);
  pendingCreates.set(ownerSessionId, (pendingCreates.get(ownerSessionId) || 0) + 1);
  try {
    const spawnArgs = {
      task: buildBootstrapPrompt({ name, role, persona, initialTask }),
      title: sessionTitleFor(name, role),
      notifyOnCompletion: false,
      idempotencyKey: `pi-bot:create:${id}`,
    };
    if (modelKey) spawnArgs.modelKey = modelKey;
    if (thinkingLevel) spawnArgs.thinkingLevel = thinkingLevel;

    let delivery;
    try {
      delivery = await callCollaboration("spawn", spawnArgs);
    } catch (error) {
      if (errorCode(error) === "MODEL_NOT_CONFIGURED") {
        // The lead only sees the message text, so say what the user must change
        // instead of letting the agent guess model keys. The host code is kept.
        fail(
          "MODEL_NOT_CONFIGURED",
          modelKey
            ? `Model "${modelKey}" is not a configured, ready model. Omit modelKey, or ask the user for a model key from Settings → Models (provider id/model id). Host: ${describeError(error)}`
            : `No model is enabled for AI delegation, so the bot has no model. Ask the user to open Settings → Models, edit the provider, click the Advanced button on a model's row in MODEL SETTINGS (not the provider's "Advanced settings"), turn on "Available for AI delegation", and save; then retry. Do not guess model keys. Host: ${describeError(error)}`,
        );
      }
      hostFailure(error, "BOT_SPAWN_FAILED", "Could not create the bot session");
    }
    if (
      !isPlainObject(delivery) ||
      typeof delivery.sessionId !== "string" ||
      !delivery.sessionId ||
      typeof delivery.messageId !== "string" ||
      !delivery.messageId
    ) {
      fail("BOT_SPAWN_FAILED", "The host did not report the created bot session");
    }

    const now = new Date().toISOString();
    const record = {
      id,
      name,
      role,
      persona,
      ownerSessionId,
      sessionId: delivery.sessionId,
      createdAt: now,
      updatedAt: now,
      lastMessageId: delivery.messageId,
    };
    if (initialTask) record.lastTaskAt = now;
    const resolvedModelKey = delivery.modelKey || modelKey;
    if (isBoundedString(resolvedModelKey, LIMITS.modelKey)) record.modelKey = resolvedModelKey.trim();
    const resolvedThinking = THINKING_LEVELS.includes(delivery.thinkingLevel)
      ? delivery.thinkingLevel
      : thinkingLevel;
    if (resolvedThinking) record.thinkingLevel = resolvedThinking;

    state.bots.push(record);
    try {
      await persist();
    } catch (error) {
      const index = state.bots.indexOf(record);
      if (index >= 0) state.bots.splice(index, 1);
      console.error("[pi-bot] Failed to persist a newly created bot", describeError(error));
      const retry = createKey
        ? " Retry bot_create with the same idempotencyKey to add this session to the team."
        : " The team may forget it after a restart; pass an idempotencyKey to bot_create so a retry can recover the session.";
      fail(
        "BOT_PERSIST_FAILED",
        `Bot "${name}" was created in session ${delivery.sessionId}, but saving the bot team failed (${describeError(error)}). The session still exists.${retry}`,
      );
    }

    const firstDispatch = { messageId: delivery.messageId, status: delivery.status };
    if (delivery.turnId) firstDispatch.turnId = delivery.turnId;
    return { ok: true, bot: publicBot(record), firstDispatch };
  } finally {
    creatingNames.delete(lockKey);
    const remaining = (pendingCreates.get(ownerSessionId) || 1) - 1;
    if (remaining > 0) pendingCreates.set(ownerSessionId, remaining);
    else pendingCreates.delete(ownerSessionId);
  }
}

async function handleList(_args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  let listed;
  try {
    listed = await callCollaboration("list", {});
  } catch (error) {
    hostFailure(error, "BOT_LIST_FAILED", "Could not list live sessions");
  }
  const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
  const bySession = new Map();
  for (const session of sessions) {
    if (isPlainObject(session) && typeof session.sessionId === "string") {
      bySession.set(session.sessionId, session);
    }
  }
  const team = ownedBots(ownerSessionId)
    .slice()
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  // The collaboration list is a bounded discovery window (most recently
  // updated Agent sessions), not an index. A bot it omits is checked by id,
  // and is reported unavailable only when the host confirms it is gone.
  const bots = await Promise.all(
    team.map(async (bot) => {
      const entry = { ...publicBot(bot), live: null, available: false };
      const listedSession = bySession.get(bot.sessionId);
      if (listedSession) {
        entry.live = liveView(listedSession, true);
        entry.available = true;
        return entry;
      }
      try {
        const status = await callCollaboration("status", { sessionId: bot.sessionId });
        entry.live = isPlainObject(status) ? liveView(status, false) : null;
        entry.available = true;
      } catch (error) {
        if (!isHostNotFound(error)) {
          entry.available = null;
          entry.liveError = { code: errorCode(error) || "BOT_STATUS_FAILED", message: describeError(error) };
        }
      }
      return entry;
    }),
  );
  return { ok: true, bots };
}

async function handleSend(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const bot = findBot(ownerSessionId, parseRequiredText(args?.bot, "bot", 200));
  const message = parseRequiredText(args?.message, "message", LIMITS.message);
  const kind = args?.kind === undefined ? "task" : args.kind;
  if (kind !== "task" && kind !== "message") {
    fail("INVALID_ARGUMENT", "kind must be \"task\" or \"message\"");
  }
  const deliveryMode = args?.delivery === undefined ? "queue" : args.delivery;
  if (deliveryMode !== "queue" && deliveryMode !== "immediate") {
    fail("INVALID_ARGUMENT", "delivery must be \"queue\" or \"immediate\"");
  }
  let notifyOnCompletion = args?.notifyOnCompletion;
  if (notifyOnCompletion === undefined) {
    notifyOnCompletion = kind === "task";
  } else if (typeof notifyOnCompletion !== "boolean") {
    fail("INVALID_ARGUMENT", "notifyOnCompletion must be a boolean");
  }
  const idempotencyKey = parseOptionalText(args?.idempotencyKey, "idempotencyKey", LIMITS.idempotencyKey);

  const payload = {
    sessionId: bot.sessionId,
    content: message,
    kind,
    notifyOnCompletion,
    delivery: deliveryMode,
  };
  if (idempotencyKey) payload.idempotencyKey = idempotencyKey;

  let sent;
  try {
    sent = await callCollaboration("send", payload);
  } catch (error) {
    hostFailure(error, "BOT_SEND_FAILED", `Could not send to bot "${bot.name}"`);
  }

  const now = new Date().toISOString();
  bot.updatedAt = now;
  if (isPlainObject(sent) && typeof sent.messageId === "string" && sent.messageId) {
    bot.lastMessageId = sent.messageId;
  }
  if (kind === "task") bot.lastTaskAt = now;

  const result = {
    ok: true,
    bot: publicBot(bot),
    delivery: {
      messageId: isPlainObject(sent) ? sent.messageId : undefined,
      status: isPlainObject(sent) ? sent.status : undefined,
    },
  };
  if (isPlainObject(sent) && sent.turnId) result.delivery.turnId = sent.turnId;

  try {
    await persist();
  } catch (error) {
    console.error("[pi-bot] Failed to persist bot bookkeeping after bot_send", describeError(error));
    result.warning = `The message was sent, but updating the bot team store failed: ${describeError(error)}`;
  }
  return result;
}

async function handleStatus(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const bot = findBot(ownerSessionId, parseRequiredText(args?.bot, "bot", 200));
  let status;
  try {
    status = await callCollaboration("status", { sessionId: bot.sessionId });
  } catch (error) {
    hostFailure(error, "BOT_STATUS_FAILED", `Could not read status for bot "${bot.name}"`);
  }
  return { ok: true, bot: publicBot(bot), status };
}

async function handleResult(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const bot = findBot(ownerSessionId, parseRequiredText(args?.bot, "bot", 200));
  const payload = { sessionId: bot.sessionId };
  const messageId = parseOptionalText(args?.messageId, "messageId", 200);
  const turnId = parseOptionalText(args?.turnId, "turnId", 200);
  if (messageId) payload.messageId = messageId;
  if (turnId) payload.turnId = turnId;
  let result;
  try {
    result = await callCollaboration("result", payload);
  } catch (error) {
    hostFailure(error, "BOT_RESULT_FAILED", `Could not read result for bot "${bot.name}"`);
  }
  return { ok: true, bot: publicBot(bot), result };
}

async function handleCancel(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const bot = findBot(ownerSessionId, parseRequiredText(args?.bot, "bot", 200));
  const payload = { sessionId: bot.sessionId };
  const messageId = parseOptionalText(args?.messageId, "messageId", 200);
  if (messageId) payload.messageId = messageId;
  let cancel;
  try {
    cancel = await callCollaboration("cancel", payload);
  } catch (error) {
    hostFailure(error, "BOT_CANCEL_FAILED", `Could not cancel work for bot "${bot.name}"`);
  }
  return { ok: true, bot: publicBot(bot), cancel };
}

async function handleUpdate(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const ref = parseRequiredText(args?.bot, "bot", 200);
  const name = parseOptionalUpdateText(args?.name, "name", LIMITS.name);
  if (name !== undefined && CONTROL_CHARS.test(name)) {
    fail("INVALID_ARGUMENT", "name must not contain control characters");
  }
  const role = parseOptionalUpdateText(args?.role, "role", LIMITS.role);
  if (role !== undefined && CONTROL_CHARS.test(role)) {
    fail("INVALID_ARGUMENT", "role must not contain control characters");
  }
  const persona = parsePersonaUpdate(args?.persona);
  const syncSessionTitle = parseBooleanOption(args?.syncSessionTitle, "syncSessionTitle", true);
  if (name === undefined && role === undefined && persona === undefined) {
    fail("INVALID_ARGUMENT", "Provide at least one of: name, role, persona");
  }

  const bot = findBot(ownerSessionId, ref);
  const nextName = name ?? bot.name;
  const nextRole = role ?? bot.role;
  const nextPersona = persona ?? bot.persona;
  const nameChanged = nextName !== bot.name;
  const titleChanged = nameChanged || nextRole !== bot.role;
  const changed = titleChanged || nextPersona !== bot.persona;
  if (!changed) {
    return { ok: true, bot: publicBot(bot), changed: false, titleSynced: false };
  }

  let nameLockKey = null;
  if (nameChanged) {
    const lowerName = nextName.toLowerCase();
    nameLockKey = `${ownerSessionId}\u0000${lowerName}`;
    const taken =
      creatingNames.has(nameLockKey) ||
      ownedBots(ownerSessionId).some(
        (candidate) => candidate !== bot && candidate.name.toLowerCase() === lowerName,
      );
    if (taken) {
      fail("BOT_NAME_TAKEN", `A bot named "${nextName}" already exists in this team. Pick another name.`);
    }
  }

  lockBot(bot.id);
  if (nameLockKey) creatingNames.add(nameLockKey);
  try {
    let titleSynced = false;
    if (titleChanged && syncSessionTitle) {
      let renamed;
      try {
        renamed = await pi.desktop.invoke({
          operation: "session/rename",
          args: [bot.sessionId, sessionTitleFor(nextName, nextRole)],
        });
      } catch (error) {
        hostFailure(error, "BOT_RENAME_FAILED", `Could not rename the session for bot "${bot.name}"`);
      }
      if (!isPlainObject(renamed) || renamed.ok !== true) {
        fail(
          "BOT_SESSION_MISSING",
          "The bot's session no longer exists; call bot_remove to clean up this team record, or retry bot_update with syncSessionTitle:false to update metadata only.",
        );
      }
      titleSynced = true;
    }

    const previous = { name: bot.name, role: bot.role, persona: bot.persona, updatedAt: bot.updatedAt };
    bot.name = nextName;
    bot.role = nextRole;
    bot.persona = nextPersona;
    bot.updatedAt = new Date().toISOString();
    try {
      await persist();
    } catch (error) {
      bot.name = previous.name;
      bot.role = previous.role;
      bot.persona = previous.persona;
      bot.updatedAt = previous.updatedAt;
      let titleNote = "The session title was not changed.";
      if (titleSynced) {
        titleNote = "The session title could not be restored.";
        try {
          const restored = await pi.desktop.invoke({
            operation: "session/rename",
            args: [bot.sessionId, sessionTitleFor(previous.name, previous.role)],
          });
          if (isPlainObject(restored) && restored.ok === true) {
            titleNote = "The session title was restored.";
          }
        } catch (restoreError) {
          console.error("[pi-bot] Failed to restore the session title after a persist failure", describeError(restoreError));
        }
      }
      fail(
        "BOT_PERSIST_FAILED",
        `The update to bot "${previous.name}" was not saved (${describeError(error)}). ${titleNote}`,
      );
    }
    return { ok: true, bot: publicBot(bot), changed: true, titleSynced };
  } finally {
    mutatingBots.delete(bot.id);
    if (nameLockKey) creatingNames.delete(nameLockKey);
  }
}

async function handleRemove(args, ctx) {
  await ensureLoaded();
  const ownerSessionId = requireLeadContext(ctx);
  assertStoreReady();
  const ref = parseRequiredText(args?.bot, "bot", 200);
  const deleteSession = parseBooleanOption(args?.deleteSession, "deleteSession", false);
  const bot = findBot(ownerSessionId, ref);
  lockBot(bot.id);
  try {
    await assertBotNotWorking(bot);
    let sessionOutcome = "kept";
    if (deleteSession) {
      let deleted;
      try {
        deleted = await pi.desktop.invoke({
          operation: "session/delete",
          args: [bot.sessionId],
          confirm: true,
        });
      } catch (error) {
        hostFailure(error, "BOT_DELETE_FAILED", `Could not delete the session for bot "${bot.name}"`);
      }
      if (isPlainObject(deleted) && deleted.ok === true) sessionOutcome = "deleted";
      else if (isPlainObject(deleted) && deleted.ok === false) sessionOutcome = "already-missing";
      else fail("BOT_DELETE_FAILED", "The host did not confirm deleting the bot session");
    }

    const removed = publicBot(bot);
    try {
      await removeRecord(bot);
    } catch (error) {
      const hint =
        sessionOutcome === "deleted"
          ? " The session is already gone, but the team record could not be removed and will reappear after a restart; repeat bot_remove to clear it."
          : "";
      fail(
        "BOT_PERSIST_FAILED",
        `Could not remove bot "${removed.name}" from the team (${describeError(error)}).${hint}`,
      );
    }
    return { ok: true, removed, sessionOutcome };
  } finally {
    mutatingBots.delete(bot.id);
  }
}

const TOOL_SPECS = [
  {
    name: "bot_create",
    risk: "medium",
    description:
      "Create a persistent specialist bot in this lead session's team. The bot runs in its own durable session, keeps a persona, and can be given an optional first task right away. The bot inherits this session's permission mode, including Auto. The other team tools are on-demand too: activate the ones you need with ToolSearch (exact names, up to four per call) before calling them.",
    schema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 48, description: "Short unique name within this team, for example \"Researcher\"." },
        role: { type: "string", minLength: 1, maxLength: 80, description: "One-line role, for example \"Researches libraries and summarizes trade-offs\"." },
        persona: { type: "string", maxLength: 4000, description: "Optional working style and standing instructions for this bot." },
        initialTask: { type: "string", maxLength: 32000, description: "Optional first task dispatched to the bot right after creation." },
        modelKey: { type: "string", maxLength: 200, description: "Optional model key (provider/model). The model must be enabled for AI delegation; omit to inherit." },
        thinkingLevel: { type: "string", enum: THINKING_LEVELS, description: "Optional thinking level for the bot's model." },
        idempotencyKey: { type: "string", maxLength: 200, description: "Optional key naming this one creation. Retrying with the same key and settings returns the same bot (replayed: true) instead of creating a duplicate, including after a failed save." },
      },
      required: ["name", "role"],
    },
    execute: handleCreate,
  },
  {
    name: "bot_list",
    risk: "low",
    description:
      "List the bots in this lead session's team together with their live session status. available: false means the host confirmed the bot's session is gone; available: null means it could not be checked (see liveError), so retry before removing the bot.",
    schema: { type: "object", properties: {} },
    execute: handleList,
  },
  {
    name: "bot_send",
    risk: "medium",
    description: "Send a task or follow-up message to one of this team's bots. Tasks notify you on completion by default.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
        message: { type: "string", minLength: 1, maxLength: 32000, description: "Task or message content." },
        kind: { type: "string", enum: ["task", "message"], description: "task (default) or plain message." },
        notifyOnCompletion: { type: "boolean", description: "Whether you are notified when this dispatch finishes. Defaults to true for tasks and false for messages." },
        delivery: { type: "string", enum: ["queue", "immediate"], description: "queue (default) or immediate delivery." },
        idempotencyKey: { type: "string", maxLength: 200, description: "Optional deduplication key for retries." },
      },
      required: ["bot", "message"],
    },
    execute: handleSend,
  },
  {
    name: "bot_status",
    risk: "low",
    description:
      "Read the live status of one of this team's bots: whether it is idle, running a turn, waiting for permission, and what it is doing.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
      },
      required: ["bot"],
    },
    execute: handleStatus,
  },
  {
    name: "bot_result",
    risk: "low",
    description: "Read the result of a dispatched message or turn from one of this team's bots.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
        messageId: { type: "string", minLength: 1, description: "Optional message id returned by bot_create or bot_send." },
        turnId: { type: "string", minLength: 1, description: "Optional turn id." },
      },
      required: ["bot"],
    },
    execute: handleResult,
  },
  {
    name: "bot_cancel",
    risk: "medium",
    description: "Ask one of this team's bots to cancel its running task or a specific message. The bot session is kept.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
        messageId: { type: "string", minLength: 1, description: "Optional message id to cancel instead of the running task." },
      },
      required: ["bot"],
    },
    execute: handleCancel,
  },
  {
    name: "bot_update",
    risk: "medium",
    description:
      "Update a bot's name, role, or persona in this team. Metadata only: it does not message the bot and does not change its session, model, or permissions. The bot sees the change from its next context window (after compaction); bot_send the change if it must act on it now. Renames the bot session title unless syncSessionTitle is false.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
        name: { type: "string", minLength: 1, maxLength: 48, description: "New short unique name within this team." },
        role: { type: "string", minLength: 1, maxLength: 80, description: "New one-line role." },
        persona: { type: "string", maxLength: 4000, description: "New working style and standing instructions; an empty string clears the persona." },
        syncSessionTitle: { type: "boolean", description: "Rename the bot session title to the new name and role. Defaults to true." },
      },
      required: ["bot"],
    },
    execute: handleUpdate,
  },
  {
    name: "bot_remove",
    risk: "high",
    description:
      "Remove a bot from this team. A bot that is still running, queued, or waiting for approval is refused (call bot_cancel first). By default the bot's session is kept as a normal session; its persona and team link are not recoverable. With deleteSession: true the session is permanently deleted after the user's confirmation dialog.",
    schema: {
      type: "object",
      properties: {
        bot: { type: "string", minLength: 1, description: "Bot name (case-insensitive) or bot id." },
        deleteSession: { type: "boolean", description: "Also permanently delete the bot's session (asks the user to confirm). Defaults to false." },
      },
      required: ["bot"],
    },
    execute: handleRemove,
  },
];

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

async function onLoad() {
  await ensureLoaded();
  for (const spec of TOOL_SPECS) {
    await pi.agent.registerTool({
      name: spec.name,
      description: spec.description,
      schema: spec.schema,
      risk: spec.risk,
      execute: spec.execute,
    });
  }
  const strings = await cleanupStrings();
  await pi.commands.register({
    id: CLEANUP_COMMAND_ID,
    title: strings.title,
    keywords: ["pi-bot", "bot", "team", "cleanup", "orphan"],
    run: runCleanupCommand,
  });
  // Hosts without session context keep working; bots then rely on their
  // bootstrap message alone, as in v0.3.0.
  if (typeof pi.agent.setSessionContext === "function") {
    try {
      await pi.agent.setSessionContext(SESSION_CONTEXT_KEY);
    } catch (error) {
      console.error("[pi-bot] Session context is unavailable; bot personas will not survive compaction", describeError(error));
    }
  }
}

async function cleanupStrings() {
  try {
    const locale = await pi.app.getLocale();
    return typeof locale === "string" && locale.toLowerCase().startsWith("zh") ? CLEANUP_STRINGS.zh : CLEANUP_STRINGS.en;
  } catch {
    return CLEANUP_STRINGS.en;
  }
}

function fillTemplate(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

/** `"gone"` only on a host-confirmed NOT_FOUND; anything else keeps the team. */
async function leadState(ownerSessionId) {
  try {
    await callCollaboration("status", { sessionId: ownerSessionId });
    return "present";
  } catch (error) {
    return isHostNotFound(error) ? "gone" : "unknown";
  }
}

/**
 * Remove the records of teams whose lead session the host confirms is gone.
 * Nothing can reach such a team again (tools and the panel are keyed by the
 * lead session), so this is explicit, user-run maintenance: bot sessions are
 * kept, unknown or busy teams are skipped, and one failed save restores all.
 */
async function cleanupOrphanedTeams() {
  await ensureLoaded();
  if (storeMode !== "ready") return { ok: false, code: storeError().code, removedTeams: 0, removedBots: 0, skippedTeams: 0 };
  const owners = [...new Set(state.bots.map((bot) => bot.ownerSessionId))];
  const states = [];
  for (let index = 0; index < owners.length; index += CLEANUP_BATCH) {
    const batch = owners.slice(index, index + CLEANUP_BATCH);
    states.push(...(await Promise.all(batch.map(leadState))));
  }
  let skippedTeams = states.filter((value) => value === "unknown").length;
  const orphanOwners = owners.filter((_owner, index) => states[index] === "gone");
  const locked = [];
  const removable = [];
  for (const owner of orphanOwners) {
    const team = ownedBots(owner);
    if (pendingCreates.has(owner) || team.some((bot) => mutatingBots.has(bot.id))) {
      skippedTeams += 1;
      continue;
    }
    for (const bot of team) {
      mutatingBots.add(bot.id);
      locked.push(bot.id);
    }
    removable.push(...team);
  }
  try {
    if (removable.length === 0) {
      return { ok: true, removedTeams: 0, removedBots: 0, skippedTeams };
    }
    const removing = new Set(removable);
    state.bots = state.bots.filter((bot) => !removing.has(bot));
    try {
      await persist();
    } catch (error) {
      // The removed records are locked, so nothing else touched them; put
      // them back. Store order carries no meaning (readers sort by createdAt).
      state.bots = state.bots.concat(removable);
      return { ok: false, code: "BOT_PERSIST_FAILED", message: describeError(error), removedTeams: 0, removedBots: 0, skippedTeams };
    }
    const removedTeams = new Set(removable.map((bot) => bot.ownerSessionId)).size;
    return { ok: true, removedTeams, removedBots: removable.length, skippedTeams };
  } finally {
    for (const id of locked) mutatingBots.delete(id);
  }
}

async function runCleanupCommand() {
  const strings = await cleanupStrings();
  let result;
  try {
    result = await cleanupOrphanedTeams();
  } catch (error) {
    result = { ok: false, message: describeError(error), removedTeams: 0, removedBots: 0, skippedTeams: 0 };
  }
  let message;
  let level = "info";
  if (!result.ok && (result.code === "BOT_STORE_UNSUPPORTED_VERSION" || result.code === "BOT_STORE_UNREADABLE")) {
    message = strings.unavailable;
    level = "warn";
  } else if (!result.ok) {
    message = fillTemplate(strings.failed, { message: result.message || result.code || "" });
    level = "error";
  } else if (result.removedBots === 0) {
    message = strings.none;
  } else {
    message = fillTemplate(strings.done, { bots: result.removedBots, teams: result.removedTeams });
  }
  if (result.skippedTeams > 0) message += fillTemplate(strings.skipped, { n: result.skippedTeams });
  await pi.ui.showToast(message, level);
}

/**
 * `agent.sessionContext` hook: the host asks once per context window
 * (`reason: "initial" | "after_compaction"`) and replays the answer, so a bot
 * keeps its identity after compaction and restore. Only bot sessions get text.
 */
async function onSessionContext(input, context) {
  await ensureLoaded();
  if (storeMode !== "ready" || context?.signal?.aborted) return undefined;
  const sessionId = typeof input?.sessionId === "string" ? input.sessionId : "";
  const bot = sessionId ? state.bots.find((candidate) => candidate.sessionId === sessionId) : undefined;
  if (!bot) return undefined;
  return { text: buildPersonaReminder(bot) };
}

async function onUnload() {
  try {
    await pi.commands.unregister(CLEANUP_COMMAND_ID);
  } catch (error) {
    console.error("[pi-bot] Failed to unregister the cleanup command", describeError(error));
  }
  for (const name of TOOL_NAMES) {
    try {
      await pi.agent.unregisterTool(name);
    } catch (error) {
      console.error(`[pi-bot] Failed to unregister tool ${name}`, describeError(error));
    }
  }
  try {
    await writeChain;
  } catch {
    // Persist failures are logged where they happen.
  }
  state = { version: STORE_VERSION, bots: [] };
  dataFile = null;
  loadPromise = null;
  storeMode = "ready";
  storeIssue = null;
  creatingNames.clear();
  mutatingBots.clear();
  pendingCreates.clear();
  modeCache = null;
}

// ---------------------------------------------------------------------------
// Panel channels
// ---------------------------------------------------------------------------

function panelFail(code, message) {
  return { ok: false, code, message };
}

async function readActiveSessionId() {
  try {
    const active = await pi.session.getActive();
    return { active: isPlainObject(active) && typeof active.sessionId === "string" ? active.sessionId : null };
  } catch (error) {
    console.error("[pi-bot] Failed to read the active session", describeError(error));
    return { active: null };
  }
}

/**
 * Stored permission modes by session id, from one `session/list` read shared
 * across roster polls for MODE_CACHE_MS. A bot created after the cached read
 * forces a new read; `forceRefresh` (the panel's Refresh button) always does.
 * A failed read returns null and clears the cache, so labels are omitted
 * rather than guessed and the next poll reads again.
 */
async function readPermissionModes(bots, forceRefresh) {
  const now = Date.now();
  const cached = modeCache;
  const usable =
    !forceRefresh &&
    cached &&
    now - cached.fetchedAt < MODE_CACHE_MS &&
    bots.every((bot) => cached.modes.has(bot.sessionId) || Date.parse(bot.createdAt) < cached.fetchedAt);
  if (usable) return cached.modes;
  try {
    const listed = await pi.desktop.invoke({ operation: "session/list", args: [] });
    const modes = new Map();
    for (const session of Array.isArray(listed?.sessions) ? listed.sessions : []) {
      if (isPlainObject(session) && typeof session.id === "string" && typeof session.permissionMode === "string") {
        modes.set(session.id, session.permissionMode);
      }
    }
    modeCache = { fetchedAt: now, modes };
    return modes;
  } catch (error) {
    // Drop the previous read too, so the next poll retries instead of
    // showing labels older than the failure.
    modeCache = null;
    console.error("[pi-bot] Failed to read session permission modes", describeError(error));
    return null;
  }
}

async function handleRoster(payload) {
  const ownerSessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  if (!ownerSessionId) return panelFail("INVALID_ARGUMENT", "sessionId is required");
  await ensureLoaded();
  const { active } = await readActiveSessionId();
  if (active !== ownerSessionId) {
    return panelFail("BOT_STALE_SESSION", "This team panel belongs to a session that is no longer active.");
  }
  if (storeMode !== "ready") {
    const issue = storeError();
    return panelFail(issue.code, issue.message);
  }
  const bots = ownedBots(ownerSessionId)
    .slice()
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(0, MAX_ROSTER_ENTRIES);
  const [modes, entries] = await Promise.all([
    readPermissionModes(bots, payload?.refresh === true),
    Promise.all(
      bots.map(async (bot) => {
        try {
          const status = await callCollaboration("status", { sessionId: bot.sessionId });
          return { bot: publicBot(bot), status };
        } catch (error) {
          return {
            bot: publicBot(bot),
            status: null,
            error: { code: errorCode(error) || "BOT_STATUS_FAILED", message: describeError(error) },
          };
        }
      }),
    ),
  ]);
  for (const entry of entries) {
    entry.permissionMode = (modes && modes.get(entry.bot.sessionId)) || null;
  }
  return { ok: true, sessionId: ownerSessionId, total: ownedBots(ownerSessionId).length, bots: entries };
}

function handleOpenSession(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  const ownerSessionId = typeof payload?.ownerSessionId === "string" ? payload.ownerSessionId.trim() : "";
  if (!sessionId || !ownerSessionId) {
    return Promise.resolve(panelFail("INVALID_ARGUMENT", "sessionId and ownerSessionId are required"));
  }
  if (storeMode !== "ready") {
    const issue = storeError();
    return Promise.resolve(panelFail(issue.code, issue.message));
  }
  const bot = state.bots.find(
    (candidate) => candidate.sessionId === sessionId && candidate.ownerSessionId === ownerSessionId,
  );
  if (!bot) return Promise.resolve(panelFail("BOT_NOT_FOUND", "This bot is not part of the given team."));
  // Synchronous return on an unawaited path keeps the click's user gesture alive
  // for the host's session/open gesture check.
  return pi.desktop.invoke({ operation: "session/open", args: [bot.sessionId] });
}

async function handleStop(payload) {
  const ownerSessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  if (!ownerSessionId) return panelFail("INVALID_ARGUMENT", "sessionId is required");
  await ensureLoaded();
  const { active } = await readActiveSessionId();
  if (!active) return panelFail("BOT_STALE_SESSION", "No active session to stop a bot for.");
  if (storeMode !== "ready") {
    const issue = storeError();
    return panelFail(issue.code, issue.message);
  }
  const bot = state.bots.find(
    (candidate) => candidate.sessionId === ownerSessionId && candidate.ownerSessionId === active,
  );
  if (!bot) return panelFail("BOT_NOT_FOUND", "This bot is not part of the active session's team.");
  try {
    const cancel = await callCollaboration("cancel", { sessionId: bot.sessionId });
    return { ok: true, cancel };
  } catch (error) {
    return {
      ok: false,
      code: errorCode(error) || "BOT_CANCEL_FAILED",
      message: describeError(error),
    };
  }
}

async function handlePanelRemove(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  const ownerSessionId = typeof payload?.ownerSessionId === "string" ? payload.ownerSessionId.trim() : "";
  if (!sessionId || !ownerSessionId) {
    return panelFail("INVALID_ARGUMENT", "sessionId and ownerSessionId are required");
  }
  await ensureLoaded();
  const { active } = await readActiveSessionId();
  if (active !== ownerSessionId) {
    return panelFail("BOT_STALE_SESSION", "This team panel belongs to a session that is no longer active.");
  }
  if (storeMode !== "ready") {
    const issue = storeError();
    return panelFail(issue.code, issue.message);
  }
  const bot = state.bots.find(
    (candidate) => candidate.sessionId === sessionId && candidate.ownerSessionId === ownerSessionId,
  );
  if (!bot) return panelFail("BOT_NOT_FOUND", "This bot is not part of the given team.");
  lockBot(bot.id);
  try {
    await assertBotNotWorking(bot);
    const removed = publicBot(bot);
    try {
      await removeRecord(bot);
    } catch (error) {
      fail("BOT_PERSIST_FAILED", `Could not remove bot "${removed.name}" from the team (${describeError(error)}).`);
    }
    return { ok: true, removed, sessionOutcome: "kept" };
  } finally {
    mutatingBots.delete(bot.id);
  }
}

async function onPanelInvoke(channel, payload) {
  try {
    switch (channel) {
      case "pi-bot.roster":
        return await handleRoster(payload);
      case "pi-bot.open-session":
        return await handleOpenSession(payload);
      case "pi-bot.stop":
        return await handleStop(payload);
      case "pi-bot.remove":
        return await handlePanelRemove(payload);
      default:
        return panelFail("NOT_FOUND", `Unknown panel channel: ${String(channel)}`);
    }
  } catch (error) {
    return { ok: false, code: errorCode(error) || "BOT_FAILED", message: describeError(error) };
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  onSessionContext,
};
