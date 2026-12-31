// Placeholders and the real messages that recover them, reactions from our own
// devices, calls, pairing failures and sent attachments, through the real event
// bridge and stores.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaDto, MessageDto } from "../types";

const ME = "900@s.whatsapp.net";
const ME_LID = "999@lid";
const ANN = "100@s.whatsapp.net";
const ANN_LID = "555@lid";
const G = "g1@g.us";

let listeners: Map<string, (e: unknown) => void>;
let msgs: typeof import("./messages.svelte");
let chats: typeof import("./chats.svelte");
let read: typeof import("./read.svelte");
let persist: typeof import("../persist");
let session: typeof import("./session.svelte");
let toasts: typeof import("./toast.svelte");
let contacts: typeof import("./contacts.svelte");
let events: typeof import("./events");

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (topic: string, fn: (e: unknown) => void) => {
    listeners.set(topic, fn);
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string) => {
    if (cmd === "auth_status") {
      return { loggedIn: true, connected: true, jid: ME, lid: ME_LID, registered: true, pushName: null };
    }
    if (cmd === "list_newsletters" || cmd === "list_groups") return [];
    if (cmd === "resolve_jid") return { pn: null, lid: null };
    return null;
  },
}));

const settle = () => new Promise((r) => setTimeout(r, 30));
async function emit(topic: string, payload: unknown) {
  listeners.get(topic)!({ payload: { sessionId: "default", kind: topic, payload } });
  await settle();
}
const message = (extra: Partial<MessageDto> = {}): MessageDto => ({
  id: "m", chatJid: G, senderJid: ANN, fromMe: false, timestamp: 100, pushName: null,
  text: "secret", kind: "text", thumbnail: null, media: null, quoted: null, ...extra,
});
const waiting = (extra: Partial<MessageDto> = {}) =>
  message({ kind: "undecryptable", text: null, ...extra });
const receive = (m: MessageDto) => emit("wa://message", m);
const sync = (...messages: MessageDto[]) => emit("wa://history", { chats: [], messages });
/** Enough newer messages to push `m` out of memory. */
const bury = () =>
  sync(...Array.from({ length: 30 }, (_, i) => message({ id: `later${i}`, timestamp: 101 + i, fromMe: true })));
const shown = (jid = G) => msgs.messagesFor(jid).find((m) => m.id === "m");
const saved = async (jid = G) => {
  await persist.flushPendingWrites();
  return persist.getPersistedMessage(jid, "m");
};
const unread = () => chats.chats.get(G)?.unread;

/** Load the app afresh; the saved history survives. */
async function start() {
  listeners = new Map();
  vi.resetModules();
  msgs = await import("./messages.svelte");
  chats = await import("./chats.svelte");
  read = await import("./read.svelte");
  persist = await import("../persist");
  session = await import("./session.svelte");
  toasts = await import("./toast.svelte");
  contacts = await import("./contacts.svelte");
  events = await import("./events");
  await events.startEventBridge();
  await settle();
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await start();
});

