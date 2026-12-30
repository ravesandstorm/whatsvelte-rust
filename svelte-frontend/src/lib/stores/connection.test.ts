// What the UI does with the backend's news about the connection, refused
// messages and group names, through the real event bridge and stores.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupNameDto, MessageDto } from "../types";

const ANN = "100@s.whatsapp.net";
const G = "g1@g.us";
const STATUS = "status@broadcast";

let listeners: Map<string, (e: unknown) => void>;
let connected: boolean;
let ended: string | null;
let groups: GroupNameDto[] | Error;
let groupCalls: number;
let msgs: typeof import("./messages.svelte");
let chats: typeof import("./chats.svelte");
let persist: typeof import("../persist");
let session: typeof import("./session.svelte");
let toasts: typeof import("./toast.svelte");

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (topic: string, fn: (e: unknown) => void) => {
    listeners.set(topic, fn);
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string) => {
    if (cmd === "auth_status") {
      return { loggedIn: true, connected, jid: "900@s.whatsapp.net", lid: null, registered: true, pushName: null, ended };
    }
    if (cmd === "list_newsletters") return [];
    if (cmd === "list_groups") {
      groupCalls++;
      if (groups instanceof Error) throw groups;
      return groups;
    }
    if (cmd === "resolve_jid") return { pn: null, lid: null };
    return null;
  },
}));

const settle = () => new Promise((r) => setTimeout(r, 30));
async function emit(topic: string, payload: unknown) {
  listeners.get(topic)!({ payload: { sessionId: "default", kind: topic, payload } });
  await settle();
}
let seq = 0;
const receive = (extra: Partial<MessageDto> = {}) =>
  emit("wa://message", {
    id: `m${++seq}`, chatJid: G, senderJid: ANN, fromMe: false, timestamp: 100 + seq, pushName: "Ann",
    text: "hi", kind: "text", thumbnail: null, media: null, quoted: null, ...extra,
  });
const title = (jid: string) => session.chatTitle(jid, chats.chats.get(jid)?.name ?? contact(jid));
let contact: (jid: string) => string | null | undefined;

/** Load the app afresh; saved chats and names survive. */
async function start() {
  listeners = new Map();
  vi.resetModules();
  msgs = await import("./messages.svelte");
  chats = await import("./chats.svelte");
  persist = await import("../persist");
  session = await import("./session.svelte");
  toasts = await import("./toast.svelte");
  const contacts = await import("./contacts.svelte");
  contact = (jid) => contacts.contactFor(jid)?.name;
  await (await import("./events")).startEventBridge();
  await settle();
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
    removeItem: (k: string) => saved.delete(k),
  });
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  connected = true;
  ended = null;
  groups = [{ jid: G, name: "Family" }];
  groupCalls = 0;
  await start();
});

describe("a connection that ended for good", () => {
  it("is known, and no longer counts as connected", async () => {
    await emit("wa://conn/ended", { reason: "banned" });
    expect(session.session).toMatchObject({ ended: "banned", connected: false });
  });

  it("is noticed when it happened before the UI was listening", async () => {
    connected = false;
    ended = "outdated";
    await start();
    expect(session.session.ended).toBe("outdated");
  });
});

describe("a message the server refuses", () => {
  const status = (id: string) => msgs.messagesFor(ANN).find((m) => m.id === id)?.status;
  const refuse = (id: string) => emit("wa://message/refused", { messageId: id, code: "463" });

  it("is marked failed, on screen and in the saved history", async () => {
    msgs.confirmOptimistic(ANN, msgs.addOptimistic(ANN, "hello"), "S1");
    expect(status("S1")).toBe("sent");
    await refuse("S1");
    expect(status("S1")).toBe("failed");
    expect(toasts.toasts).toHaveLength(1);
    await persist.flushPendingWrites();
    expect((await persist.getPersistedMessage(ANN, "S1"))?.status).toBe("failed");
  });

  it("is marked failed when the refusal beats the send call", async () => {
    const tmp = msgs.addOptimistic(ANN, "hello");
    await refuse("S2");
    msgs.confirmOptimistic(ANN, tmp, "S2");
    expect(status("S2")).toBe("failed");
    expect(toasts.toasts).toHaveLength(1);
  });

  it("stays delivered once it reached someone", async () => {
    msgs.confirmOptimistic(ANN, msgs.addOptimistic(ANN, "hello"), "S3");
    msgs.applyReceipt(ANN, ["S3"], "delivered");
    await refuse("S3");
    expect(status("S3")).toBe("delivered");
    expect(toasts.toasts).toHaveLength(0);
  });
});

describe("names", () => {
  it("never come from whoever wrote first in a group or the status feed", async () => {
    // Not G: its real name may already have been saved by the first start.
    await receive({ chatJid: "g9@g.us" });
    await receive({ chatJid: STATUS });
    expect(title("g9@g.us")).toBe("g9");
    expect(title(STATUS)).toBe("Status");
    await receive({ chatJid: ANN });
    expect(title(ANN)).toBe("Ann");
  });

  it("of a group come from the server, for later messages too", async () => {
    await receive();
    expect(title(G)).toBe("Family");
    expect(groupCalls).toBe(1);
  });

  it("saved wrongly by an older build are repaired on the next start", async () => {
    await receive();
    chats.renameChat(G, "Ann");
    await persist.flushPendingWrites();
    await new Promise((r) => setTimeout(r, 700)); // the chat rows are saved after a delay
    groupCalls = 0;
    await start();
    expect(chats.chats.get(G)?.name).toBe("Family");
    expect(groupCalls).toBe(1);
  });

  it("follow a rename", async () => {
    await receive();
    await emit("wa://group/name", { jid: G, name: "Family 2" });
    expect(title(G)).toBe("Family 2");
  });

  it("of a group joined later are looked up once", async () => {
    groups = [{ jid: G, name: "Family" }, { jid: "g2@g.us", name: "Work" }];
    await receive({ chatJid: "g2@g.us" });
    expect(title("g2@g.us")).toBe("Work");
    await receive({ chatJid: "g3@g.us" });
    await receive({ chatJid: "g3@g.us" });
    expect(groupCalls).toBe(3); // at start, for g2, for g3
  });

  it("are fetched again on reconnect if that failed", async () => {
    groups = new Error("offline");
    await start();
    groups = [{ jid: G, name: "Family" }];
    await emit("wa://conn/state", { Connected: null });
    await receive();
    expect(title(G)).toBe("Family");
  });
});
