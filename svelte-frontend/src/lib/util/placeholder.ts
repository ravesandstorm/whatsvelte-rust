// Stand-ins for messages this device can't show: "undecryptable" (the library
// may still recover it) and "view_once". The real message, if it comes, has the
// same id and takes the stand-in's place; never the other way round.

import type { UiMessage } from "../stores/messages.svelte";

export function isPlaceholder(m: { kind: string }): boolean {
  return m.kind === "undecryptable" || m.kind === "view_once";
}

/** How much a copy knows: a recovery can also turn out to be view-once. */
const rank = (m: UiMessage) => (m.kind === "undecryptable" ? 0 : m.kind === "view_once" ? 1 : 2);

/** Whether `next` should take the place of `old`, a copy of the same message.
 * A deleted one stays deleted. */
export function supersedes(next: UiMessage, old: UiMessage): boolean {
  return !old.deleted && rank(next) > rank(old);
}

/** `next` where `old` was, keeping what happened to the stand-in meanwhile. */
export function replaced(old: UiMessage, next: UiMessage): UiMessage {
  const out: UiMessage = { ...next, timestamp: old.timestamp };
  if (old.reactions) out.reactions = old.reactions;
  if (old.status) out.status = old.status;
  if (old.editedAt) Object.assign(out, { text: old.text, editedAt: old.editedAt });
  return out;
}
