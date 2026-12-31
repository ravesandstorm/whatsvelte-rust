// Per-chat message lists — a bounded, in-memory window over IndexedDB.
//
// IndexedDB (lib/persist.ts) holds the full history. Memory holds only:
//   - the open chat: whatever the user has paged in (reset when they leave), and
//   - every other chat: its newest RESIDENT_TAIL messages (list preview, ticks).
// Older messages are paged back in on scroll via `loadOlder`. Mutations to a
// message that is no longer resident are applied straight to IndexedDB.

import { SvelteMap, SvelteSet } from "svelte/reactivity";
import type { MediaDto, MessageDto, QuotedDto } from "../types";
import { isGroup, isStatus, normalizeJid } from "../util/jid";
import { isPlaceholder, replaced, supersedes } from "../util/placeholder";
import {
  getPersistedMessage,
  isBlankMessage,
  loadLatestMessages,
  patchPersistedMessage,
  persistMessage,
  persistMessageDelete,
  persistMessageInsert,
} from "../persist";

export type MessageStatus = "sending" | "failed" | "sent" | "delivered" | "read" | "played";

export interface UiMessage extends MessageDto {
  status?: MessageStatus;
  /** Set when the message was edited (epoch secs of the edit). */
  editedAt?: number;
  /** True when the message was deleted/revoked for everyone. */
  deleted?: boolean;
  /** Emoji reactions keyed by reactor JID ("" = none). */
  reactions?: Record<string, string>;
  /** The chat/sender JIDs exactly as the server addressed this message, when
   * they differ from the canonical (LID→PN) keys above. Protocol actions on the
   * message (receipts, reactions, deletes, quotes) must use these. */
  wireChatJid?: string;
  wireSenderJid?: string;
}

/** An outgoing message that the server hasn't accepted (yet). It has no real
 * id, so it can't be reacted to, replied to, edited or deleted remotely. */
export function isPending(m: UiMessage): boolean {
  return m.id.startsWith("tmp-") || m.status === "sending" || m.status === "failed";
}

/** Whether `m` is an accepted, live message that can be acted on. */
export function canReact(m: UiMessage): boolean {
  return !isPending(m) && !m.deleted && !isPlaceholder(m);
}

/** Replies are written in the composer, which the status feed doesn't have. */
export function canReply(m: UiMessage): boolean {
  return canReact(m) && !isStatus(m.chatJid);
}

/** Only our own text can be edited (in the composer too). */
export function canEdit(m: UiMessage): boolean {
  return canReply(m) && m.fromMe && !!m.text && !m.media;
}

/** The chat JID to address protocol actions on `m` to. */
export function protoChatJid(m: UiMessage): string {
  return m.wireChatJid ?? m.chatJid;
}

/** The sender JID as the server knows it (for message-key participants). */
export function protoSenderJid(m: UiMessage): string {
  return m.wireSenderJid ?? m.senderJid;
}

/** The author to name when acting on `m`: needed for someone else's group
 * message or status, null otherwise. */
export function protoParticipant(m: UiMessage): string | null {
  const shared = isGroup(m.chatJid) || isStatus(m.chatJid);
  return shared && !m.fromMe ? protoSenderJid(m) : null;
}

import { chats, chatUi } from "./chats.svelte";
import { forgetUnread } from "./read.svelte";
import { showToast } from "./toast.svelte";
import {
  clearActions,
  editedElsewhere,
  reactedElsewhere,
  refuseAction,
  revokedElsewhere,
} from "./refusals";

/** Messages kept in memory for chats that aren't open. */
export const RESIDENT_TAIL = 20;
/** Messages paged in per scroll-up / on open. */
export const PAGE = 50;
/** Upper bound on the initial load when a chat has many unread messages. */
const MAX_INITIAL = 500;

// Monotonic ordering so a later out-of-order receipt can't downgrade status.
const STATUS_RANK: Record<MessageStatus, number> = {
  failed: 0,
  sending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  played: 4,
};

export const messagesByChat = new SvelteMap<string, UiMessage[]>();
/** Chats whose full persisted history is already in memory (nothing older to
 * page in). Reactive so the list's "load older" affordance updates. */
