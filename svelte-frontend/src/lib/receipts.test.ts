// Unread counts and read receipts, end to end: the real event bridge, stores,
// outbox and IndexedDB layer, with only the Tauri boundary (invoke/listen)
// faked. `boot()` again without a fresh IndexedDB is an app restart.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageDto } from "./types";

const ME = "900@s.whatsapp.net";
const A = "100@s.whatsapp.net";
const A_LID = "555@lid";
const G = "g1@g.us";
const STATUS = "status@broadcast";

type Receipt = { jid: string; sender: string | null; ids: string[] };
/** Everything the "server" was told, across restarts. */
let receipts: Receipt[];
let chatReads: string[];
/** How far each of those said we had read; null for all of the chat. */
let readLimits: unknown[];
/** Makes mark_read_messages misbehave. */
let sendHook: (() => Promise<void>) | null;
/** Makes mark_read misbehave. */
let markHook: (() => Promise<void>) | null;
let online: boolean;
let focused: boolean;
let lidMap: Record<string, string>;

let listeners: Map<string, (e: unknown) => void>;
let app: {
  chats: typeof import("./stores/chats.svelte");
  msgs: typeof import("./stores/messages.svelte");
  read: typeof import("./stores/read.svelte");
  outbox: typeof import("./receipt-outbox");
  persist: typeof import("./persist");
  events: typeof import("./stores/events");
};

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (topic: string, fn: (e: unknown) => void) => {
    listeners.set(topic, fn);
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, a: Record<string, any> = {}) => {
    switch (cmd) {
      case "auth_status":
        return { loggedIn: true, connected: online, jid: ME, lid: null, registered: true, pushName: "Me" };
      case "list_newsletters":
      case "list_groups":
        return [];
      case "resolve_jid":
        return { pn: lidMap[a.jid] ?? null, lid: null };
      case "mark_read":
        if (!online) throw new Error("not connected");
        if (markHook) await markHook();
        chatReads.push(a.jid);
        readLimits.push(a.upTo);
        return;
      case "mark_read_messages":
        if (!online) throw new Error("not connected");
        if (sendHook) await sendHook();
        receipts.push({ jid: a.jid, sender: a.sender, ids: a.messageIds });
        return;
    }
    return null;
  },
}));

async function load() {
  vi.resetModules();
  listeners = new Map();
  app = {
    chats: await import("./stores/chats.svelte"),
    msgs: await import("./stores/messages.svelte"),
    read: await import("./stores/read.svelte"),
    outbox: await import("./receipt-outbox"),
    persist: await import("./persist"),
    events: await import("./stores/events"),
  };
}
async function boot() {
  await load();
  await app.events.startEventBridge();
  await settle();
}
const settle = () => new Promise((r) => setTimeout(r, 15));
/** Let queued receipts and writes go out without waiting for the debounces. */
async function sync() {
  await settle();
  await app.outbox.flushReceipts();
  await app.persist.flushPendingWrites();
  await app.persist.persistChatsNow();
}
async function restart() {
  await sync();
  await boot();
}

const emit = (topic: string, payload: unknown) =>
  listeners.get(topic)!({ payload: { sessionId: "default", kind: topic, payload } });

function msg(id: string, t: number, extra: Partial<MessageDto> = {}): MessageDto {
  return {
    id,
    chatJid: A,
    senderJid: A,
    fromMe: false,
    timestamp: t,
    pushName: null,
    text: id,
    kind: "text",
    thumbnail: null,
    media: null,
    quoted: null,
    ...extra,
  };
}
const receive = (...a: Parameters<typeof msg>) => emit("wa://message", msg(...a));
const history = (unread: number, messages: MessageDto[], jid = A) =>
  emit("wa://history", {
    chats: [{ jid, name: "A", lastMessage: null, timestamp: messages.at(-1)?.timestamp ?? 0, unread }],
    messages,
  });
