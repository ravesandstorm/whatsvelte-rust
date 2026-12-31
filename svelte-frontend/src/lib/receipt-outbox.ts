// Sends the read receipts we owe, each at most once, and tells our other
// devices about chats read here while that couldn't be done.
//
// Owed receipts sit in the chat row (`receiptOutbox`), so they survive being
// offline or a restart. A batch is taken out, and that removal saved, *before*
// it is sent: quitting mid-send can lose a receipt but never repeat one. Only a
// send the backend reports as failed goes back in the outbox.
//
// "Chat read" (`markReadOwed`) is owed the same way, but it covers the whole
// chat: once there is something unread again it is dropped, not sent.

import { api } from "./ipc";
import { persistChatsNow, schedulePersistChats } from "./persist";
import type { UnreadRef } from "./read-state";
import type { ReadUpTo } from "./types";
import { chats, currentChatKey } from "./stores/chats.svelte";
import { isPending, messagesFor, protoParticipant } from "./stores/messages.svelte";
import { session } from "./stores/session.svelte";
import { settings, setSendReadReceipts } from "./stores/settings.svelte";

const DEBOUNCE_MS = 600;
const RETRY_MS = 30_000;
/** The backend splits larger calls into several stanzas, which could then fail
 * halfway; one stanza per call keeps "failed" meaning "not sent". */
const MAX_IDS = 256;

let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;

function schedule(ms = DEBOUNCE_MS) {
  if (!timer) timer = setTimeout(() => void flushReceipts(), ms);
}

function setOutbox(jid: string, receiptOutbox: UnreadRef[]) {
  const c = chats.get(jid);
  if (!c) return; // logged out meanwhile
  chats.set(jid, { ...c, receiptOutbox });
  schedulePersistChats();
}

/** Queue receipts for `refs`. With receipts turned off nothing is queued, now
 * or later: what was read privately stays private. */
export function queueReceipts(jid: string, refs: UnreadRef[]) {
  if (!refs.length || !settings.sendReadReceipts) return;
  setOutbox(jid, [...(chats.get(jid)?.receiptOutbox ?? []), ...refs]);
  schedule();
}

/** Empty every outbox and return what was in them. */
function takeAll(): { jid: string; refs: UnreadRef[] }[] {
  const out: { jid: string; refs: UnreadRef[] }[] = [];
  for (const c of [...chats.values()]) {
    if (!c.receiptOutbox?.length) continue;
    out.push({ jid: c.jid, refs: c.receiptOutbox });
    setOutbox(c.jid, []);
  }
  return out;
}

function setMarkOwed(jid: string, owed: boolean) {
  const c = chats.get(jid);
  if (!c || !!c.markReadOwed === owed) return;
  chats.set(jid, { ...c, markReadOwed: owed });
  schedulePersistChats();
}

/** The newest message at or before `time`, as the protocol names it. */
function lastRead(jid: string, time: number): ReadUpTo {
  const m = messagesFor(jid).findLast((x) => x.timestamp <= time && !isPending(x));
  if (!m) return { time };
  return { time, messageId: m.id, fromMe: m.fromMe, participant: protoParticipant(m) };
}

async function sendMarkRead(jid: string, late = false) {
  const key = currentChatKey(jid);
  const c = chats.get(key);
  // Gone, or unread again: marking it now would cover messages nobody saw.
  if (!c || c.unread > 0) return;
  try {
    // Sends nothing if receipts were switched off since (see ipc.ts).
    // Sent late, it may beat messages still on their way to us, so it says how
    // far we had read.
    await api.markRead(key, late ? lastRead(key, c.readUpTo ?? c.timestamp) : null);
  } catch (e) {
    console.error("markRead failed", e);
    if (!settings.sendReadReceipts) return;
    setMarkOwed(currentChatKey(jid), true); // the next flush tries again
  }
}

/** Every chat that owes a "chat read", no longer marked as owing it. */
function takeMarks(): string[] {
  const out = [...chats.values()].filter((c) => c.markReadOwed).map((c) => c.jid);
  for (const jid of out) setMarkOwed(jid, false);
  return out;
}

/** `jid` was just read here: tell our other devices, now or once we can. */
export function queueMarkRead(jid: string) {
  if (!settings.sendReadReceipts) return;
  setMarkOwed(jid, !session.connected);
  if (session.connected) void sendMarkRead(jid);
}

/** The "send read receipts" switch. Turning it off also drops what's queued. */
export function setReceiptsEnabled(on: boolean) {
  setSendReadReceipts(on);
  if (!on) {
    takeAll();
    takeMarks();
  }
}

/** Send everything owed. Called after a short debounce and on (re)connect. */
export function flushReceipts(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  running ??= send().finally(() => {
    running = null;
    // Queued during the send, or put back by a failure.
    if (session.connected && [...chats.values()].some((c) => c.receiptOutbox?.length)) schedule();
  });
  return running;
}

async function send() {
  if (!session.connected) return; // the next connect flushes
  const taken = takeAll();
  // While the saved chats load, unread messages may not be counted yet.
  const marks = session.hydrating ? [] : takeMarks();
  if (!taken.length && !marks.length) return;
  await persistChatsNow();

  let failed = false;
  for (const { jid, refs } of taken) {
    // One call per addressed chat and sender, as the protocol groups them.
    const groups = new Map<string, UnreadRef[]>();
    for (const r of refs) {
      const key = `${r.chat ?? jid}|${r.sender ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += MAX_IDS) {
        const part = group.slice(i, i + MAX_IDS);
        try {
          // Sends nothing if receipts were switched off since (see ipc.ts).
          await api.markReadMessages(
            part[0].chat ?? jid,
            part[0].sender ?? null,
            part.map((r) => r.id),
          );
        } catch (e) {
          console.error("send read receipts failed", e);
          if (!settings.sendReadReceipts) return;
          const key = currentChatKey(jid);
          setOutbox(key, [...part, ...(chats.get(key)?.receiptOutbox ?? [])]);
          failed = true;
        }
      }
    }
  }
  if (failed) schedule(RETRY_MS);
  for (const jid of marks) await sendMarkRead(jid, true);
}