const exhausted = new SvelteSet<string>();
/** In-flight `loadOlder` per chat, so concurrent scroll events share one read. */
const loadingOlder = new Map<string, Promise<number>>();
/** Receipts for ids we don't know yet — typically our own send, acked by the
 * server before `send_*` returned and `confirmOptimistic` swapped in the real
 * id. Applied on confirm. Bounded; entries are tiny. */
const earlyReceipts = new Map<string, MessageStatus>();
const EARLY_RECEIPTS_MAX = 500;

function rememberEarlyReceipt(id: string, status: MessageStatus) {
  const prev = earlyReceipts.get(id);
  if (prev && STATUS_RANK[prev] >= STATUS_RANK[status]) return;
  earlyReceipts.delete(id);
  earlyReceipts.set(id, status);
  if (earlyReceipts.size > EARLY_RECEIPTS_MAX) {
    earlyReceipts.delete(earlyReceipts.keys().next().value!);
  }
}

function ensure(jid: string): UiMessage[] {
  let arr = messagesByChat.get(jid);
  if (!arr) {
    arr = [];
    messagesByChat.set(jid, arr);
  }
  return arr;
}

/** Sort, trim to the resident tail when the chat isn't open, and publish a new
 * array reference so SvelteMap consumers re-render. Persistence is explicit
 * (callers `persistMessage` exactly what they changed). */
function commit(jid: string, arr: UiMessage[]) {
  arr.sort((a, b) => a.timestamp - b.timestamp);
  if (chatUi.activeJid !== jid && arr.length > RESIDENT_TAIL) {
    messagesByChat.set(jid, arr.slice(arr.length - RESIDENT_TAIL));
    exhausted.delete(jid);
  } else {
    messagesByChat.set(jid, [...arr]);
  }
}

/** Add a live message. Returns false when it isn't new to memory: a repeat of
 * a resident one, or the server echo of a bubble we're already showing. */
export function addMessage(msgToAdd: UiMessage): boolean {
  if (isBlankMessage(msgToAdd)) return false;
  const arr = ensure(msgToAdd.chatJid);

  if (msgToAdd.id) {
    const dupIdx = arr.findIndex((x) => x.id === msgToAdd.id);
    if (dupIdx >= 0) {
      const existing = arr[dupIdx];
      if (supersedes(msgToAdd, existing)) {
        arr[dupIdx] = replaced(existing, msgToAdd);
        persistMessage(arr[dupIdx]);
        commit(msgToAdd.chatJid, arr);
      } else if (msgToAdd.media && !existing.media) {
        arr[dupIdx] = { ...existing, media: msgToAdd.media, thumbnail: msgToAdd.thumbnail ?? existing.thumbnail };
        persistMessage(arr[dupIdx]);
        commit(msgToAdd.chatJid, arr);
      }
      return false;
    }
  }

  // Reconcile the server echo of our own send with the optimistic bubble. Match
  // on kind, text and quoted target — text alone pairs any two media sends
  // (both null) or the wrong one of two identical texts' replies.
  if (msgToAdd.fromMe) {
    const tmp = arr.findIndex(
      (x) =>
        x.status === "sending" &&
        x.id.startsWith("tmp-") &&
        x.kind === msgToAdd.kind &&
        (x.text ?? null) === (msgToAdd.text ?? null) &&
        (x.quoted?.id ?? null) === (msgToAdd.quoted?.id ?? null),
    );
    if (tmp >= 0) {
      arr[tmp] = { ...msgToAdd, status: "sent" };
      persistMessage(arr[tmp]);
      commit(msgToAdd.chatJid, arr);
      return false;
    }
  }

  arr.push(msgToAdd);
  persistMessageInsert(msgToAdd);
  commit(msgToAdd.chatJid, arr);
  if (msgToAdd.id && !exhausted.has(msgToAdd.chatJid)) void adoptStored(msgToAdd);
  return true;
}

/**
 * Only the resident tail is checked for duplicates, so a server redelivery of
 * an older message looks new. Its write is insert-only (the stored copy wins);
 * here the in-memory bubble also adopts the stored copy, so status, reactions
 * and edits aren't reset on screen. A stored placeholder loses to the real one.
 */