const unread = (jid = A) => app.chats.chats.get(jid)?.unread;
const sentIds = () => receipts.flatMap((r) => r.ids);
/** Open a chat and reach the bottom of it. */
function readChat(jid = A) {
  app.chats.selectChat(jid);
  app.chats.chatUi.atBottom = true;
  app.read.markChatRead(jid);
}
function leaveChat() {
  app.chats.chatUi.activeJid = null;
  app.chats.chatUi.atBottom = false;
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  const ls = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => void ls.set(k, v),
    removeItem: (k: string) => void ls.delete(k),
  });
  vi.stubGlobal("document", { hasFocus: () => focused });
  receipts = [];
  chatReads = [];
  readLimits = [];
  sendHook = null;
  markHook = null;
  online = true;
  focused = true;
  lidMap = {};
  await boot();
});
afterEach(async () => {
  await sync();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("receipts are never repeated", () => {
  it("sends one per message, however often the chat is read", async () => {
    receive("a", 100);
    receive("b", 101);
    readChat();
    await sync();
    app.read.markSeen(A, ["a", "b"]);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
    expect(chatReads).toEqual([A]);
  });

  it("stays silent about old messages after a restart", async () => {
    receive("a", 100);
    readChat();
    await restart();
    app.read.markSeen(A, ["a"]);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a"]);
  });

  it("sends none for history that was already read", async () => {
    history(1, [msg("old1", 10), msg("old2", 20), msg("new", 30)]);
    app.read.markSeen(A, ["old1", "old2", "new"]);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["new"]);
  });

  it("doesn't repeat one seen on screen when the bottom is reached", async () => {
    receive("a", 100);
    receive("b", 101);
    app.read.markSeen(A, ["a"]);
    expect(unread()).toBe(2); // scrolling past doesn't lower the badge
    await sync();
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
    expect(unread()).toBe(0);
  });

  it("remembers across a restart which ones were seen", async () => {
    receive("a", 100);
    receive("b", 101);
    app.read.markSeen(A, ["a"]);
    await restart();
    expect(unread()).toBe(2);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
  });

  it("may lose but never repeats a receipt when the app quits mid-send", async () => {
    receive("a", 100);
    online = false;
    emit("wa://conn/state", {});
    await settle();
    readChat();
    await sync(); // the owed receipt is on disk
    online = true;
    await app.events.refreshStatus();
    let release = () => {};
    sendHook = () => new Promise((r) => (release = r));
    void app.outbox.flushReceipts();
    await settle();
    const old = release;
    sendHook = null;
    await boot(); // killed while the call was out
    await sync();
    expect(sentIds()).toEqual([]);
    old();
    await settle();
    expect(sentIds()).toEqual(["a"]);
  });

  it("handles a redelivery of read and unread messages", async () => {
    receive("a", 100);
    receive("a", 100);
    expect(unread()).toBe(1);
    readChat();
    leaveChat();
    for (let i = 0; i < 30; i++) receive("x" + i, 200 + i); // push "a" out of memory
    await sync();
    readChat();
    leaveChat();
    await sync();
    receipts = [];
    receive("a", 100);
    await settle();
    expect(unread()).toBe(0);
    readChat();
    await sync();
    expect(sentIds()).toEqual([]);
  });

  it("waits for saved chats before judging a message that beat them", async () => {
    receive("a", 100);
    readChat();
    await sync();
    await load();
    const started = app.events.startEventBridge();
    while (!listeners.has("wa://message")) await Promise.resolve();
    receive("a", 100); // redelivered during startup
    receive("b", 101); // really new
    await started;
    await settle();
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
  });
});

describe("receipts turned off", () => {
  it("sends nothing, and nothing later for what was read meanwhile", async () => {
    app.outbox.setReceiptsEnabled(false);
    receive("a", 100);
    receive("b", 101);
    app.read.markSeen(A, ["a"]);
    readChat();
    await sync();
    app.outbox.setReceiptsEnabled(true);
    await restart();
    app.read.markSeen(A, ["a", "b"]);
    readChat();
    await sync();
    expect(receipts).toEqual([]);
    expect(chatReads).toEqual([]);
    leaveChat();
    receive("c", 102);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["c"]);
  });

  it("forgets what was read while off, even if switched on right after", async () => {
    app.outbox.setReceiptsEnabled(false);
    receive("a", 100);
    readChat();
    app.outbox.setReceiptsEnabled(true);
    await sync();
    expect(receipts).toEqual([]);
  });

  it("drops receipts that were waiting to go out", async () => {
    receive("a", 100);
    readChat();
    app.outbox.setReceiptsEnabled(false);
    app.outbox.setReceiptsEnabled(true);
    await sync();
    expect(receipts).toEqual([]);
  });

  it("stops a send in progress", async () => {
    receive("a", 100);
    receive("g", 100, { chatJid: G, senderJid: "1@s.whatsapp.net" });
    readChat();
    readChat(G);
    sendHook = async () => app.outbox.setReceiptsEnabled(false);
    await sync();
    expect(receipts).toHaveLength(1);
  });
});

