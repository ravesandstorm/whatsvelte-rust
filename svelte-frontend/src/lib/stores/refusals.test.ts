// Edits, reactions and deletes-for-everyone that fail, or that the server
// refuses after accepting the call, are undone without touching anything else.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SendResultDto } from "../types";
import type { Change } from "./refusals";

const ANN = "100@s.whatsapp.net";
const ANN_LID = "555@lid";
const BOB = "200@s.whatsapp.net";
const ME = "900@s.whatsapp.net";

let msgs: typeof import("./messages.svelte");
let refusals: typeof import("./refusals");
let chats: typeof import("./chats.svelte");
let persist: typeof import("../persist");
let toasts: typeof import("./toast.svelte");

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  msgs = await import("./messages.svelte");
  refusals = await import("./refusals");
  chats = await import("./chats.svelte");
  persist = await import("../persist");
  toasts = await import("./toast.svelte");
});

function add(extra: Record<string, unknown> = {}, jid = ANN) {
  msgs.addHistoryMessages([
    {
      id: "m", chatJid: jid, senderJid: ME, fromMe: true, timestamp: 100, pushName: null,
      text: "a", kind: "text", thumbnail: "THUMB", media: null, quoted: null, ...extra,
    },
  ]);
}
const shown = (jid = ANN) => msgs.messagesFor(jid).find((m) => m.id === "m")!;
const toastTexts = () => toasts.toasts.map((t) => t.text);
const result = (messageId: string): SendResultDto => ({ sessionId: "default", messageId, to: ANN });

const edit = (text: string, editedAt = 200): Change => ({ kind: "edit", text, editedAt });
const react = (emoji: string): Change => ({ kind: "reaction", reactor: ME, emoji });
const revoke: Change = { kind: "revoke" };
/** An action whose call succeeded under send id `id`. */
const act = (id: string, change: Change, jid = ANN) =>
  refusals.sendAction(shown(jid), change, async () => result(id), "call failed");
/** An action whose call the test settles itself. */
function actLater(change: Change) {
  let ok!: (id: string) => void;
  let fail!: () => void;
  const done = refusals.sendAction(
    shown(),
    change,
    () =>
      new Promise<SendResultDto>((res, rej) => {
        ok = (id) => res(result(id));
        fail = () => rej(new Error("no"));
      }),
    "call failed",
  );
  return { ok, fail, done };
}
const refuse = (id: string) => msgs.refuseMessage(id);

describe("rule 1: a refused action is undone and announced", () => {
  it("edit: the previous text and edit time return", async () => {
    add({ editedAt: 150 });
    await act("E", edit("b"));
    expect(shown()).toMatchObject({ text: "b", editedAt: 200 });
    refuse("E");
    expect(shown()).toMatchObject({ text: "a", editedAt: 150 });
    expect(toastTexts()).toEqual(["WhatsApp refused your edit"]);
  });

  it("reaction, added or removed: my previous emoji, or none, returns", async () => {
    add();
    await act("R1", react("👍"));
    refuse("R1");
    expect(shown().reactions).toEqual({});
    expect(toastTexts()).toEqual(["WhatsApp refused your reaction"]);
    add({ id: "n", reactions: { [ME]: "❤️" } });
    const n = () => msgs.messagesFor(ANN).find((m) => m.id === "n")!;
    await refusals.sendAction(n(), react(""), async () => result("R2"), "call failed");
    expect(n().reactions).toEqual({});
    refuse("R2");
    expect(n().reactions).toEqual({ [ME]: "❤️" });
  });

  it("delete: text, thumbnail and reactions return", async () => {
    add({ reactions: { [BOB]: "👍" } });
    await act("D", revoke);
    expect(shown()).toMatchObject({ deleted: true, text: null, thumbnail: null });
    refuse("D");
    expect(shown()).toMatchObject({ text: "a", thumbnail: "THUMB", reactions: { [BOB]: "👍" } });
    expect(shown().deleted).toBeFalsy();
    expect(toastTexts()).toEqual(["WhatsApp refused to delete the message for everyone"]);
  });
});

describe("rule 2: only the changed field is undone", () => {
  it("keeps status and reactions that arrived meanwhile", async () => {
    add();
    await act("E", edit("b"));
    msgs.applyReceipt(ANN, ["m"], "read");
    msgs.applyReaction(ANN, "m", BOB, "👍");
    refuse("E");
    expect(shown()).toMatchObject({ text: "a", status: "read", reactions: { [BOB]: "👍" } });
  });

  it("keeps reactions that arrived on the tombstone, and drops removed ones", async () => {
    add({ reactions: { [BOB]: "👍", [ANN]: "😮" } });
    await act("D", revoke);
    msgs.applyReaction(ANN, "m", "300@s.whatsapp.net", "🎉");
    msgs.applyReaction(ANN, "m", ANN, "");
    msgs.applyReceipt(ANN, ["m"], "delivered");
    refuse("D");
    expect(shown().reactions).toEqual({ [BOB]: "👍", "300@s.whatsapp.net": "🎉" });
    expect(shown().status).toBe("delivered");
  });
});

