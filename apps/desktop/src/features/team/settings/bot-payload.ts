import type { BotDraft } from "./BotEditorSheet";

/**
 * The save payload for create and update. Every editable field is sent
 * explicitly: host-core's patch contract is "a missing field stays
 * unchanged; an empty string clears an optional one" (03 §2), so omitting
 * an empty field would silently keep the old value — selecting "App
 * default" or "no working folder", or clearing the instructions, would
 * look like a save that never took effect.
 */
export function botSavePayload(draft: BotDraft): Record<string, unknown> {
  return {
    name: draft.name,
    role: draft.role,
    color: draft.color.trim(),
    instructions: draft.instructions,
    model: draft.model,
    folder: draft.folder,
    permissionMode: draft.preset,
    isMain: draft.isMain,
  };
}
