// Single hub that registers all wa:// listeners once and routes payloads into
// the reactive stores. Also rehydrates persisted chats/messages on boot so the
// UI isn't empty on a plain restart (when no HistorySync event fires).

import { api, on } from "../ipc";
import { formatPhone, isDirect, isGroup, normalizeJid } from "../util/jid";
import { isOwnChat, session } from "./session.svelte";
import {
  addHistoryMessages,
  addMessage,
  applyEdit,
  applyReaction,
  applyReceipt,
  applyRevoke,
  clearMessages,
  isAuthor,
  refuseMessage,
  removeMessage,
  type MessageStatus,
  type UiMessage,
} from "./messages.svelte";
import {
  applyChatFlags,
  chatUi,
  chats,
  hydrateChat,
  renameChat,
  setChatName,
  touchChat,
  upsertChatFromDto,
} from "./chats.svelte";
import {
  noteArrival,
  noteHistory,
  noteReadElsewhere,
  noteReadReceipt,
  noteReadable,
  readStateReady,
  upgradeReadState,
} from "./read.svelte";
import { flushReceipts } from "../receipt-outbox";
import { showToast } from "./toast.svelte";
import { canonicalJid, clearLidMap, learnLidMapping, loadLidMap, unifyLid } from "./lid";
import { clearNameCache, contactFor, learnName, loadNameCache, setName } from "./contacts.svelte";
import {
  clearAll,
  discardPending,
  enablePersistence,
  isBlankMessage,
  loadSnapshot,
  loadTails,
  movePersistedChat,
  setAccount,
} from "../persist";
import type {
  CallDto,
  ChatFlagsDto,
  ChatReadDto,
  EndedReason,
  GroupNameDto,
  HistoryDto,
  MessageDto,
  MessageUpdateDto,
  ReceiptDto,
} from "../types";

let started = false;
/** Pause before asking again when the backend didn't say whether we're paired. */
const STATUS_RETRY_MS = 1000;
/** Channels are fetched once per connected session (not in history sync). */
let newslettersLoaded = false;

/** History-sync chunks have no count/end signal, so we light an indeterminate
 * indicator on each chunk and clear it after a quiet gap. */
let historySyncTimer: ReturnType<typeof setTimeout> | null = null;
function markHistorySyncing() {
  session.historySyncing = true;
  if (historySyncTimer) clearTimeout(historySyncTimer);
  historySyncTimer = setTimeout(() => {
    historySyncTimer = null;
    session.historySyncing = false;
  }, 2500);
}

/** Pull the followed channels and seed them into the chat list so the Channels
 * section isn't empty (newsletters never arrive via history sync, only live).
 * Best-effort: requires an active connection, so failures are swallowed and a
 * later reconnect retries. */
async function fetchNewsletters() {
  try {
    const rows = await api.listNewsletters();
    for (const c of rows) {
      upsertChatFromDto(c);
      if (c.name) learnName(c.jid, c.name);
    }
  } catch (e) {
    newslettersLoaded = false; // allow a retry on the next connect
    console.error("list newsletters failed", e);
  }
}

/** Fetch channels the first time the session reports connected. */
async function maybeFetchNewsletters() {
  if (newslettersLoaded || !session.connected) return;
  newslettersLoaded = true;
  await fetchNewsletters();
}

/** Resolves once the saved chats are loaded. Group names wait for it, or a wrong
 * name saved by an older build would be loaded over the right one. */
let hydrated: () => void;
const hydration = new Promise<void>((r) => (hydrated = r));

async function applyGroupName({ jid, name }: GroupNameDto) {
  await hydration;
  setName(jid, name);
  renameChat(jid, name);
}

/** The last fetch of the group names; null when none succeeded. */
let groupNames: Promise<void> | null = null;
/** Tells a fetch that it was superseded, or that we logged out meanwhile. */
let groupFetch = 0;
/** Groups looked up because a message came from one without a name. */
const lookedUp = new Set<string>();

/** Fetch every group's name, once per session unless `again`. */
function loadGroupNames(again = false): Promise<void> {
  if (!session.connected || (groupNames && !again)) return groupNames ?? Promise.resolve();
  const mine = ++groupFetch;
  groupNames = (async () => {
    try {
      const rows = await api.listGroups();
      await hydration;
      if (groupFetch !== mine) return;
      for (const g of rows) await applyGroupName(g);
    } catch (e) {
      if (groupFetch === mine) groupNames = null; // the next connect retries
      console.error("list groups failed", e);
    }
  })();
  return groupNames;
}