async function adoptStored(fresh: UiMessage) {
  const stored = await getPersistedMessage(fresh.chatJid, fresh.id);
  if (!stored) return;
  const arr = messagesByChat.get(fresh.chatJid);
  const idx = arr ? arr.findIndex((m) => m.id === fresh.id) : -1;
  if (!arr || idx < 0 || arr[idx] !== fresh) return; // changed meanwhile
  const recovered = supersedes(fresh, stored);
  arr[idx] = recovered
    ? replaced(stored, fresh)
    : {
        ...stored,
        media: stored.media ?? fresh.media,
        thumbnail: stored.thumbnail ?? fresh.thumbnail,
      };
  if (recovered || arr[idx].media !== stored.media) persistMessage(arr[idx]);
  commit(fresh.chatJid, arr);
}

/**
 * Bulk insert (history sync, or rows read back from IndexedDB). Dedupes by id.
 * `persist: false` is for rows that came *from* IndexedDB, so they aren't
 * written straight back.
 */
export function addHistoryMessages(list: MessageDto[], opts: { persist?: boolean } = {}) {
  const persist = opts.persist ?? true;
  const touched = new Map<string, Set<string>>();
  for (const m of list) {
    if (isBlankMessage(m)) continue;
    const arr = ensure(m.chatJid);
    let seen = touched.get(m.chatJid);
    if (!seen) {
      seen = new Set(arr.map((x) => x.id));
      touched.set(m.chatJid, seen);
    }
    if (m.id && seen.has(m.id)) {
      const i = arr.findIndex((x) => x.id === m.id);
      if (supersedes(m, arr[i])) {
        arr[i] = replaced(arr[i], m);
        if (persist) persistMessage(arr[i]);
      }
      continue;
    }
    arr.push(m);
    if (m.id) seen.add(m.id);
    if (!persist) continue;
    if (!isPlaceholder(m)) persistMessage(m);
    else {
      // The saved history may already hold the real message.
      persistMessageInsert(m);
      if (!exhausted.has(m.chatJid)) void adoptStored(m);
    }
  }
  for (const jid of touched.keys()) commit(jid, messagesByChat.get(jid)!);
}

export function addOptimistic(jid: string, text: string, quoted: QuotedDto | null = null): string {
  const tempId = "tmp-" + Math.random().toString(36).slice(2);
  addMessage({
    id: tempId,
    chatJid: jid,
    senderJid: "",
    fromMe: true,
    timestamp: Math.floor(Date.now() / 1000),
    pushName: null,
    text,
    kind: "text",
    thumbnail: null,
    media: null,
    quoted,
    status: "sending",
  });
  return tempId;
}

/** Optimistic bubble for an outgoing media send. `thumbnail` (base64 JPEG) gives
 * an instant preview for images/videos; `text` carries the caption or a label
 * (e.g. "📄 file.pdf") for non-thumbnail kinds. Confirmed via `confirmOptimistic`. */
export function addOptimisticMedia(
  jid: string,
  kind: string,
  text: string | null,
  thumbnail: string | null,
): string {
  const tempId = "tmp-" + Math.random().toString(36).slice(2);
  addMessage({
    id: tempId,
    chatJid: jid,
    senderJid: "",
    fromMe: true,
    timestamp: Math.floor(Date.now() / 1000),
    pushName: null,
    text,
    kind,
    thumbnail,
    media: null,
    quoted: null,
    status: "sending",
  });
  return tempId;
}

/** The send succeeded. `media` (what was uploaded) lets the attachment be
 * opened again; `caption` then replaces the optimistic text, which may be a
 * generated label that the media itself now shows. */
export function confirmOptimistic(
  jid: string,
  tempId: string,
  realId: string,
  media: MediaDto | null = null,
  caption: string | null = null,
) {
  const arr = messagesByChat.get(jid);
  if (!arr) return;
  const idx = arr.findIndex((x) => x.id === tempId);
  if (idx < 0) return;
  // The server echo may already be resident under the real id.
  if (arr.some((x) => x.id === realId)) {
    arr.splice(idx, 1);
    commit(jid, arr);
    return;
  }
  const early = earlyReceipts.get(realId);
  earlyReceipts.delete(realId);
  const refused = early === "failed";
  const status: MessageStatus =
    early && (refused || STATUS_RANK[early] > STATUS_RANK.sent) ? early : "sent";
  arr[idx] = { ...arr[idx], id: realId, status, ...(media ? { media, text: caption } : {}) };
  persistMessage(arr[idx]);
  commit(jid, arr);
  if (refused) showToast(REFUSED);
}