describe("the real message behind a placeholder", () => {
  it("replaces it on screen and in the history, in its place, counted once", async () => {
    await receive(waiting());
    expect(unread()).toBe(1);
    await emit("wa://message/update", {
      chatJid: G, targetId: "m", kind: "reaction", text: "👍", senderJid: ANN,
      senderAltJid: null, fromMe: false, byAdmin: false, timestamp: 101,
    });
    await receive(message({ timestamp: 500 }));
    const real = { kind: "text", text: "secret", timestamp: 100, reactions: { [ANN]: "👍" } };
    expect(shown()).toMatchObject(real);
    expect(msgs.messagesFor(G)).toHaveLength(1);
    expect(await saved()).toMatchObject(real);
    expect(unread()).toBe(1);
  });

  it("is not counted again once the placeholder was read", async () => {
    await receive(waiting());
    read.markChatRead(G);
    await receive(message());
    expect(unread()).toBe(0);
  });

  for (const [when, seen] of [["still unread", false], ["already read", true]] as const) {
    it(`replaces one only in the saved history, ${when}`, async () => {
      await receive(waiting());
      if (seen) read.markChatRead(G);
      await bury();
      await persist.flushPendingWrites();
      expect(shown()).toBeUndefined();
      const before = unread();
      await receive(message());
      expect(await saved()).toMatchObject({ kind: "text", text: "secret" });
      expect(unread()).toBe(before);
      expect(shown()).toBeUndefined(); // still older than the resident tail
    });
  }

  it("replaces one whose write is still queued", async () => {
    await receive(waiting());
    await bury();
    await receive(message());
    expect(await saved()).toMatchObject({ kind: "text", timestamp: 100 });
  });

  it("replaces a saved one when paged back in after a restart", async () => {
    await receive(waiting());
    await bury();
    await persist.flushPendingWrites();
    await new Promise((r) => setTimeout(r, 700)); // the chat rows are saved after a delay
    await start();
    await receive(message());
    await persist.flushPendingWrites();
    await msgs.loadUntil(G, "m");
    expect(shown()).toMatchObject({ kind: "text", text: "secret", timestamp: 100 });
  });

  it("is not lost to a receipt that patches the saved placeholder first", async () => {
    await receive(waiting({ fromMe: true }));
    await bury();
    await persist.flushPendingWrites();
    await receive(message({ fromMe: true }));
    msgs.applyReceipt(G, ["m"], "read");
    await settle();
    expect(await saved()).toMatchObject({ kind: "text", status: "read" });
  });

  it("arrives through history sync too, resident or not", async () => {
    await sync(waiting());
    await sync(message());
    expect(shown()).toMatchObject({ kind: "text" });
    expect(await saved()).toMatchObject({ kind: "text" });

    await receive(waiting({ id: "n", timestamp: 90 }));
    await bury();
    await persist.flushPendingWrites();
    await sync(message({ id: "n", timestamp: 90 }));
    await persist.flushPendingWrites();
    expect(await persist.getPersistedMessage(G, "n")).toMatchObject({ kind: "text" });
  });

  it("takes the place of a placeholder under the sender's other chat key", async () => {
    await receive(waiting({ chatJid: ANN_LID, senderJid: ANN_LID }));
    await receive(message({ chatJid: ANN }));
    (await import("./lid")).learnLidMapping(ANN_LID, ANN);
    await settle();
    expect(shown(ANN)).toMatchObject({ kind: "text" });
    expect(await saved(ANN)).toMatchObject({ kind: "text" });
  });

  it("can turn out to be view-once", async () => {
    await receive(waiting());
    await receive(waiting({ kind: "view_once" }));
    expect(shown()?.kind).toBe("view_once");
    await receive(waiting());
    expect(shown()?.kind).toBe("view_once");
  });
});

describe("a placeholder", () => {
  it("never replaces a real message", async () => {
    await receive(message());
    await receive(waiting());
    await sync(waiting());
    expect(shown()).toMatchObject({ kind: "text", text: "secret" });

    await bury();
    await persist.flushPendingWrites();
    await sync(waiting());
    expect(await saved()).toMatchObject({ kind: "text" });
    await msgs.loadUntil(G, "m");
    expect(shown()).toMatchObject({ kind: "text" });
  });

  it("that was deleted stays deleted", async () => {
    await receive(waiting());
    msgs.applyRevoke(G, "m");
    await receive(message());
    expect(shown()).toMatchObject({ deleted: true, text: null });
  });

  it("can't be replied to, edited or reacted to", async () => {
    await receive(waiting({ fromMe: true }));
    const m = shown()!;
    expect([msgs.canReply(m), msgs.canEdit(m), msgs.canReact(m)]).toEqual([false, false, false]);
  });
});

it("a status can be reacted to, but not replied to or edited", async () => {
  await receive(message({ chatJid: "status@broadcast", fromMe: true }));
  const m = shown("status@broadcast")!;
  expect([msgs.canReply(m), msgs.canEdit(m), msgs.canReact(m)]).toEqual([false, false, true]);
});

describe("a reaction from another device", () => {
  const react = (extra: Record<string, unknown>) =>
    emit("wa://message/update", {
      chatJid: G, targetId: "m", kind: "reaction", text: "👍", senderJid: null,
      senderAltJid: null, fromMe: false, byAdmin: false, timestamp: 200, ...extra,
    });

  it("of mine is stored under my phone number", async () => {
    await receive(message());
    await react({ senderJid: "999:3@lid" });
    expect(shown()?.reactions).toEqual({ [ME]: "👍" });
  });

  it("uses the other address on the event when the LID isn't mapped", async () => {
    await receive(message());
    await react({ senderJid: "555:3@lid", senderAltJid: "100:3@s.whatsapp.net" });
    expect(shown()?.reactions).toEqual({ [ANN]: "👍" });
  });

  it("and a message from a linked device use the mapped number", async () => {
    await receive(message({ senderJid: "999:3@lid" }));
    expect(shown()).toMatchObject({ senderJid: ME, wireSenderJid: "999:3@lid" });
  });
});

