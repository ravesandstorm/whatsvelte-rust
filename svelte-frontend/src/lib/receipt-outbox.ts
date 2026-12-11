// Sends the read receipts we owe, each at most once.
//
// Owed receipts sit in the chat row (`receiptOutbox`), so they survive being
// offline or a restart. A batch is taken out, and that removal saved, *before*
// it is sent: quitting mid-send can lose a receipt but never repeat one. Only a
// send the backend reports as failed goes back in the outbox.

import { api } from "./ipc";
import { persistChatsNow, schedulePersistChats } from "./persist";
import type { UnreadRef } from "./read-state";
import { chats, currentChatKey } from "./stores/chats.svelte";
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

/** The "send read receipts" switch. Turning it off also drops what's queued. */
export function setReceiptsEnabled(on: boolean) {
  setSendReadReceipts(on);
  if (!on) takeAll();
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
  if (!taken.length) return;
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
}
