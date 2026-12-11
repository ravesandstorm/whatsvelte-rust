// Chat list state, reconstructed from wa://history (bootstrap) + wa://message.

import { SvelteMap } from "svelte/reactivity";
import type { ChatDto } from "../types";
import { schedulePersistChats } from "../persist";
import { isBroadcastList, isNewsletter, isStatus, isStatusBroadcast } from "../util/jid";

export interface Chat {
  jid: string;
  name: string | null;
  lastMessage: string | null;
  timestamp: number;
  unread: number;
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

/** The user is looking at the latest messages of `jid` right now, so a new
 * incoming message there is read on arrival and never counts as unread. */
function isWatching(jid: string): boolean {
  return chatUi.activeJid === jid && chatUi.atBottom && document.hasFocus();
}

/** Upsert from a history-sync chat row (keeps the higher timestamp / existing name). */
export function upsertChatFromDto(d: ChatDto) {
  const prev = chats.get(d.jid);
  // Only let the newer row drive the preview, so the list never shows an older
  // message's text next to a newer message's time (chunks can arrive any order).
  const isNewer = !prev || d.timestamp >= prev.timestamp;
  chats.set(d.jid, {
    jid: d.jid,
    name: d.name ?? prev?.name ?? null,
    lastMessage: isNewer ? (d.lastMessage ?? prev?.lastMessage ?? null) : prev?.lastMessage ?? null,
    timestamp: Math.max(d.timestamp, prev?.timestamp ?? 0),
    unread: d.unread || prev?.unread || 0,
    // Preserve server-synced flags — a history/message upsert must never wipe
    // an existing pin/mute/archive state.
    muted: prev?.muted,
    pinned: prev?.pinned,
    archived: prev?.archived,
    draft: prev?.draft,
  });
  schedulePersistChats();
}

import { api } from "../ipc";

/** Bump a chat on a new message (creating it if unseen). */
export function touchChat(
  jid: string,
  lastMessage: string | null,
  timestamp: number,
  incoming: boolean,
) {
  const prev = chats.get(jid);
  const isNewer = !prev || timestamp >= prev.timestamp;
  chats.set(jid, {
    jid,
    name: prev?.name ?? null,
    lastMessage: isNewer ? (lastMessage ?? prev?.lastMessage ?? null) : prev?.lastMessage ?? null,
    timestamp: Math.max(timestamp, prev?.timestamp ?? 0),
    unread:
      incoming && !isWatching(jid) ? (prev?.unread ?? 0) + 1 : (prev?.unread ?? 0),
    // A new message must not unpin/unmute/unarchive the chat.
    muted: prev?.muted,
    pinned: prev?.pinned,
    archived: prev?.archived,
    draft: prev?.draft,
  });
  schedulePersistChats();
}

/** Mark entire chat read explicitly. `sync` forces the server-side "chat
 * read" even when the counter is already 0 (a message read on arrival in an
 * open chat never bumped it, but the phone still has to hear about it). */
export function markChatAsRead(jid: string, sync = false) {
  const c = chats.get(jid);
  if (!c) return;
  const had = c.unread > 0;
  if (had) {
    chats.set(jid, { ...c, unread: 0 });
    schedulePersistChats();
  }
  if (had || sync) api.markRead(jid).catch((e) => console.error("markRead failed", e));
}

/**
 * Rehydrate a full persisted chat (from the IndexedDB snapshot), preserving its
 * mute/pin/archive flags. `upsertChatFromDto` must NOT be used for this: it only
 * reads the bare `ChatDto` fields and re-derives flags from the in-memory `prev`
 * (undefined on a cold restart), which silently drops a chat's archived/pinned/
 * muted state every launch — so an archived chat would reappear unarchived and
 * the Archived section would vanish on the second login.
 */
export function hydrateChat(c: Chat) {
  const prev = chats.get(c.jid);
  if (prev && prev.timestamp > c.timestamp) {
    // A newer in-memory row already exists (e.g. a live event beat hydration);
    // keep its preview/timestamp but backfill any flags it lacks.
    chats.set(c.jid, {
      ...prev,
      muted: prev.muted ?? c.muted,
      pinned: prev.pinned ?? c.pinned,
      archived: prev.archived ?? c.archived,
    });
    return;
  }
  chats.set(c.jid, {
    ...c,
    muted: c.muted ?? prev?.muted,
    pinned: c.pinned ?? prev?.pinned,
    archived: c.archived ?? prev?.archived,
  });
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

/** Merge the `fromJid` chat row into `toJid` (LID→PN unification), preferring
 * the newer row's preview and summing unread. Removes the source row. */
export function mergeChats(fromJid: string, toJid: string) {
  const from = chats.get(fromJid);
  if (!from) return;
  const to = chats.get(toJid);
  if (to) {
    const newer = from.timestamp >= to.timestamp ? from : to;
    chats.set(toJid, {
      jid: toJid,
      name: to.name ?? from.name,
      lastMessage: newer.lastMessage,
      timestamp: Math.max(to.timestamp, from.timestamp),
      unread: (to.unread ?? 0) + (from.unread ?? 0),
      muted: to.muted ?? from.muted,
      pinned: to.pinned ?? from.pinned,
      archived: to.archived ?? from.archived,
      draft: to.draft ?? from.draft,
    });
  } else {
    chats.set(toJid, { ...from, jid: toJid });
  }
  chats.delete(fromJid);
  if (chatUi.activeJid === fromJid) chatUi.activeJid = toJid;
  schedulePersistChats();
}

export function selectChat(jid: string) {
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