const REFUSED = "WhatsApp refused to deliver your message";

/** The server refused a message after the send call had already succeeded.
 * One that reached somebody (any receipt) stays as it is. */
export function refuseMessage(id: string) {
  for (const [jid, arr] of messagesByChat) {
    const idx = arr.findIndex((m) => m.id === id);
    if (idx < 0) continue;
    if (!arr[idx].fromMe || arr[idx].status !== "sent") return;
    arr[idx] = { ...arr[idx], status: "failed" };
    persistMessage(arr[idx]);
    messagesByChat.set(jid, [...arr]);
    showToast(REFUSED);
    return;
  }
  // An edit, reaction or delete has an id of its own.
  if (refuseAction(id)) return;
  // Refused before the send call returned.
  rememberEarlyReceipt(id, "failed");
}

/** Whether `id` was refused before we knew it was ours; forgets it. */
export function takeEarlyRefusal(id: string): boolean {
  return earlyReceipts.get(id) === "failed" && earlyReceipts.delete(id);
}

/** Mark an optimistic bubble as not sent (the send call failed). It stays in
 * memory only — failed bubbles aren't persisted. */
export function failOptimistic(jid: string, tempId: string) {
  const arr = messagesByChat.get(jid);
  const idx = arr ? arr.findIndex((x) => x.id === tempId) : -1;
  if (!arr || idx < 0) return;
  arr[idx] = { ...arr[idx], status: "failed" };
  messagesByChat.set(jid, [...arr]);
}

/** Put back a message as it was before an optimistic delete-for-me that
 * failed. (Edits, reactions and revokes are undone field by field, see
 * refusals.ts.) */
export function restoreMessage(original: UiMessage) {
  const arr = messagesByChat.get(original.chatJid);
  if (arr && arr.some((m) => m.id === original.id)) {
    updateMessage(original.chatJid, original.id, () => original);
    return;
  }
  // It was removed (delete-for-me): put it back.
  persistMessage(original);
  const cur = ensure(original.chatJid);
  cur.push(original);
  commit(original.chatJid, cur);
}

export function messagesFor(jid: string): UiMessage[] {
  return messagesByChat.get(jid) ?? [];
}

/** Whether older messages may exist in IndexedDB beyond what's in memory. */
export function hasOlder(jid: string): boolean {
  return !exhausted.has(jid);
}

/**
 * Page up to `count` older messages of `jid` in from IndexedDB, prepending them
 * to the in-memory list. Resolves to the number of messages added. The window
 * is not trimmed here — callers page into the open chat.
 */
export function loadOlder(jid: string, count = PAGE): Promise<number> {
  const inflight = loadingOlder.get(jid);
  if (inflight) return inflight;
  const p = (async () => {
    if (exhausted.has(jid)) return 0;
    const before = messagesByChat.get(jid) ?? [];
    // The read is inclusive of the oldest resident second, so over-fetch by the
    // number of resident messages sharing it; that guarantees progress even
    // when many messages share one timestamp.
    const oldestTs = before.length ? before[0].timestamp : undefined;
    const sameSecond =
      oldestTs === undefined ? 0 : before.filter((m) => m.timestamp === oldestTs).length;
    const limit = count + sameSecond;
    const rows = await loadLatestMessages(jid, limit, oldestTs);
    if (rows.length < limit) exhausted.add(jid);

    const cur = messagesByChat.get(jid) ?? [];
    const ids = new Set(cur.map((m) => m.id));
    const fresh = rows.filter((m) => !ids.has(m.id));
    if (fresh.length) {
      const next = [...fresh, ...cur].sort((a, b) => a.timestamp - b.timestamp);
      messagesByChat.set(jid, next);
    }
    return fresh.length;
  })().finally(() => loadingOlder.delete(jid));
  loadingOlder.set(jid, p);
  return p;
}

/** Page older history in until message `id` is resident (or history runs out /
 * `maxPages` is hit). Resolves to whether it was found. */
export async function loadUntil(jid: string, id: string, maxPages = 40): Promise<boolean> {
  for (let i = 0; i < maxPages; i++) {
    if (messagesFor(jid).some((m) => m.id === id)) return true;
    if (!hasOlder(jid)) return false;
    await loadOlder(jid, PAGE);
  }
  return messagesFor(jid).some((m) => m.id === id);
}

