import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { protoParticipant, type UiMessage } from "./messages.svelte";

const message = (chatJid: string, extra: Partial<UiMessage> = {}) =>
  ({ id: "a", chatJid, senderJid: "100@s.whatsapp.net", fromMe: false, ...extra }) as UiMessage;

// The backend refuses to act on these without knowing the author.
it("names the author of someone else's group message or status", () => {
  for (const chat of ["g1@g.us", "status@broadcast"]) {
    expect(protoParticipant(message(chat))).toBe("100@s.whatsapp.net");
    expect(protoParticipant(message(chat, { wireSenderJid: "555@lid" }))).toBe("555@lid");
    expect(protoParticipant(message(chat, { fromMe: true }))).toBeNull();
  }
});

it("names nobody in a direct chat or channel", () => {
  expect(protoParticipant(message("100@s.whatsapp.net"))).toBeNull();
  expect(protoParticipant(message("1@newsletter"))).toBeNull();
});