describe("rule 3: a newer change to the same field wins", () => {
  it("edit chain, first refused then second", async () => {
    add();
    await act("E1", edit("b", 201));
    await act("E2", edit("c", 202));
    refuse("E1");
    expect(shown().text).toBe("c");
    refuse("E2");
    expect(shown().text).toBe("a");
    expect(shown().editedAt).toBeUndefined();
  });

  it("edit chain, only the second refused", async () => {
    add();
    await act("E1", edit("b", 201));
    await act("E2", edit("c", 202));
    refuse("E2");
    expect(shown()).toMatchObject({ text: "b", editedAt: 201 });
  });

  it("reaction chain, including two that set the same emoji", async () => {
    add();
    await act("R1", react("👍"));
    await act("R2", react("❤️"));
    await act("R3", react("👍"));
    refuse("R1");
    expect(shown().reactions).toEqual({ [ME]: "👍" });
    refuse("R3");
    expect(shown().reactions).toEqual({ [ME]: "❤️" });
    refuse("R2");
    expect(shown().reactions).toEqual({});
  });

  it("an edit or reaction from another device, even of the same value", async () => {
    add();
    await act("E", edit("b"));
    await act("R", react("👍"));
    msgs.applyEdit(ANN, "m", "b", 300);
    msgs.applyReaction(ANN, "m", ME, "👍");
    refuse("E");
    refuse("R");
    expect(shown()).toMatchObject({ text: "b", editedAt: 300, reactions: { [ME]: "👍" } });
    expect(toasts.toasts).toHaveLength(2); // still announced
  });

  it("a delete from elsewhere stays; an ignored event changes nothing", async () => {
    add();
    await act("E", edit("b"));
    msgs.applyEdit(ANN, "m", "forged", 300, () => false);
    refuse("E");
    expect(shown().text).toBe("a");
    await act("D", revoke);
    msgs.applyRevoke(ANN, "m");
    refuse("D");
    expect(shown()).toMatchObject({ deleted: true, text: null });
  });

  it.each([
    ["E", "D"],
    ["D", "E"],
  ])("edit then delete, refused %s first: the original returns", async (first, second) => {
    add();
    await act("E", edit("b"));
    await act("D", revoke);
    refuse(first);
    refuse(second);
    expect(shown()).toMatchObject({ text: "a", thumbnail: "THUMB" });
    expect(shown().deleted).toBeFalsy();
    expect(shown().editedAt).toBeUndefined();
  });

  it.each([
    ["R", "D"],
    ["D", "R"],
  ])("react then delete, refused %s first: no reaction of mine", async (first, second) => {
    add({ reactions: { [BOB]: "👍" } });
    await act("R", react("❤️"));
    await act("D", revoke);
    refuse(first);
    refuse(second);
    expect(shown().reactions).toEqual({ [BOB]: "👍" });
  });
});

describe("rule 4: a refusal that beats the send call", () => {
  it("undoes once the call returns", async () => {
    add();
    const a = actLater(edit("b"));
    refuse("E");
    expect(shown().text).toBe("b");
    a.ok("E");
    await a.done;
    expect(shown().text).toBe("a");
    expect(toastTexts()).toEqual(["WhatsApp refused your edit"]);
  });
});

describe("rule 5: saved history", () => {
  /** Push "m" out of the resident tail of a closed chat. */
  async function trim(jid = ANN) {
    for (let i = 0; i < msgs.RESIDENT_TAIL + 5; i++) add({ id: `later${i}`, timestamp: 101 + i }, jid);
    await persist.flushPendingWrites();
    expect(shown(jid)).toBeUndefined();
  }

  it("is undone when the message was trimmed out of memory", async () => {
    add();
    await act("E", edit("b"));
    await act("D", revoke);
    await trim();
    refuse("D");
    expect(await persist.getPersistedMessage(ANN, "m")).toMatchObject({ text: "b", thumbnail: "THUMB" });
    refuse("E");
    expect((await persist.getPersistedMessage(ANN, "m"))?.text).toBe("a");
    expect(shown()).toBeUndefined();
  });

  it("is undone after the chat moved from its LID to its number", async () => {
    chats.upsertChatFromDto({ jid: ANN_LID, name: null, lastMessage: "a", timestamp: 100, unread: 0 });
    add({}, ANN_LID);
    await act("E", edit("b"), ANN_LID);
    await persist.flushPendingWrites();
    await persist.movePersistedChat(ANN_LID, ANN);
    chats.mergeChats(ANN_LID, ANN);
    msgs.mergeMessages(ANN_LID, ANN);
    await trim();
    refuse("E");
    expect((await persist.getPersistedMessage(ANN, "m"))?.text).toBe("a");
    expect(await persist.getPersistedMessage(ANN_LID, "m")).toBeUndefined();
  });
});

