// Typed wrappers over Tauri IPC. Commands omit sessionId (backend defaults to
// "default"); the param exists in the backend for future multi-session use.
//
// Note: Tauri v2 maps camelCase JS arg keys to the snake_case Rust params.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ChatDto,
  ContactDto,
  Envelope,
  GroupNameDto,
  MediaDescriptorDto,
  MediaSendOptions,
  PairCodeDto,
  ReadUpTo,
  ResolveJidDto,
  SendResultDto,
  StatusDto,
} from "./types";
import { settings } from "./stores/settings.svelte";

export const api = {
  authStatus: () => invoke<StatusDto>("auth_status", {}),
  authStartQr: () => invoke<void>("auth_start_qr", {}),
  authStartPairCode: (phone: string, customCode?: string | null) =>
    invoke<PairCodeDto>("auth_start_pair_code", { phone, customCode: customCode ?? null }),
  connect: () => invoke<void>("connect", {}),
  disconnect: () => invoke<void>("disconnect", {}),
  /** Channels (newsletters) this account follows — for the Channels section. */
  listNewsletters: () => invoke<ChatDto[]>("list_newsletters", {}),
  /** Names of every group this account is in. */
  listGroups: () => invoke<GroupNameDto[]>("list_groups", {}),
  logout: () => invoke<void>("auth_logout", {}),
  resetSession: () => invoke<void>("reset_session", {}),
  sendText: (jid: string, text: string) =>
    invoke<SendResultDto>("send_text", { jid, text }),
  sendReply: (
    jid: string,
    text: string,
    quotedId: string,
    quotedSender: string,
    quotedText: string | null,
  ) => invoke<SendResultDto>("send_reply", { jid, text, quotedId, quotedSender, quotedText }),
  // Edits, deletes-for-everyone and reactions resolve to the id of the action
  // itself (not of the target message): a later wa://message/refused names it.
  editMessage: (jid: string, originalId: string, newText: string) =>
    invoke<SendResultDto>("edit_message", { jid, originalId, newText }),
  /** Delete for everyone (revoke). `participant` is null for your own message,
   * else the original sender's JID when revoking as a group admin. */
  revokeMessage: (jid: string, messageId: string, participant: string | null) =>
    invoke<SendResultDto>("revoke_message", { jid, messageId, participant }),
  /** Delete locally only ("delete for me"). */
  deleteForMe: (
    jid: string,
    messageId: string,
    fromMe: boolean,
    participant: string | null,
    timestamp: number | null,
  ) => invoke<void>("delete_for_me", { jid, messageId, fromMe, participant, timestamp }),
  sendReaction: (
    jid: string,
    targetId: string,
    fromMe: boolean,
    emoji: string,
    participant: string | null,
    /** A channel post's server id; with null the backend looks it up. */
    serverId: number | null,
  ) =>
    invoke<SendResultDto>("send_reaction", {
      jid,
      targetId,
      fromMe,
      emoji,
      participant,
      serverId,
    }),
  // Both "read" signals are gated here, the last stop before the wire, so no
  // caller can leak a read while the user has read receipts turned off:
  // `markRead` syncs "chat read" to the server (and from there to the phone),
  // `markReadMessages` sends blue ticks to the sender. Local unread state is
  // still cleared by the callers either way.
  // `upTo` limits a late "chat read" to what had been seen by then.
  markRead: (jid: string, upTo: ReadUpTo | null = null) =>
    settings.sendReadReceipts ? invoke<void>("mark_read", { jid, upTo }) : Promise.resolve(),
  markReadMessages: (jid: string, sender: string | null, messageIds: string[]) =>
    settings.sendReadReceipts
      ? invoke<void>("mark_read_messages", { jid, sender, messageIds })
      : Promise.resolve(),
  setChatMuted: (jid: string, muted: boolean) =>
    invoke<void>("set_chat_muted", { jid, muted }),
  setChatPinned: (jid: string, pinned: boolean) =>
    invoke<void>("set_chat_pinned", { jid, pinned }),
  setChatArchived: (jid: string, archived: boolean) =>
    invoke<void>("set_chat_archived", { jid, archived }),
  getContact: (jid: string) => invoke<ContactDto>("get_contact", { jid }),
  resolveJid: (jid: string) => invoke<ResolveJidDto>("resolve_jid", { jid }),
  /** `fileName` lets a document keep its extension in the cache, so the OS can
   * open the cached file with the right app. */
  downloadMedia: (
    descriptor: MediaDescriptorDto,
    mimetype: string | null,
    fileName: string | null = null,
  ) => invoke<string>("download_media", { descriptor, mimetype, fileName }),
  /** Upload a local file (by path) and send it as a media message. */
  sendMedia: (jid: string, path: string, mediaType: string, options: MediaSendOptions) =>
    invoke<SendResultDto>("send_media", { jid, path, mediaType, options }),
  /** Copy a media item into the OS Downloads folder; returns the saved path. */
  saveMediaToDownloads: (
    descriptor: MediaDescriptorDto,
    mimetype: string | null,
    filename: string | null,
  ) => invoke<string>("save_media_to_downloads", { descriptor, mimetype, filename }),
  getProfilePictureUrl: (jid: string, preview = true) =>
    invoke<string | null>("get_profile_picture_url", { jid, preview }),
};

/** Subscribe to a wa:// topic; the handler receives the inner payload + sessionId. */
export function on<T>(
  topic: string,
  handler: (payload: T, sessionId: string) => void,
): Promise<UnlistenFn> {
  return listen<Envelope<T>>(topic, (e) =>
    handler(e.payload.payload, e.payload.sessionId),
  );
}
