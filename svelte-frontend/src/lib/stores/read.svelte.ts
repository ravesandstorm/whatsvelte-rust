// What's unread, applied to the chat list. The rules are in lib/read-state.ts;
// this is where they meet live events, history sync, storage and receipts.

import { getPersistedMessage, loadLatestMessages, schedulePersistChats } from "../persist";
import * as rs from "../read-state";
import { queueMarkRead, queueReceipts } from "../receipt-outbox";
import { isGroup, isStatus } from "../util/jid";
import { isPlaceholder } from "../util/placeholder";
import { chats, chatUi, currentChatKey } from "./chats.svelte";
import type { UiMessage } from "./messages.svelte";

/** What a receipt for `m` will need, kept so it can still be sent when the
 * message itself is no longer in memory. */
function refOf(m: UiMessage): rs.UnreadRef {
  const ref: rs.UnreadRef = { id: m.id, t: m.timestamp };
  if (m.wireChatJid) ref.chat = m.wireChatJid;
  if (isGroup(m.chatJid) || isStatus(m.chatJid)) ref.sender = m.wireSenderJid ?? m.senderJid;
  if (isPlaceholder(m)) ref.unreadable = true;
  return ref;
}

function apply(jid: string, next: rs.ReadState | null) {
  const c = chats.get(jid);
  if (!c || !next) return;
  chats.set(jid, { ...c, ...next });
  schedulePersistChats();
}

// --- Boot order -------------------------------------------------------------
// Live events can arrive while the saved chats are still being read. Until then
// the cutoffs are unknown and an old message would look new, so wait for them.

let ready = false;
const waiting: (() => void)[] = [];

function whenReady(fn: () => void) {
  if (ready) fn();
  else waiting.push(fn);
}

/** The saved chats are loaded (or there are none): process what arrived. */
export function readStateReady() {
  ready = true;
  for (const fn of waiting.splice(0)) fn();
}

/** Convert chats saved by versions that stored only an unread count. */
export async function upgradeReadState() {
  for (const c of [...chats.values()]) {
    if (c.readUpTo !== undefined) continue; // already in the new form
    if (!c.unread) {
      apply(c.jid, { unread: 0, readUpTo: c.timestamp });
      continue;
    }
    if (c.unreadRefs?.length === c.unread) continue; // new form, never read yet
    const rows = await loadLatestMessages(c.jid, Math.min(rs.MAX_REFS, c.unread * 2 + 50));
    apply(
      c.jid,
      rs.fromLegacyCount(c.unread, rows.map((m) => ({ ref: refOf(m), fromMe: m.fromMe }))),
    );
  }
}

// --- Arrivals ---------------------------------------------------------------

/** The user is looking at the latest messages of `jid` right now, so a new
 * message there is read on arrival and never counts as unread. */
function isWatching(jid: string): boolean {
  return chatUi.activeJid === jid && chatUi.atBottom && document.hasFocus();
}

/** Count a live incoming message, once. Its chat row must already exist. */
export function noteArrival(m: UiMessage) {
  whenReady(() => {
    const jid = currentChatKey(m.chatJid);
    const c = chats.get(jid);
    if (!c) return;
    const kind = rs.classify(c, m.id, m.timestamp);
    if (kind === "new") accept(jid, m);
    else if (kind === "check") void checkLate(jid, m);
  });
}

/** The real `m` is here: if only its placeholder was, it can now be read. */
export function noteReadable(m: UiMessage) {
  if (isPlaceholder(m)) return;
  whenReady(() => {
    const jid = currentChatKey(m.chatJid);
    const c = chats.get(jid);
    if (!c?.unreadRefs?.some((r) => r.id === m.id && r.unreadable)) return;
    const unreadRefs = c.unreadRefs.map((r) => (r.id === m.id ? { ...r, unreadable: undefined } : r));
    apply(jid, { ...c, unreadRefs });
  });
}

/** At or before the cutoff: a stored copy means it was dealt with already;
 * none means it is late, and as unread as any other. */
async function checkLate(jid: string, m: UiMessage) {
  if (await getPersistedMessage(jid, m.id)) return;
  accept(currentChatKey(jid), m);
}

function accept(jid: string, m: UiMessage) {
  const c = chats.get(jid);
  if (!c) return;
  const next = rs.addUnread(c, refOf(m));
  if (isWatching(jid)) finishReading(jid, next);
  else apply(jid, next);
}

/** Take unread state from one history-sync conversation. */
export function noteHistory(jid: string, unread: number, messages: UiMessage[]) {
  whenReady(() => {
    const key = currentChatKey(jid);
    const c = chats.get(key);
    if (!c) return;
    const incoming = messages.filter((m) => !m.fromMe && m.id).map(refOf);
    apply(key, rs.seedHistory(c, unread, incoming));
  });
}

// --- Reading here -----------------------------------------------------------

function finishReading(jid: string, s: rs.ReadState) {
  const { state, toAck } = rs.readAll(s, chats.get(jid)?.timestamp);
  apply(jid, state);
  // A status receipt tells its author "viewed": owed only for those actually
  // seen on screen (markSeen), not for ones skipped on the way down.
  if (!isStatus(jid)) queueReceipts(jid, toAck.filter((r) => !r.unreadable));
  queueMarkRead(jid);
}

/** The user has caught up on `jid`: everything in it is read. */
export function markChatRead(jid: string) {
  const c = chats.get(jid);
  if (c && c.unread > 0) finishReading(jid, c);
}

/** These messages were on screen, in a focused window. */
export function markSeen(jid: string, ids: string[]) {
  const c = chats.get(jid);
  const hidden = new Set(c?.unreadRefs?.filter((r) => r.unreadable).map((r) => r.id));
  const res = c && rs.markSeen(c, ids.filter((id) => !hidden.has(id)));
  if (!res) return;
  apply(jid, res.state);
  queueReceipts(jid, res.toAck);
}

/** Ids of the chat's unread messages. */
export function unreadIds(jid: string): Set<string> {
  return new Set(chats.get(jid)?.unreadRefs?.map((r) => r.id));
}

// --- Reading on another device ----------------------------------------------

/** A "read" receipt. Returns true if it names messages unread here, which only
 * our own devices can have read. Matched by id alone: for a 1:1 chat such a
 * receipt is addressed from our own account, not from the chat. */
export function noteReadReceipt(ids: string[]): boolean {
  if (!ready) {
    waiting.push(() => noteReadReceipt(ids));
    return false;
  }
  let hit = false;
  for (const c of [...chats.values()]) {
    if (!c.unreadRefs?.length) continue;
    const next = rs.readIds(c, ids);
    if (!next) continue;
    apply(c.jid, next);
    hit = true;
  }
  return hit;
}

/** Another device read the chat through `t` (marked it read, or replied). */
export function noteReadElsewhere(jid: string, t: number) {
  whenReady(() => {
    const key = currentChatKey(jid);
    const c = chats.get(key);
    if (c) apply(key, rs.readThrough(c, t));
  });
}

/** A message was deleted for us; it no longer counts. */
export function forgetUnread(jid: string, id: string) {
  const c = chats.get(jid);
  if (c) apply(jid, rs.forget(c, id));
}