describe("offline", () => {
  it("keeps receipts through a restart and sends them once on reconnect", async () => {
    receive("a", 100);
    online = false;
    emit("wa://conn/state", {});
    await settle();
    readChat();
    await restart();
    expect(receipts).toEqual([]);
    online = true;
    emit("wa://conn/state", {});
    await vi.waitFor(() => expect(sentIds()).toEqual(["a"]), 400); // sooner than the debounce
    emit("wa://conn/state", {});
    await sync();
    expect(sentIds()).toEqual(["a"]);
  });

  it("puts a failed send back, without the part that went through", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    receive("a", 100);
    receive("g", 100, { chatJid: G, senderJid: "1@s.whatsapp.net" });
    readChat();
    readChat(G);
    let calls = 0;
    sendHook = async () => {
      if (++calls === 2) throw new Error("socket closed");
    };
    await sync();
    expect(sentIds()).toHaveLength(1);
    sendHook = null;
    await sync();
    expect(sentIds().sort()).toEqual(["a", "g"]);
  });

  it("splits large batches so each call is one stanza", async () => {
    for (let i = 0; i < 300; i++) receive("m" + i, 100 + i);
    readChat();
    await sync();
    expect(receipts.map((r) => r.ids.length)).toEqual([256, 44]);
    expect(new Set(sentIds()).size).toBe(300);
  });
});

describe("chats read while offline", () => {
  async function connection(up: boolean) {
    online = up;
    emit("wa://conn/state", {});
    await settle();
  }
  async function readOffline(jid = A) {
    receive("a", 100);
    await connection(false);
    readChat(jid);
  }
  const owed = (jid = A) => !!app.chats.chats.get(jid)?.markReadOwed;

  it("obeys the read-receipts switch, and drops what's owed when turned off", async () => {
    await readOffline();
    expect(owed()).toBe(true);
    app.outbox.setReceiptsEnabled(false);
    expect(owed()).toBe(false);
    receive("b", 101);
    readChat();
    expect(owed()).toBe(false); // nothing is owed while off
    app.outbox.setReceiptsEnabled(true);
    await connection(true);
    await sync();
    expect(chatReads).toEqual([]);
  });

  it("drops it, unsent, when the chat has unread messages again", async () => {
    await readOffline();
    leaveChat();
    receive("b", 101);
    await connection(true);
    await sync();
    expect(chatReads).toEqual([]);
    expect(owed()).toBe(false);
    readChat();
    await sync();
    expect(chatReads).toEqual([A]);
  });

  it("sends it once, after a restart", async () => {
    await readOffline();
    await restart();
    expect(chatReads).toEqual([]);
    await connection(true);
    await sync();
    await restart();
    expect(chatReads).toEqual([A]);
  });

  it("keeps it owed when the call fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    markHook = async () => {
      throw new Error("socket closed");
    };
    receive("a", 100);
    readChat();
    await settle();
    expect(owed()).toBe(true);
    await sync(); // fails again
    expect(owed()).toBe(true);
    markHook = null;
    await sync();
    await sync();
    expect(chatReads).toEqual([A]);
  });

  it("uses the chat's current key after a LID chat is merged", async () => {
    receive("l", 100, { chatJid: A_LID, senderJid: A_LID });
    await connection(false);
    readChat(A_LID);
    app.chats.mergeChats(A_LID, A);
    await connection(true);
    await sync();
    expect(chatReads).toEqual([A]);
  });

  it("says how far we had read only when it is sent late", async () => {
    await readOffline();
    await connection(true);
    await sync();
    receive("b", 101);
    readChat();
    await sync();
    expect(readLimits).toEqual([
      { time: 100, messageId: "a", fromMe: false, participant: null },
      null,
    ]);
  });

  it("ignores a chat that was deleted meanwhile", async () => {
    await readOffline();
    app.chats.chats.delete(A);
    await connection(true);
    await sync();
    expect(chatReads).toEqual([]);
    expect(app.chats.chats.has(A)).toBe(false);
  });

  it("leaves receipts as they were", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    markHook = async () => {
      throw new Error("socket closed");
    };
    receive("a", 100);
    readChat();
    await sync();
    receive("b", 101); // read on arrival
    await vi.waitFor(() => expect(sentIds()).toEqual(["a", "b"]), 2000); // not held back
    markHook = null;
  });
});