/** A chat was opened: page in enough history to show the unread messages (at
 * least one page). */
export async function openChat(jid: string): Promise<void> {
  const unread = chats.get(jid)?.unread ?? 0;
  const want = Math.min(MAX_INITIAL, Math.max(PAGE, unread + 10));
  const have = messagesFor(jid).length;
  if (have < want && hasOlder(jid)) await loadOlder(jid, want - have);
}

/** A chat was closed: drop its paged-in history back to the resident tail. */
export function closeChat(jid: string) {
  if (chatUi.activeJid === jid) return; // re-selected the same chat
  const arr = messagesByChat.get(jid);
  if (arr && arr.length > RESIDENT_TAIL) {
    messagesByChat.set(jid, arr.slice(arr.length - RESIDENT_TAIL));
    exhausted.delete(jid);
  }
}

/** Drop the open chat's paged-in history down to its newest `keep` messages
 * (used when the user scrolls back to the bottom). Older pages reload from
 * IndexedDB if they scroll up again. */
export function trimChat(jid: string, keep: number) {
  const arr = messagesByChat.get(jid);
  if (!arr || arr.length <= keep) return;
  messagesByChat.set(jid, arr.slice(arr.length - keep));
  exhausted.delete(jid);
}

/** Forget everything in memory (logout / reset). */
export function clearMessages() {
  earlyReceipts.clear();
  clearActions();
  messagesByChat.clear();
  exhausted.clear();
  loadingOlder.clear();
}

/** Move messages from one chat key into another (LID→PN unification), deduping
 * by id. Removes the source key from memory; the caller moves the persisted
 * rows (`movePersistedChat`). */
export function mergeMessages(fromJid: string, toJid: string) {
  const from = messagesByChat.get(fromJid);
  messagesByChat.delete(fromJid);
  exhausted.delete(fromJid);
  if (!from || from.length === 0) return;
  const to = messagesByChat.get(toJid) ?? [];
  const seen = new Set(to.map((m) => m.id));
  for (const m of from) {
    const moved = { ...m, chatJid: toJid, wireChatJid: m.wireChatJid ?? fromJid };
    if (m.id && seen.has(m.id)) {
      const i = to.findIndex((x) => x.id === m.id);
      if (supersedes(moved, to[i])) to[i] = replaced(to[i], moved);
      continue;
    }
    to.push(moved);
    if (m.id) seen.add(m.id);
  }
  // The merged-in rows may predate what's resident for `toJid`.
  exhausted.delete(toJid);
  commit(toJid, to);
}

/** Whether `m` was written by the person known by any of `addresses` (bare,
 * canonical JIDs). Outside groups and statuses the other side is one party, so
 * whose side it came from settles it. */
export function isAuthor(m: UiMessage, fromMe: boolean, addresses: string[]): boolean {
  if (m.fromMe || fromMe) return m.fromMe === fromMe;
  if (!isGroup(m.chatJid) && !isStatus(m.chatJid)) return true;
  return [m.senderJid, protoSenderJid(m)].some((j) => addresses.includes(normalizeJid(j)));
}

/** `m` as a delete-for-everyone leaves it. */
export function revoked(m: UiMessage): UiMessage {
  return { ...m, deleted: true, text: null, thumbnail: null, reactions: undefined };
}

/** Mark a message deleted-for-everyone, inserting a tombstone if unseen.
 * `allow` can refuse it once the target is known; pass it for anything that
 * didn't originate in this app. */
export function applyRevoke(
  jid: string,
  targetId: string,
  fallback?: { senderJid: string; fromMe: boolean; timestamp: number },
  allow: (m: UiMessage) => boolean = () => true,
) {
  const revoke = (m: UiMessage): UiMessage => {
    revokedElsewhere(jid, targetId);
    return revoked(m);
  };
  const arr = messagesByChat.get(jid);
  const idx = arr ? arr.findIndex((m) => m.id === targetId) : -1;
  if (arr && idx >= 0) {
    if (!allow(arr[idx])) return;
    arr[idx] = revoke(arr[idx]);
    persistMessage(arr[idx]);
    commit(jid, arr);
    return;
  }
  void (async () => {
    const patched = await patchPersistedMessage(jid, targetId, (m) =>
      allow(m) ? revoke(m) : null,
    );
    if (patched || !fallback) return;
    const tombstone: UiMessage = {
      id: targetId,
      chatJid: jid,
      senderJid: fallback.senderJid,
      fromMe: fallback.fromMe,
      timestamp: fallback.timestamp,
      pushName: null,
      text: null,
      kind: "other",
      thumbnail: null,
      media: null,
      quoted: null,
      deleted: true,
    };
    const cur = ensure(jid);
    if (cur.some((m) => m.id === targetId)) return; // arrived meanwhile
    cur.push(tombstone);
    persistMessage(tombstone);
    commit(jid, cur);
  })();
}

