import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { botSavePayload } = await import("../src/features/team/settings/bot-payload.ts");

/** The editor's empty draft (BotEditorSheet's emptyBotDraft, inlined: the
 * sheet is TSX and node only strips types, not JSX). */
const emptyBotDraft = () => ({
  name: "",
  role: "",
  color: "",
  instructions: "",
  model: "",
  folder: "",
  preset: "ask",
  isMain: false,
});

test("an empty choice is sent, so a save can clear what the editor shows", () => {
  const payload = botSavePayload({ ...emptyBotDraft(), name: "Coder", role: "Writes code" });
  // host-core keeps a missing field unchanged; only an explicit empty string
  // clears. Every field must be present or "App default" / "no working folder"
  // / cleared instructions would silently keep the old value.
  assert.equal(payload.model, "");
  assert.equal(payload.folder, "");
  assert.equal(payload.instructions, "");
  assert.equal(payload.color, "");
  assert.equal(payload.permissionMode, "ask");
  assert.equal(payload.isMain, false);
});

test("a normal draft passes through with the color trimmed", () => {
  const payload = botSavePayload({
    ...emptyBotDraft(),
    name: "RBot",
    role: "Always starts responses with 【R】",
    color: " #aabbcc ",
    instructions: "Start every reply with 【R】.",
    model: "0db20ea3-9bf7-4851-8dda-623950441751/Agents-A1",
    folder: "/Volumes/sd/work/github/pi-desktop-bot",
    preset: "accept-edits",
    isMain: true,
  });
  assert.deepEqual(payload, {
    name: "RBot",
    role: "Always starts responses with 【R】",
    color: "#aabbcc",
    instructions: "Start every reply with 【R】.",
    model: "0db20ea3-9bf7-4851-8dda-623950441751/Agents-A1",
    folder: "/Volumes/sd/work/github/pi-desktop-bot",
    permissionMode: "accept-edits",
    isMain: true,
  });
});