/** A message came from `jid`: make sure we know what that group is called. We
 * may have joined it after the names were fetched. */
async function nameGroup(jid: string) {
  const known = () => !!(chats.get(jid)?.name ?? contactFor(jid)?.name);
  if (known() || lookedUp.has(jid)) return;
  lookedUp.add(jid);
  await loadGroupNames();
  if (!known()) await loadGroupNames(true);
}

/** Yield to the browser so the loading screen repaints between hydration chunks.
 * Without a yield the whole IndexedDB fill runs in one synchronous burst and the
 * progress bar never gets a frame to render (the old bug: the bar was instant). */
const nextFrame = (): Promise<void> =>
  new Promise((r) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => r());
    else setTimeout(r, 0);
  });

let rewrites: Promise<void> = Promise.resolve();

/** A sender's address as our keys have it: bare (the LID map has no device
 * suffixes), and in phone-number form when known. */
function senderKey(jid: string): string {
  return canonicalJid(normalizeJid(jid));
}

/** The key `u`'s reaction is stored under. */
function reactorOf(u: MessageUpdateDto): string {
  if (u.fromMe && session.jid) return normalizeJid(session.jid);
  const key = senderKey(u.senderJid ?? "");
  const alt = normalizeJid(u.senderAltJid ?? "");
  return key.endsWith("@lid") && alt.endsWith("@s.whatsapp.net") ? alt : key;
}

/** Calls already announced (an offer can be delivered more than once). */
const announcedCalls = new Set<string>();

/** Calls can't be answered here, so say who is ringing. */
async function announceCall(c: CallDto) {
  if (announcedCalls.has(c.callId)) return;
  announcedCalls.add(c.callId);
  await unifyLid(normalizeJid(c.from)); // a LID alone names nobody
  const from = senderKey(c.from);
  const name = contactFor(from)?.name ?? c.fromName ?? formatPhone(from);
  const kind = c.group ? "group" : c.video ? "video" : "voice";
  showToast(`Incoming ${kind} call from ${name}. Answer it on your phone.`);
}

/** Every address the sender of `u` is known by. */
async function senderAddresses(u: MessageUpdateDto): Promise<string[]> {
  const known = [u.senderJid, u.senderAltJid];
  if (u.senderJid && !u.senderAltJid && !u.fromMe) {
    try {
      const r = await api.resolveJid(normalizeJid(u.senderJid));
      known.push(r.pn, r.lid);
    } catch (e) {
      console.error("resolve editor failed", e);
    }
  }
  return known.flatMap((j) => (j ? [normalizeJid(j), senderKey(j)] : []));
}

/** Apply an edit or a delete-for-everyone. The library only checks who the
 * sender claims wrote the target; our stored copy says who really did. Only the
 * author may edit; the author or a group admin may delete. */
async function applyRewrite(u: MessageUpdateDto) {
  const addresses = await senderAddresses(u);
  const allow = (m: UiMessage) => {
    const ok = (u.kind === "revoke" && u.byAdmin) || isAuthor(m, u.fromMe, addresses);
    if (!ok) console.warn(`ignored a ${u.kind} that isn't from the message's author`);
    return ok;
  };
  const jid = canonicalJid(u.chatJid);
  if (u.kind === "revoke") {
    const senderJid = senderKey(u.senderJid ?? "");
    applyRevoke(jid, u.targetId, { senderJid, fromMe: u.fromMe, timestamp: u.timestamp }, allow);
  } else if (u.kind === "edit") {
    applyEdit(jid, u.targetId, u.text, u.timestamp, allow);
  }
}

