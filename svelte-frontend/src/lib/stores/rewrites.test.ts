// Edits and deletes from other people, through the real event bridge and
// stores: only the author may edit; the author or a group admin may delete.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageDto, MessageUpdateDto } from "../types";

const ANN = "100@s.whatsapp.net";
const ANN_LID = "555@lid";
const BOB = "200@s.whatsapp.net";
const G = "g1@g.us";

let listeners: Map<string, (e: unknown) => void>;
let lids: Record<string, string>;
let msgs: typeof import("./messages.svelte");
let persist: typeof import("../persist");

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (topic: string, fn: (e: unknown) => void) => {
    listeners.set(topic, fn);
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, a: Record<string, string> = {}) => {
    if (cmd === "auth_status") {
      return { loggedIn: true, connected: true, jid: "900@s.whatsapp.net", lid: null, registered: true, pushName: null };
    }
    if (cmd === "list_newsletters" || cmd === "list_groups") return [];
    if (cmd === "resolve_jid") {
      const lid = a.jid.endsWith("@lid") ? a.jid : Object.keys(lids).find((l) => lids[l] === a.jid);
      return lid && lids[lid] ? { pn: lids[lid], lid } : { pn: null, lid: null };
    }
    return null;
  },
}));

const settle = () => new Promise((r) => setTimeout(r, 30));
const emit = (topic: string, payload: unknown) =>
  listeners.get(topic)!({ payload: { sessionId: "default", kind: topic, payload } });

function receive(extra: Partial<MessageDto> = {}) {
  emit("wa://message", {
    id: "m", chatJid: G, senderJid: ANN, fromMe: false, timestamp: 100, pushName: null,
    text: "original", kind: "text", thumbnail: null, media: null, quoted: null, ...extra,
  });
}
async function update(extra: Partial<MessageUpdateDto>) {
  emit("wa://message/update", {
    chatJid: G, targetId: "m", kind: "edit", text: "changed", senderJid: ANN,
    senderAltJid: null, fromMe: false, byAdmin: false, timestamp: 200, ...extra,
  });
  await settle();
}
const revoke = (extra: Partial<MessageUpdateDto>) => update({ kind: "revoke", text: null, ...extra });
const shown = (jid = G) => msgs.messagesFor(jid).find((m) => m.id === "m");

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lids = {};
  listeners = new Map();
  vi.resetModules();
  msgs = await import("./messages.svelte");
  persist = await import("../persist");
  await (await import("./events")).startEventBridge();
  await settle();
});

describe("someone else's group message", () => {
  it("can't be edited or deleted by another member", async () => {
    receive();
    await update({ senderJid: BOB });
    await revoke({ senderJid: BOB });
    expect(shown()).toMatchObject({ text: "original" });
    expect(shown()?.deleted).toBeFalsy();
  });

  it("can be deleted, but not edited, by an admin", async () => {
    receive();
    await update({ senderJid: BOB, byAdmin: true });
    expect(shown()?.text).toBe("original");
    await revoke({ senderJid: BOB, byAdmin: true });
    expect(shown()).toMatchObject({ deleted: true, text: null, senderJid: ANN });
  });

  it("is protected when it is only in the saved history", async () => {
    receive();
    for (let i = 0; i < 30; i++) receive({ id: `later${i}`, timestamp: 101 + i });
    await persist.flushPendingWrites();
    expect(shown()).toBeUndefined();
    await revoke({ senderJid: BOB });
    await update({ senderJid: BOB });
    expect(await persist.getPersistedMessage(G, "m")).toMatchObject({ text: "original" });
    expect(shown()).toBeUndefined(); // no tombstone either
    await update({});
    expect((await persist.getPersistedMessage(G, "m"))?.text).toBe("changed");
  });
});

describe("the author", () => {
  it("can edit, then delete, from any of their devices", async () => {
    receive();
    await update({ senderJid: "100:7@s.whatsapp.net" });
    expect(shown()).toMatchObject({ text: "changed", editedAt: 200 });
    await revoke({});
    expect(shown()?.deleted).toBe(true);
  });

  it("is recognised by the other address on the event", async () => {
    receive({ senderJid: ANN_LID });
    await update({ senderJid: ANN, senderAltJid: ANN_LID });
    expect(shown()?.text).toBe("changed");
  });

  it("is recognised through the saved address mapping, either way round", async () => {
    for (const [wrote, edits] of [[ANN_LID, ANN], [ANN, ANN_LID]]) {
      lids = {};
      receive({ id: wrote, senderJid: wrote });
      await settle();
      lids = { [ANN_LID]: ANN };
      await update({ targetId: wrote, senderJid: edits });
      expect(msgs.messagesFor(G).find((m) => m.id === wrote)?.text).toBe("changed");
    }
  });
});

describe("our own messages and direct chats", () => {
  it("only our own devices may change what we wrote", async () => {
    receive({ chatJid: ANN, senderJid: "900@s.whatsapp.net", fromMe: true });
    await update({ chatJid: ANN });
    await revoke({ chatJid: ANN });
    expect(shown(ANN)).toMatchObject({ text: "original" });
    await update({ chatJid: ANN, senderJid: "900:3@s.whatsapp.net", fromMe: true });
    expect(shown(ANN)?.text).toBe("changed");
  });

  it("the other person may change their own message", async () => {
    receive({ chatJid: ANN });
    await update({ chatJid: ANN, senderJid: ANN_LID });
    expect(shown(ANN)?.text).toBe("changed");
  });
});

it("applies an edit and the delete that follows it in order", async () => {
  receive();
  void update({});
  await revoke({});
  expect(shown()).toMatchObject({ deleted: true, text: null });
});
