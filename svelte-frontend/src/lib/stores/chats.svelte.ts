// Chat list state, reconstructed from wa://history (bootstrap) + wa://message.

import { SvelteMap } from "svelte/reactivity";
import type { ChatDto } from "../types";
import { schedulePersistChats } from "../persist";
import { merge as mergeRead, type ReadState, type UnreadRef } from "../read-state";
import { isBroadcastList, isNewsletter, isStatus, isStatusBroadcast } from "../util/jid";

/** `unread` and the rest of `ReadState` are maintained by read.svelte.ts. */
export interface Chat extends ReadState {
  jid: string;
  name: string | null;
  lastMessage: string | null;
  timestamp: number;
  /** Read receipts owed but not sent yet (lib/receipt-outbox.ts). */
  receiptOutbox?: UnreadRef[];
  /** "Chat read" still to be told to our other devices (lib/receipt-outbox.ts). */
  markReadOwed?: boolean;
  muted?: boolean;
  pinned?: boolean;
  archived?: boolean;
  /** Unsent composer text, shown as a "Draft" preview in the list. */
  draft?: string;
}

export const chats = new SvelteMap<string, Chat>();
export const chatUi = $state({
  activeJid: null as string | null,
  /** The open chat's list is scrolled to the bottom (set by MessageList). */
  atBottom: false,
});

/** Upsert from a history-sync chat row (keeps the higher timestamp / existing name). */
export function upsertChatFromDto(d: ChatDto) {
  const prev = chats.get(d.jid);
  // Only let the newer row drive the preview, so the list never shows an older
  // message's text next to a newer message's time (chunks can arrive any order).
  const isNewer = !prev || d.timestamp >= prev.timestamp;
  // Spread first: an upsert must never wipe an existing pin/mute/archive flag,
  // draft or read state.
  chats.set(d.jid, {
    unread: 0,
    ...prev,
    jid: d.jid,
    name: d.name ?? prev?.name ?? null,
    lastMessage: isNewer ? (d.lastMessage ?? prev?.lastMessage ?? null) : prev?.lastMessage ?? null,
    timestamp: Math.max(d.timestamp, prev?.timestamp ?? 0),
  });
  schedulePersistChats();
}

/** Bump a chat's preview and time on a new message (creating it if unseen).
 * Unread counting is separate: see `noteArrival`. */
export function touchChat(jid: string, lastMessage: string | null, timestamp: number) {
  const prev = chats.get(jid);
  const isNewer = !prev || timestamp >= prev.timestamp;
  chats.set(jid, {
    unread: 0,
    ...prev, // a new message must not unpin/unmute/unarchive the chat
    jid,
    name: prev?.name ?? null,
    lastMessage: isNewer ? (lastMessage ?? prev?.lastMessage ?? null) : prev?.lastMessage ?? null,
    timestamp: Math.max(timestamp, prev?.timestamp ?? 0),
  });
  schedulePersistChats();
}

/**
 * Rehydrate a full persisted chat (from the IndexedDB snapshot), preserving its
 * mute/pin/archive flags. `upsertChatFromDto` must NOT be used for this: it only
 * reads the bare `ChatDto` fields and re-derives flags from the in-memory `prev`
 * (undefined on a cold restart), which silently drops a chat's archived/pinned/
 * muted state every launch — so an archived chat would reappear unarchived and
 * the Archived section would vanish on the second login.
 *
 * `fromJid` is the key the row was saved under, when it has been re-keyed since.
 */
export function hydrateChat(c: Chat, fromJid = c.jid) {
  const prev = chats.get(c.jid);
  const read = combineRead(prev, readdress(c, fromJid, c.jid));
  if (prev && prev.timestamp > c.timestamp) {
    // A newer in-memory row already exists (e.g. a live event beat hydration);
    // keep its preview/timestamp but backfill any flags it lacks.
    chats.set(c.jid, {
      ...prev,
      muted: prev.muted ?? c.muted,
      pinned: prev.pinned ?? c.pinned,
      archived: prev.archived ?? c.archived,
      ...read,
    });
    return;
  }
  chats.set(c.jid, {
    ...c,
    muted: c.muted ?? prev?.muted,
    pinned: c.pinned ?? prev?.pinned,
    archived: c.archived ?? prev?.archived,
    ...read,
  });
}

/** Read state of a chat saved or held under `fromJid`, for use under `toJid`:
 * receipts must still go to the address the messages came from. */
function readdress(c: Chat, fromJid: string, toJid: string) {
  const fix = (refs?: UnreadRef[]) =>
    fromJid === toJid ? refs : refs?.map((r) => ({ ...r, chat: r.chat ?? fromJid }));
  return {
    unread: c.unread ?? 0,
    unreadRefs: fix(c.unreadRefs),
    readUpTo: c.readUpTo,
    receiptOutbox: fix(c.receiptOutbox),
    markReadOwed: c.markReadOwed,
  };
}

type ReadFields = ReadState & Pick<Chat, "receiptOutbox" | "markReadOwed">;

function combineRead(a: ReadFields | undefined, b: ReadFields): ReadFields {
  if (!a) return b;
  const outbox = new Map<string, UnreadRef>();
  for (const r of [...(a.receiptOutbox ?? []), ...(b.receiptOutbox ?? [])]) outbox.set(r.id, r);
  return {
    ...mergeRead(a, b),
    receiptOutbox: [...outbox.values()],
    markReadOwed: a.markReadOwed || b.markReadOwed,
  };
}

/**
 * Create a chat entry if one doesn't exist yet. Used to reconstruct the chat
 * list from persisted messages when the chats store wasn't restored (so the
 * list never depends solely on the chats cache surviving).
 */