describe("who gets a receipt", () => {
  it("leaves out messages this device couldn't show, even once out of memory", async () => {
    receive("u", 100, { kind: "undecryptable", text: null });
    for (let i = 0; i < 40; i++) receive("m" + i, 101 + i);
    app.read.markSeen(A, ["u"]);
    readChat();
    await sync();
    expect(unread()).toBe(0);
    expect(sentIds()).toHaveLength(40);
    expect(sentIds()).not.toContain("u");
  });

  it("covers such a message once it can be read", async () => {
    receive("u", 100, { kind: "undecryptable", text: null });
    app.read.markSeen(A, ["u"]);
    receive("u", 100);
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["u"]);
  });

  it("covers messages that were jumped past", async () => {
    for (let i = 0; i < 60; i++) receive("m" + i, 100 + i);
    app.read.markSeen(A, ["m58", "m59"]);
    readChat();
    await sync();
    expect(new Set(sentIds()).size).toBe(60);
    expect(sentIds()).toHaveLength(60);
  });

  it("names the sender in groups", async () => {
    receive("a", 100, { chatJid: G, senderJid: "1@s.whatsapp.net" });
    receive("b", 101, { chatJid: G, senderJid: "2@s.whatsapp.net" });
    receive("c", 102, { chatJid: G, senderJid: "1@s.whatsapp.net" });
    readChat(G);
    await sync();
    expect(receipts).toEqual([
      { jid: G, sender: "1@s.whatsapp.net", ids: ["a", "c"] },
      { jid: G, sender: "2@s.whatsapp.net", ids: ["b"] },
    ]);
  });

  it("tells a status author only about statuses actually seen", async () => {
    receive("s1", 100, { chatJid: STATUS, senderJid: "1@s.whatsapp.net" });
    receive("s2", 101, { chatJid: STATUS, senderJid: "1@s.whatsapp.net" });
    app.read.markSeen(STATUS, ["s2"]);
    readChat(STATUS);
    await sync();
    expect(receipts).toEqual([{ jid: STATUS, sender: "1@s.whatsapp.net", ids: ["s2"] }]);
    expect(unread(STATUS)).toBe(0);
  });

  it("uses the address a message came from after a LID chat is merged", async () => {
    receive("l", 100, { chatJid: A_LID, senderJid: A_LID });
    receive("p", 101);
    await settle();
    expect(unread()).toBe(1);
    lidMap[A_LID] = A;
    receive("l2", 102, { chatJid: A_LID, senderJid: A_LID });
    await settle();
    expect(app.chats.chats.has(A_LID)).toBe(false);
    expect(unread()).toBe(3);
    readChat();
    await sync();
    expect(receipts).toEqual([
      { jid: A_LID, sender: null, ids: ["l", "l2"] },
      { jid: A, sender: null, ids: ["p"] },
    ]);
  });
});

describe("late messages", () => {
  it("counts and acknowledges one that surfaces behind the cutoff", async () => {
    receive("a", 100);
    receive("c", 102);
    readChat();
    leaveChat();
    await sync();
    receive("b", 101); // decrypted on retry, original time
    await settle();
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "c", "b"]);
  });

  it("keeps same-second messages apart", async () => {
    receive("a", 100);
    readChat();
    leaveChat();
    receive("b", 100);
    await settle();
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
  });
});