/** Remove a message entirely (delete-for-me — no tombstone, unlike revoke). */
export function removeMessage(jid: string, targetId: string) {
  forgetUnread(jid, targetId);
  persistMessageDelete(jid, targetId);
  const arr = messagesByChat.get(jid);
  if (!arr) return;
  const next = arr.filter((m) => m.id !== targetId);
  if (next.length === arr.length) return;
  messagesByChat.set(jid, next);
}

/** Apply `fn` to message `targetId` — in memory when resident, otherwise to the
 * persisted record. `fn` returning null means "no change". */
export function updateMessage(jid: string, targetId: string, fn: (m: UiMessage) => UiMessage | null) {
  const arr = messagesByChat.get(jid);
  const idx = arr ? arr.findIndex((m) => m.id === targetId) : -1;
  if (arr && idx >= 0) {
    const next = fn(arr[idx]);
    if (!next) return;
    arr[idx] = next;
    persistMessage(next);
    messagesByChat.set(jid, [...arr]);
    return;
  }
  void patchPersistedMessage(jid, targetId, fn).then((saved) => {
    // Paged in from an older read meanwhile.
    if (saved && messagesFor(jid).some((m) => m.id === targetId)) updateMessage(jid, targetId, fn);
  });
}

/** Replace a message's text with its edited content. `allow`: see `applyRevoke`.
 * This and `applyReaction` are for changes made elsewhere; our own go through
 * `sendAction`. */
export function applyEdit(
  jid: string,
  targetId: string,
  text: string | null,
  editedAt: number,
  allow: (m: UiMessage) => boolean = () => true,
) {
  updateMessage(jid, targetId, (m) => {
    if (!allow(m)) return null;
    editedElsewhere(jid, targetId, text, editedAt);
    return { ...m, text, editedAt };
  });
}

/** Add/remove a reaction (empty emoji removes the reactor's reaction).
 * `isReactor` recognises the same person under another address, which an
 * earlier reaction of theirs may be stored under. */
export function applyReaction(
  jid: string,
  targetId: string,
  reactor: string,
  emoji: string,
  isReactor: (key: string) => boolean = () => false,
) {
  updateMessage(jid, targetId, (m) => {
    reactedElsewhere(jid, targetId, reactor, emoji);
    const reactions = { ...(m.reactions ?? {}) };
    for (const key of Object.keys(reactions)) if (isReactor(key)) delete reactions[key];
    if (emoji) reactions[reactor] = emoji;
    else delete reactions[reactor];
    return { ...m, reactions };
  });
}

/** Upgrade delivery status for the given message ids (never downgrades). */
export function applyReceipt(jid: string, ids: string[], status: MessageStatus) {
  const want = STATUS_RANK[status];
  const upgrade = (m: UiMessage): UiMessage | null =>
    want > STATUS_RANK[m.status ?? "sent"] ? { ...m, status } : null;

  const arr = messagesByChat.get(jid);
  const missing = new Set(ids);
  let changed = false;
  if (arr) {
    for (let i = 0; i < arr.length; i++) {
      if (!missing.has(arr[i].id)) continue;
      missing.delete(arr[i].id);
      const next = upgrade(arr[i]);
      if (next) {
        arr[i] = next;
        persistMessage(next);
        changed = true;
      }
    }
    if (changed) messagesByChat.set(jid, [...arr]);
  }
  // Receipts for messages no longer resident still update the stored copy; ids
  // we don't know at all are kept for a send that hasn't been confirmed yet.
  for (const id of missing) {
    void patchPersistedMessage(jid, id, upgrade).then((found) => {
      if (!found) rememberEarlyReceipt(id, status);
    });
  }
}