describe("rule 6: what awaits a refusal", () => {
  it("is bounded, oldest dropped first", async () => {
    add();
    for (let i = 0; i <= refusals.ACTIONS_MAX; i++) await act(`E${i}`, edit(`t${i}`));
    refuse("E0");
    expect(toasts.toasts).toHaveLength(0);
    refuse(`E${refusals.ACTIONS_MAX}`);
    expect(shown().text).toBe(`t${refusals.ACTIONS_MAX - 1}`);
  });

  it("is forgotten on logout, including calls still in flight", async () => {
    add();
    await act("E1", edit("b"));
    const later = actLater(edit("c"));
    const failing = actLater(edit("d"));
    refuse("E2");
    msgs.clearMessages();
    add();
    later.ok("E2");
    failing.fail();
    await Promise.all([later.done, failing.done]);
    refuse("E1");
    refuse("E2");
    expect(shown().text).toBe("a");
    expect(toastTexts()).toEqual(["call failed"]);
  });
});

describe("rule 8: a failed call", () => {
  it("undoes only its own field, with the caller's message", async () => {
    add();
    const a = actLater(revoke);
    msgs.applyReceipt(ANN, ["m"], "read");
    msgs.applyReaction(ANN, "m", BOB, "👍");
    a.fail();
    await a.done;
    expect(shown()).toMatchObject({ text: "a", status: "read", reactions: { [BOB]: "👍" } });
    expect(shown().deleted).toBeFalsy();
    expect(toastTexts()).toEqual(["call failed"]);
  });
});

describe("changes that race with the saved history", () => {
  async function trim(jid = ANN) {
    for (let i = 0; i < msgs.RESIDENT_TAIL + 5; i++) add({ id: `later${i}`, timestamp: 101 + i }, jid);
    await persist.flushPendingWrites();
    expect(shown(jid)).toBeUndefined();
  }
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const saved = () => persist.getPersistedMessage(ANN, "m");

  it("a refusal while the message is being paged in fixes the screen too", async () => {
    add(); await act("E", edit("b")); await trim();
    chats.chatUi.activeJid = ANN;
    const p = msgs.openChat(ANN);
    refuse("E");
    await p; await settle();
    expect((await saved())?.text).toBe("a");
    expect(shown().text).toBe("a");
  });

  it("a later receipt does not save the refused edit again", async () => {
    add(); await act("E", edit("b")); await trim();
    chats.chatUi.activeJid = ANN;
    const p = msgs.openChat(ANN);
    refuse("E");
    await p; await settle();
    msgs.applyReceipt(ANN, ["m"], "read");
    await persist.flushPendingWrites();
    expect((await saved())?.text).toBe("a");
  });

  it("an edit from elsewhere still being saved is kept", async () => {
    add(); await act("E", edit("b")); await trim();
    msgs.applyEdit(ANN, "m", "phone", 300);
    refuse("E");
    await settle();
    expect((await saved())?.text).toBe("phone");
  });

  it("a delete from elsewhere still being saved is kept", async () => {
    add(); await act("D", revoke); await trim();
    msgs.applyRevoke(ANN, "m");
    refuse("D");
    await settle();
    expect((await saved())?.deleted).toBe(true);
  });

  it("the saved copy, not a stale edit target, is what returns", async () => {
    add(); const target = shown(); await trim();
    msgs.applyEdit(ANN, "m", "phone", 300); await settle();
    await refusals.sendAction(target, edit("mine", 400), async () => result("E"), "f");
    await settle();
    expect((await saved())?.text).toBe("mine");
    refuse("E"); await settle();
    expect((await saved())?.text).toBe("phone");
  });

  it("a message with the same id in another chat is not mixed up", async () => {
    add(); await act("D", revoke);
    add({ fromMe: false, senderJid: BOB, text: "x" }, BOB);
    msgs.applyEdit(BOB, "m", "evil", 300);
    refuse("D");
    expect(shown().text).toBe("a");
  });

  it("a reaction removed elsewhere, still being saved, stays removed", async () => {
    add({ reactions: { [BOB]: "👍" } }); await act("D", revoke); await trim();
    msgs.applyReaction(ANN, "m", BOB, "");
    refuse("D"); await settle();
    expect((await saved())?.reactions).toEqual({});
  });
});