export async function startEventBridge() {
  if (started) return;
  started = true;

  // 1. Register listeners first so no live event is dropped while we hydrate.
  //    (Persistence is still disabled here, so store mutations don't write yet.)
  await on<{ code: string }>("wa://auth/qr", (p) => {
    // A fresh QR means the loop is alive again (clears any prior "dead" state,
    // e.g. after a logout-triggered reboot).
    session.clientDead = false;
    session.qrCode = p.code;
  });
  // The backend run loop shut down (all QR codes expired) while unpaired: the QR
  // on screen is stale and won't rotate. Prompt the user to relaunch the app.
  await on("wa://auth/dead", () => {
    session.clientDead = true;
  });
  await on<{ code: string }>("wa://auth/pair-code", (p) => {
    session.pairCode = p.code;
  });
  await on("wa://auth/paired", async () => {
    session.qrCode = null;
    session.pairCode = null;
    session.pairError = false;
    await refreshStatus();
    if (session.jid) await setAccount(session.jid);
  });
  await on<{ error: string }>("wa://auth/pair-error", (p) => {
    session.pairError = true;
    console.error("pairing failed", p.error);
  });
  await on<CallDto>("wa://call", (c) => void announceCall(c));
  await on("wa://auth/logged-out", async () => {
    // Manual or server-initiated logout — do a full reset so no stale state
    // (cache or device key) can survive into a re-pair.
    await resetAll();
  });
  await on("wa://conn/state", () => {
    void (async () => {
      await refreshStatus();
      if (session.connected) void flushReceipts(); // owed from while offline
      void loadGroupNames();
      await maybeFetchNewsletters();
    })();
  });
  // The library gave up reconnecting (banned, outdated, replaced, …).
  await on<{ reason: EndedReason }>("wa://conn/ended", (p) => {
    session.ended = p.reason;
    session.connected = false;
  });
  await on<GroupNameDto>("wa://group/name", (g) => void applyGroupName(g));
  await on<{ messageId: string; code: string }>("wa://message/refused", (r) => {
    console.warn(`message refused by the server (${r.code})`);
    refuseMessage(r.messageId);
  });

  await on<MessageDto>("wa://message", (m) => {
    // Canonicalize the chat key AND the sender key (LID→PN) so a contact that
    // switched addressing form lands in the one existing conversation, and group
    // participants resolve to a real phone/name instead of a raw `@lid`.
    const cm = canonicalMessage(m);
    if (isBlankMessage(cm)) return; // protocol traffic: nothing to show
    const jid = cm.chatJid;
    const isNew = addMessage(cm);
    noteReadable(cm);
    touchChat(jid, cm.text, cm.timestamp);
    if (isNew) {
      if (!cm.fromMe) noteArrival(cm);
      // Sent from another of our devices (an echo of our own send isn't new):
      // replying there means the chat was read there.
      else noteReadElsewhere(jid, cm.timestamp);
    }
    if (cm.pushName && !cm.fromMe) {
      // The sender's name is the chat's name only in a 1:1 chat.
      if (isDirect(jid)) setChatName(jid, cm.pushName);
      learnSenderName(cm);
    }
    if (isGroup(jid)) void nameGroup(jid);
    // Learn the mapping (and merge any pre-existing split) for next time — for
    // both the chat JID and the participant sender JID.
    void unifyLid(m.chatJid);
    if (m.senderJid && m.senderJid !== m.chatJid) void unifyLid(normalizeJid(m.senderJid));
  });

  await on<HistoryDto>("wa://history", (h) => {
    markHistorySyncing();
    for (const c of h.chats) {
      const jid = canonicalJid(c.jid);
      upsertChatFromDto(jid === c.jid ? c : { ...c, jid });
      if (c.name) learnName(jid, c.name);
      void unifyLid(c.jid);
    }
    const messages = h.messages.map((m) => {
      const cm = canonicalMessage(m);
      if (m.pushName && !m.fromMe) learnSenderName(cm);
      if (m.senderJid && m.senderJid !== m.chatJid) void unifyLid(normalizeJid(m.senderJid));
      return cm;
    });
    addHistoryMessages(messages);
    messages.forEach(noteReadable);
    const byChat = new Map<string, UiMessage[]>();
    for (const m of messages) {
      if (isBlankMessage(m)) continue;
      const list = byChat.get(m.chatJid);
      if (list) list.push(m);
      else byChat.set(m.chatJid, [m]);
    }
    const reported = new Map(h.chats.map((c) => [canonicalJid(c.jid), c.unread]));
    for (const jid of new Set([...byChat.keys(), ...reported.keys()])) {
      noteHistory(jid, reported.get(jid) ?? 0, byChat.get(jid) ?? []);
    }
  });

  // Marked read on another of our devices.
  await on<ChatReadDto>("wa://chat/read", (r) => {
    noteReadElsewhere(canonicalJid(r.jid), r.upTo);
    void unifyLid(r.jid);
  });

  await on<ReceiptDto>("wa://receipt", (r) => {
    const read = r.status === "read" || r.status === "played";
    if (read && noteReadReceipt(r.messageIds)) return; // read on our phone
    const jid = canonicalJid(r.chatJid);
    if (jid.endsWith("@lid")) {
      // Mapping not learned yet: the messages live under the PN key, so applying
      // now would miss them. Resolve first, then apply under whatever key wins.
      void unifyLid(r.chatJid).then(() =>
        applyReceipt(canonicalJid(r.chatJid), r.messageIds, r.status as MessageStatus),
      );
      return;
    }
    applyReceipt(jid, r.messageIds, r.status as MessageStatus);
  });

  await on<ChatFlagsDto>("wa://chat/flags", (f) => {
    applyChatFlags(canonicalJid(f.jid), {
      muted: f.muted,
      pinned: f.pinned,
      archived: f.archived,
    });
    void unifyLid(f.jid);
  });

  await on<MessageUpdateDto>("wa://message/update", (u) => {
    if (u.kind === "reaction") {
      const reactor = reactorOf(u);
      const sender = normalizeJid(u.senderJid ?? "");
      const same = (key: string) =>
        key === sender || senderKey(key) === reactor || (u.fromMe && isOwnChat(key));
      applyReaction(canonicalJid(u.chatJid), u.targetId, reactor, u.text ?? "", same);
    } else {
      // One at a time, so a slow address lookup can't reorder them.
      rewrites = rewrites
        .then(() => applyRewrite(u))
        .catch((e) => console.error("message update failed", e));
    }
    void unifyLid(u.chatJid);
    if (u.senderJid && u.senderJid !== u.chatJid) void unifyLid(normalizeJid(u.senderJid));
  });

  // A "delete for me" synced from another linked device (or our own re-sync) —
  // remove it here too (no tombstone; it's gone only for us).
  await on<{ chatJid: string; messageId: string }>("wa://message/delete-for-me", (u) => {
    removeMessage(canonicalJid(u.chatJid), u.messageId);
    void unifyLid(u.chatJid);
  });

  // 2. Determine login state. The ONLY source of truth is the handshake type
  //    (reported as `registered`): IK ⇒ logged in, XX ⇒ logged out. It's a local
  //    DB read, so it's known even offline — we never log out a registered user
  //    just because the connection hasn't come up yet.
  //    No answer (the backend may still be busy) says neither: ask again, and
  //    wipe nothing meanwhile.
  await refreshStatus();
  while (!session.statusKnown) {
    await new Promise((r) => setTimeout(r, STATUS_RETRY_MS));
    await refreshStatus();
  }

  // 3. Reconcile IndexedDB against the handshake truth.
  try {
    if (!session.registered) {
      // XX = logged out. Any IndexedDB data here is stale (e.g. a prior install
      // or a dead on-disk key that blocks QR generation). Wipe it and reset the
      // device key so a clean QR can be generated.
      const snap = await loadSnapshot();
      const hasData = snap.chats.length > 0 || snap.hasMessages || !!snap.accountJid;
      if (hasData) {
        clearLidMap();
        clearNameCache();
        await clearAll();
        try {
          await api.resetSession();
        } catch (e) {
          console.error("reset session failed", e);
        }
        await refreshStatus();
      }
      // else: a clean unpaired boot — the QR will arrive shortly.
    } else {
      // IK = logged in. Rehydrate the previous run's chats/messages so the UI
      // isn't empty on restart (the backend only emits HistorySync at pairing).
      // This read + store-fill is the real post-handshake wait, so drive the
      // loading screen off it.
      session.hydrating = true;
      session.hydrateLabel = "Reading saved chats…";
      session.hydrateTotal = 0;
      session.hydrateDone = 0;
      await nextFrame(); // let the loading screen paint before the blocking read
      loadLidMap(session.jid);
      loadNameCache(session.jid);
      const snap = await loadSnapshot();
      const differentAccount =
        !!snap.accountJid &&
        !!session.jid &&
        normalizeJid(snap.accountJid) !== normalizeJid(session.jid);

      if (differentAccount) {
        // A different account is linked now — the cached chats aren't ours.
        clearLidMap();
        clearNameCache();
        await clearAll();
        session.hydrating = false;
      } else {
        // Canonicalize on the way in so a persisted LID chat with a known
        // mapping rehydrates straight into its PN conversation. Use hydrateChat
        // (not upsertChatFromDto) so the persisted mute/pin/archive flags are
        // preserved — otherwise the Archived/etc. sections vanish on restart.
        const moves: Promise<void>[] = [];
        for (const c of snap.chats) {
          const jid = canonicalJid(c.jid);
          if (jid !== c.jid) moves.push(movePersistedChat(c.jid, jid)); // re-key the stale LID chat
          hydrateChat(jid === c.jid ? c : { ...c, jid }, c.jid);
        }
        await Promise.all(moves);

        await upgradeReadState();

        // Only the newest message per chat is restored up front (chat-list
        // preview + ticks). Full history stays in IndexedDB and is paged in
        // when a chat is opened, so boot memory no longer scales with history.
        session.hydrateLabel = "Restoring chats…";
        const jids = [...chats.keys()];
        session.hydrateTotal = jids.length;
        session.hydrateDone = 0;
        const CHUNK = 200;
        for (let i = 0; i < jids.length; i += CHUNK) {
          const tails = await loadTails(jids.slice(i, i + CHUNK), 1);
          addHistoryMessages([...tails.values()].flat(), { persist: false });
          session.hydrateDone = Math.min(jids.length, i + CHUNK);
          await nextFrame();
        }

        // Try to unify any cached LID conversations into their phone-number form.
        for (const jid of [...chats.keys()]) void unifyLid(jid);
        session.hydrating = false;
      }
    }
  } catch (e) {
    session.hydrating = false;
    console.error("hydrate from cache failed", e);
  }
  readStateReady();
  hydrated();

  // 4. From now on, mirror store changes to IndexedDB. Enabling flushes the
  //    chat rows plus any message writes queued during hydration (live events
  //    that arrived meanwhile) — never a full rewrite of history.
  if (session.jid) await setAccount(session.jid);
  enablePersistence();
  void flushReceipts(); // owed from the last run

  // If we're already connected at boot, seed the Channels section now (a later
  // wa://conn/state would also trigger this, but at startup it may not fire).
  void maybeFetchNewsletters();
  void loadGroupNames();
}