it("announces each call once, naming the caller as best it can", async () => {
  const call = (callId: string, extra: Record<string, unknown> = {}) =>
    emit("wa://call", { callId, from: ANN, fromName: "Annie", video: true, group: false, ...extra });
  const texts = () => toasts.toasts.map((t) => t.text);
  await call("c1");
  toasts.toasts.length = 0;
  await call("c1");
  expect(texts()).toEqual([]);
  contacts.setName(ANN, "Ann");
  await call("c2", { from: "100:2@s.whatsapp.net" });
  await call("c3", { group: true });
  await call("c4", { from: "919876543210@s.whatsapp.net", fromName: null, video: false });
  expect(texts()).toEqual([
    "Incoming video call from Ann. Answer it on your phone.",
    "Incoming group call from Ann. Answer it on your phone.",
    "Incoming voice call from +91 98765 43210. Answer it on your phone.",
  ]);
});

it("remembers a failed pairing until paired or reset", async () => {
  const fail = () => emit("wa://auth/pair-error", { error: "nope" });
  await fail();
  expect(session.session.pairError).toBe(true);
  await emit("wa://auth/paired", null);
  expect(session.session.pairError).toBe(false);
  await fail();
  await events.resetAll();
  expect(session.session.pairError).toBe(false);
});

describe("a sent attachment", () => {
  const media = { kind: "document", fileName: "a.pdf", descriptor: {} } as MediaDto;

  it("keeps its media, with the real caption instead of the label", async () => {
    const tmp = msgs.addOptimisticMedia(ANN, "document", "📄 a.pdf", null);
    msgs.confirmOptimistic(ANN, tmp, "m", media, null);
    expect(shown(ANN)).toMatchObject({ media, text: null, status: "sent" });
    expect(await saved(ANN)).toMatchObject({ media, text: null });
  });

  it("keeps the label when the backend returns no media", () => {
    const tmp = msgs.addOptimisticMedia(ANN, "document", "📄 a.pdf", null);
    msgs.confirmOptimistic(ANN, tmp, "m", null, null);
    expect(shown(ANN)).toMatchObject({ media: null, text: "📄 a.pdf" });
  });
});

describe("copies of one thing under two addresses", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const react = (text: string, extra = {}) =>
    emit("wa://message/update", {
      chatJid: G, targetId: "m", kind: "reaction", text, senderJid: "555:7@lid", senderAltJid: null,
      fromMe: false, byAdmin: false, timestamp: 101, ...extra,
    });

  it("a reaction saved under the LID by an older build can be removed", async () => {
    await receive(message());
    msgs.applyReaction(G, "m", "555@lid", "👍");
    await react("", { senderAltJid: ANN });
    expect(shown()!.reactions).toEqual({});
  });

  it("my own reaction saved under my LID can be removed", async () => {
    await receive(message());
    msgs.applyReaction(G, "m", "999@lid", "👍");
    await react("", { fromMe: true, senderJid: "999:7@lid" });
    expect(shown()!.reactions).toEqual({});
  });

  it("a message of mine keeps its ticks when it is recovered", async () => {
    await receive(waiting({ fromMe: true, senderJid: ME }));
    await emit("wa://receipt", { chatJid: G, senderJid: ANN, messageIds: ["m"], status: "read", timestamp: 102 });
    expect(shown()!.status).toBe("read");
    await receive(message({ fromMe: true, senderJid: ME }));
    expect(shown()!.status).toBe("read");
  });

  it("a deleted placeholder stays deleted when its chat is re-keyed", async () => {
    await receive(waiting({ chatJid: ANN, senderJid: ANN }));
    msgs.applyRevoke(ANN, "m");
    await persist.flushPendingWrites();
    await receive(message({ chatJid: ANN_LID, senderJid: ANN_LID }));
    await persist.flushPendingWrites();
    const lid = await import("./lid");
    lid.learnLidMapping(ANN_LID, ANN);
    await sleep(50);
    expect(shown(ANN)!.deleted).toBe(true);
    expect((await saved(ANN))!.deleted).toBe(true);
  });

  it("a queued change survives a placeholder under the other chat key", async () => {
    await receive(message({ chatJid: ANN, senderJid: ANN }));
    await persist.flushPendingWrites();
    msgs.applyReaction(ANN, "m", ANN, "👍");
    await receive(waiting({ chatJid: ANN_LID, senderJid: ANN_LID }));
    const lid = await import("./lid");
    lid.learnLidMapping(ANN_LID, ANN);
    await sleep(50);
    expect((await saved(ANN))!.reactions).toEqual({ [ANN]: "👍" });
  });
});