describe("watching the chat", () => {
  it("reads on arrival without the badge ever rising", async () => {
    receive("a", 100);
    readChat();
    receive("b", 101);
    expect(unread()).toBe(0);
    await sync();
    expect(sentIds()).toEqual(["a", "b"]);
    expect(chatReads).toEqual([A, A]);
  });

  it("doesn't count as reading when the window is in the background", async () => {
    receive("a", 100);
    readChat();
    focused = false;
    receive("b", 101);
    expect(unread()).toBe(1);
    await sync();
    expect(sentIds()).toEqual(["a"]);
  });
});

describe("reading on the phone", () => {
  it("clears by message id, though a 1:1 receipt is addressed from ourselves", async () => {
    receive("a", 100);
    receive("b", 101);
    receive("c", 102);
    emit("wa://receipt", { chatJid: ME, senderJid: ME, messageIds: ["b"], status: "read", timestamp: 103 });
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["c"]); // the phone already answered for a and b
  });

  it("clears on a reply from the phone", async () => {
    receive("a", 100);
    receive("mine", 101, { fromMe: true, senderJid: ME });
    receive("b", 102);
    expect(unread()).toBe(1);
  });

  it("isn't triggered by the echo of our own send", async () => {
    receive("a", 100);
    app.msgs.addOptimistic(A, "hi");
    receive("real", 101, { fromMe: true, senderJid: ME, text: "hi" });
    expect(unread()).toBe(1);
  });

  it("clears up to the time the chat was marked read", async () => {
    receive("a", 100);
    receive("b", 105);
    emit("wa://chat/read", { jid: A, upTo: 100 });
    expect(unread()).toBe(1);
    emit("wa://chat/read", { jid: A, upTo: 105 });
    expect(unread()).toBe(0);
    await sync();
    expect(receipts).toEqual([]);
  });

  it("leaves the count alone when someone reads a message of ours", async () => {
    receive("a", 100);
    receive("mine", 99, { fromMe: true, senderJid: ME });
    emit("wa://receipt", { chatJid: A, senderJid: A, messageIds: ["mine"], status: "read", timestamp: 101 });
    expect(unread()).toBe(1);
    expect(app.msgs.messagesFor(A).find((m) => m.id === "mine")?.status).toBe("read");
  });
});

describe("other changes to a chat", () => {
  it("drops a message deleted for me", async () => {
    receive("a", 100);
    receive("b", 101);
    emit("wa://message/delete-for-me", { chatJid: A, messageId: "a" });
    expect(unread()).toBe(1);
  });

  it("keeps unread state through previews, flags, names and drafts", async () => {
    receive("a", 100);
    app.chats.touchChat(A, "x", 101);
    app.chats.setChatFlag(A, "pinned", true);
    app.chats.setChatName(A, "Name");
    app.chats.setDraft(A, "draft");
    history(0, []);
    expect(unread()).toBe(1);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["a"]);
  });
});

describe("upgrading from the previous version", () => {
  async function seedOld(count: number, messages: MessageDto[]) {
    globalThis.indexedDB = new IDBFactory();
    await load();
    app.persist.enablePersistence();
    for (const m of messages) app.persist.persistMessage({ ...m, unread: true } as MessageDto);
    app.chats.chats.set(A, {
      jid: A, name: "A", lastMessage: null, timestamp: messages.at(-1)!.timestamp, unread: count,
    });
    await app.persist.flushPendingWrites();
    await app.persist.persistChatsNow();
    await app.persist.setAccount(ME);
    await boot();
  }

  it("sends nothing for messages read before the upgrade", async () => {
    await seedOld(0, [msg("a", 1), msg("b", 2)]);
    app.read.markSeen(A, ["a", "b"]);
    readChat();
    await sync();
    expect(receipts).toEqual([]);
  });

  it("carries over what's unread, correcting an inflated count", async () => {
    await seedOld(4, [msg("a", 1), msg("me", 2, { fromMe: true }), msg("b", 3), msg("c", 4)]);
    expect(unread()).toBe(2);
    readChat();
    await sync();
    expect(sentIds()).toEqual(["b", "c"]);
  });
});