/** Remember the name a message's sender goes by, across restarts. */
function learnSenderName(m: UiMessage) {
  const sender = m.senderJid || (isDirect(m.chatJid) ? m.chatJid : null);
  if (sender && isDirect(sender)) learnName(sender, m.pushName);
}

/** Re-key a message to its canonical (LID→PN) chat/sender, remembering the
 * original addressing for protocol actions on it. */
function canonicalMessage(m: MessageDto): UiMessage {
  const jid = canonicalJid(m.chatJid);
  // Left as sent unless the sender has a phone-number form.
  const bare = normalizeJid(m.senderJid);
  const senderJid = canonicalJid(bare) === bare ? m.senderJid : canonicalJid(bare);
  if (jid === m.chatJid && senderJid === m.senderJid) return m;
  const out: UiMessage = { ...m, chatJid: jid, senderJid };
  if (jid !== m.chatJid) out.wireChatJid = m.chatJid;
  if (senderJid !== m.senderJid) out.wireSenderJid = m.senderJid;
  return out;
}

export async function refreshStatus() {
  try {
    const s = await api.authStatus();
    session.loggedIn = s.loggedIn;
    session.connected = s.connected;
    session.jid = s.jid;
    session.lid = s.lid;
    if (s.lid && s.jid) learnLidMapping(s.lid, s.jid);
    session.registered = s.registered;
    session.statusKnown = true;
    session.pushName = s.pushName;
    session.ended = s.ended ?? null;
  } catch (e) {
    console.error("auth_status failed", e);
  }
}

/** Full client-side reset: clear in-memory + persisted state and regenerate the
 * device key (so a clean QR can be generated). Used on logout and as the manual
 * recovery from a stuck/stale session. */
export async function resetAll() {
  session.loggedIn = false;
  session.connected = false;
  session.ended = null;
  session.registered = false;
  session.statusKnown = true;
  session.clientDead = false;
  session.jid = null;
  session.lid = null;
  session.pushName = null;
  session.pairError = false;
  session.hydrating = false;
  session.hydrateTotal = 0;
  session.hydrateDone = 0;
  session.historySyncing = false;
  if (historySyncTimer) {
    clearTimeout(historySyncTimer);
    historySyncTimer = null;
  }
  newslettersLoaded = false;
  groupNames = null;
  groupFetch++;
  lookedUp.clear();
  announcedCalls.clear();
  chats.clear();
  clearMessages();
  discardPending();
  chatUi.activeJid = null;
  clearLidMap();
  clearNameCache();
  await clearAll();
  try {
    await api.resetSession();
  } catch (e) {
    console.error("reset session failed", e);
  }
}