export function ensureChat(
  jid: string,
  lastMessage: string | null,
  timestamp: number,
  name: string | null,
) {
  if (chats.has(jid)) return;
  chats.set(jid, { jid, name, lastMessage, timestamp, unread: 0 });
  schedulePersistChats();
}

/** Apply a server-synced flag change (mute/pin/archive). */
export function applyChatFlags(
  jid: string,
  flags: { muted?: boolean | null; pinned?: boolean | null; archived?: boolean | null },
) {
  const prev = chats.get(jid);
  if (!prev) return; // flag for a chat we don't know about yet — ignore
  chats.set(jid, {
    ...prev,
    muted: flags.muted ?? prev.muted,
    pinned: flags.pinned ?? prev.pinned,
    archived: flags.archived ?? prev.archived,
  });
  schedulePersistChats();
}

/** Optimistically set a flag locally (before/independent of the server echo). */
export function setChatFlag(jid: string, flag: "muted" | "pinned" | "archived", value: boolean) {
  const prev = chats.get(jid);
  if (!prev) return;
  chats.set(jid, { ...prev, [flag]: value });
  schedulePersistChats();
}

/** Keys that were merged away, so async work started under one still lands. */
const mergedInto = new Map<string, string>();

/** The key a chat lives under now. */
export function currentChatKey(jid: string): string {
  return chats.has(jid) ? jid : (mergedInto.get(jid) ?? jid);
}

/** Merge the `fromJid` chat row into `toJid` (LID→PN unification), preferring
 * the newer row's preview and combining what's unread. Removes the source row. */
export function mergeChats(fromJid: string, toJid: string) {
  const from = chats.get(fromJid);
  if (!from) return;
  const to = chats.get(toJid);
  const read = combineRead(to, readdress(from, fromJid, toJid));
  if (to) {
    const newer = from.timestamp >= to.timestamp ? from : to;
    chats.set(toJid, {
      jid: toJid,
      name: to.name ?? from.name,
      lastMessage: newer.lastMessage,
      timestamp: Math.max(to.timestamp, from.timestamp),
      ...read,
      muted: to.muted ?? from.muted,
      pinned: to.pinned ?? from.pinned,
      archived: to.archived ?? from.archived,
      draft: to.draft ?? from.draft,
    });
  } else {
    chats.set(toJid, { ...from, jid: toJid, ...read });
  }
  chats.delete(fromJid);
  mergedInto.set(fromJid, toJid);
  if (chatUi.activeJid === fromJid) chatUi.activeJid = toJid;
  schedulePersistChats();
}

export function selectChat(jid: string) {
  // Until the list reports for the new chat, we aren't at the bottom of it.
  if (chatUi.activeJid !== jid) chatUi.atBottom = false;
  chatUi.activeJid = jid;
}

/** Stash (or clear, when blank) the unsent composer text for a chat. */
export function setDraft(jid: string, text: string) {
  const draft = text.trim() ? text : undefined;
  const prev = chats.get(jid);
  if (prev) {
    if (prev.draft === draft) return;
    chats.set(jid, { ...prev, draft });
  } else if (draft) {
    // A draft typed in a chat with no list row yet (e.g. a brand-new DM).
    chats.set(jid, { jid, name: null, lastMessage: null, timestamp: 0, unread: 0, draft });
  } else {
    return;
  }
  schedulePersistChats();
}

export function getDraft(jid: string): string {
  return chats.get(jid)?.draft ?? "";
}

export function setChatName(jid: string, name: string) {
  const c = chats.get(jid);
  if (c && !c.name) {
    chats.set(jid, { ...c, name });
    schedulePersistChats();
  }
}

/** Replace a chat's name (unlike `setChatName`, which only fills in a blank). */
export function renameChat(jid: string, name: string) {
  const c = chats.get(jid);
  if (c && c.name !== name) {
    chats.set(jid, { ...c, name });
    schedulePersistChats();
  }
}

/** A regular 1:1/group conversation — excludes channels (newsletters), the
 * status feed, and broadcast lists, which aren't 1:1/group chats (the last has
 * no section, so it's simply kept out of the list rather than shown as a raw
 * `<digits>@broadcast` artifact). LID chats stay (they're real conversations —
 * just displayed via the `~XXXX` fallback until resolved). */
function isRegular(c: Chat): boolean {
  return (
    !isNewsletter(c.jid) &&
    !isStatusBroadcast(c.jid) &&
    !isStatus(c.jid) &&
    !isBroadcastList(c.jid)
  );
}

/** The active (non-archived) chat list. Pinned chats float to the top; everyone
 * else sorts by most-recent activity (WhatsApp behaviour — muting does NOT
 * reorder a chat). Channels and status updates are sectioned out. */
export function sortedChats(): Chat[] {
  return [...chats.values()]
    .filter((c) => !c.archived && isRegular(c))
    .sort((a, b) => {
      const pin = Number(!!b.pinned) - Number(!!a.pinned);
      if (pin !== 0) return pin;
      return b.timestamp - a.timestamp;
    });
}

/** Archived chats, most-recent first, for the dedicated Archived section. */
export function archivedChats(): Chat[] {
  return [...chats.values()]
    .filter((c) => c.archived)
    .sort((a, b) => b.timestamp - a.timestamp);
}

/** Channels / newsletters, most-recent first, for the Channels section. */
export function channelChats(): Chat[] {
  return [...chats.values()]
    .filter((c) => !c.archived && isNewsletter(c.jid))
    .sort((a, b) => b.timestamp - a.timestamp);
}

/** Status-update feeds, most-recent first, for the Status section. */
export function statusChats(): Chat[] {
  return [...chats.values()]
    .filter((c) => !c.archived && (isStatusBroadcast(c.jid) || isStatus(c.jid)))
    .sort((a, b) => b.timestamp - a.timestamp);
}
