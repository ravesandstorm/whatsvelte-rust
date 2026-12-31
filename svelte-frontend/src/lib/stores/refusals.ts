// Edits, reactions and deletes-for-everyone the server may still refuse. Each
// remembers what it replaced, so it can be undone field by field: after a
// failed call, or a refusal that arrives once the call has succeeded.
//
// messages.svelte.ts and this module import each other; neither may call the
// other while loading.

import type { SendResultDto } from "../types";
import { currentChatKey } from "./chats.svelte";
import { messagesFor, revoked, takeEarlyRefusal, updateMessage, type UiMessage } from "./messages.svelte";
import { showToast } from "./toast.svelte";

export type Change =
  | { kind: "edit"; text: string; editedAt: number }
  | { kind: "reaction"; reactor: string; emoji: string }
  | { kind: "revoke" };

/** What the message held before a change. */
interface Before {
  text: string | null;
  editedAt?: number;
  thumbnail: string | null;
  deleted?: boolean;
  reactions: Record<string, string>;
}

interface Action {
  jid: string;
  targetId: string;
  change: Change;
  before: Before;
  /** The action's own send id, once the call has returned. */
  sendId?: string;
  /** A newer change from elsewhere owns the field: nothing left to undo. */
  superseded?: boolean;
}

const REFUSED: Record<Change["kind"], string> = {
  edit: "WhatsApp refused your edit",
  reaction: "WhatsApp refused your reaction",
  revoke: "WhatsApp refused to delete the message for everyone",
};

export const ACTIONS_MAX = 500;
/** Oldest first: the order is what tells which of two changes is newer. */
const actions: Action[] = [];
/** Bumped on logout, so a call still in flight leaves no trace. */
let generation = 0;

function setReaction(reactions: Record<string, string>, reactor: string, emoji: string | undefined) {
  if (emoji) reactions[reactor] = emoji;
  else delete reactions[reactor];
  return reactions;
}

function apply(m: UiMessage, change: Change): UiMessage {
  if (change.kind === "edit") return { ...m, text: change.text, editedAt: change.editedAt };
  if (change.kind === "revoke") return revoked(m);
  return { ...m, reactions: setReaction({ ...m.reactions }, change.reactor, change.emoji) };
}

function contentOf(m: UiMessage): Before {
  const { text, editedAt, thumbnail, deleted } = m;
  return { text, editedAt, thumbnail, deleted, reactions: { ...m.reactions } };
}

/** Show `change` at once, send it, and undo it if the call fails or the server
 * refuses it later. `failed` is the toast for a failed call. */
export async function sendAction(
  message: UiMessage,
  change: Change,
  send: () => Promise<SendResultDto>,
  failed: string,
): Promise<void> {
  const jid = currentChatKey(message.chatJid);
  // The caller's copy can be stale (an edit target is held while typing).
  const m = messagesFor(jid).find((x) => x.id === message.id) ?? message;
  const action: Action = { jid, targetId: m.id, change, before: contentOf(m) };
  let applied = false;
  actions.push(action);
  if (actions.length > ACTIONS_MAX) actions.shift();
  updateMessage(jid, m.id, (cur) => {
    // Only the saved copy is current when the message isn't in memory. (Not
    // again if this is re-run, on a message that already has the change.)
    if (!applied) action.before = contentOf(cur);
    applied = true;
    return apply(cur, change);
  });

  const started = generation;
  try {
    const { messageId } = await send();
    if (started !== generation) return;
    action.sendId = messageId;
    // The refusal may have beaten the call.
    if (takeEarlyRefusal(messageId)) refuse(action);
  } catch (e) {
    console.error(`${change.kind} failed`, e);
    if (started === generation) undo(action);
    showToast(failed);
  }
}

/** Ids are chosen by the sender, so two chats can hold the same one. */
const sameTarget = (a: Action, b: { jid: string; targetId: string }) =>
  a.targetId === b.targetId && currentChatKey(a.jid) === currentChatKey(b.jid);

/** Undo what `action` changed, unless something newer has changed it since. */
function undo(action: Action) {
  const { targetId, change } = action;
  const i = actions.indexOf(action);
  // (-1: dropped as the oldest, so everything still listed is newer.)
  const newer = actions.slice(i + 1).filter((a) => sameTarget(a, action) && !a.superseded);
  const drop = () => {
    const at = actions.indexOf(action);
    if (at >= 0) actions.splice(at, 1);
  };
  if (action.superseded) return drop();
  // Stays listed until the message is patched, so a change from elsewhere that
  // is still being written to the saved copy can supersede it.
  const patch = (fn: (m: UiMessage) => UiMessage) =>
    updateMessage(currentChatKey(action.jid), targetId, (m) => {
      drop();
      return action.superseded ? null : fn(m);
    });

  // Where a newer action holds our value as its "before", hand ours down to it
  // instead of touching the message, so refusing that one too goes all the way.
  if (change.kind === "reaction") {
    const { reactor } = change;
    const holder = newer.find(
      (a) =>
        a.change.kind === "revoke" ||
        (a.change.kind === "reaction" && a.change.reactor === reactor),
    );
    if (holder) {
      setReaction(holder.before.reactions, reactor, action.before.reactions[reactor]);
      drop();
    } else {
      patch((m) => ({
        ...m,
        reactions: setReaction({ ...m.reactions }, reactor, action.before.reactions[reactor]),
      }));
    }
    return;
  }

  const holder = newer.find((a) => a.change.kind !== "reaction");
  const content = () => ({ text: action.before.text, editedAt: action.before.editedAt });
  if (holder) Object.assign(holder.before, content());
  if (change.kind === "edit") {
    if (holder) drop();
    else patch((m) => ({ ...m, ...content() }));
    return;
  }
  patch((m) => ({
    ...m,
    ...(holder ? {} : content()),
    thumbnail: action.before.thumbnail,
    deleted: action.before.deleted,
    // Keep what arrived on the tombstone too.
    reactions: { ...action.before.reactions, ...m.reactions },
  }));
}

function refuse(action: Action) {
  undo(action);
  showToast(REFUSED[action.change.kind]);
}

/** The server refused send id `id`. False if it isn't a known action's. */
export function refuseAction(id: string): boolean {
  const action = actions.find((a) => a.sendId === id);
  if (action) refuse(action);
  return !!action;
}

// Changes from elsewhere (other people, our other devices). They're newer than
// anything still awaiting a refusal, which must not overwrite them.

const on = (jid: string, targetId: string) => actions.filter((a) => sameTarget(a, { jid, targetId }));

export function editedElsewhere(jid: string, targetId: string, text: string | null, editedAt: number) {
  for (const a of on(jid, targetId)) {
    if (a.change.kind === "edit") a.superseded = true;
    // A refused delete of ours would bring back the newer text.
    else if (a.change.kind === "revoke") Object.assign(a.before, { text, editedAt });
  }
}

export function reactedElsewhere(jid: string, targetId: string, reactor: string, emoji: string) {
  for (const a of on(jid, targetId)) {
    if (a.change.kind === "reaction" && a.change.reactor === reactor) a.superseded = true;
    else if (a.change.kind === "revoke") setReaction(a.before.reactions, reactor, emoji);
  }
}

export function revokedElsewhere(jid: string, targetId: string) {
  for (const a of on(jid, targetId)) a.superseded = true;
}

export function clearActions() {
  generation++;
  actions.length = 0;
}
