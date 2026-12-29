//! Chat state synced from other devices and the server: receipts, mute / pin /
//! archive flags, chats read elsewhere, delete-for-me.

use serde_json::json;
use whatsapp_rust::prelude::Event;

use super::jid::normalize_chat_jid;
use super::Outgoing;
use crate::dto::{ChatFlagsDto, ChatReadDto, ReceiptDto};

/// `None` when the UI has no use for the event.
pub(super) fn outgoing(event: &Event) -> Option<Outgoing> {
    match event {
        // Normalize delivery/read/played receipts; skip the protocol-internal
        // ones (retry, sender, server-error, …) the UI has no use for.
        Event::Receipt(r) => Some(Outgoing::new("wa://receipt", "Receipt", receipt_dto(r)?)),
        // Server-synced chat flags → one unified shape on wa://chat/flags.
        Event::MuteUpdate(_) | Event::PinUpdate(_) | Event::ArchiveUpdate(_) => Some(
            Outgoing::new("wa://chat/flags", "ChatFlags", chat_flags_dto(event)),
        ),
        // A chat marked read on another linked device.
        Event::MarkChatAsReadUpdate(u) => {
            Some(Outgoing::new("wa://chat/read", "ChatRead", chat_read_dto(u)?))
        }
        // Delete-for-me synced from another linked device (or our own re-sync
        // after sending) — drop the message locally so every device matches.
        Event::DeleteMessageForMeUpdate(u) => Some(Outgoing::new(
            "wa://message/delete-for-me",
            "DeleteForMe",
            json!({
                "chatJid": u.chat_jid.to_string(),
                "messageId": u.message_id,
            }),
        )),
        _ => None,
    }
}

/// Normalize a mute/pin/archive update into the unified `ChatFlagsDto`.
fn chat_flags_dto(event: &Event) -> ChatFlagsDto {
    let mut dto = ChatFlagsDto {
        jid: String::new(),
        muted: None,
        pinned: None,
        archived: None,
    };
    match event {
        Event::MuteUpdate(u) => {
            dto.jid = normalize_chat_jid(&u.jid.to_string());
            dto.muted = u.action.muted;
        }
        Event::PinUpdate(u) => {
            dto.jid = normalize_chat_jid(&u.jid.to_string());
            dto.pinned = u.action.pinned;
        }
        Event::ArchiveUpdate(u) => {
            dto.jid = normalize_chat_jid(&u.jid.to_string());
            dto.archived = u.action.archived;
        }
        _ => {}
    }
    dto
}

/// Normalize "chat marked read" to the UI shape. `None` for "marked unread", and
/// when the update doesn't say which messages it covers: that includes the echo
/// of our own `mark_read` (sent without a range), whose only time is when it was
/// sent, so it could wrongly cover a message still on its way to us.
fn chat_read_dto(
    u: &whatsapp_rust::wacore::types::events::MarkChatAsReadUpdate,
) -> Option<ChatReadDto> {
    if u.action.read != Some(true) {
        return None;
    }
    let t = u.action.message_range.as_ref()?.last_message_timestamp?;
    // Seconds, but tolerate a client that writes milliseconds.
    let up_to = if t > 100_000_000_000 { t / 1000 } else { t };
    (up_to > 0).then(|| ChatReadDto {
        jid: normalize_chat_jid(&u.jid.to_string()),
        up_to,
    })
}

/// Normalize a `Receipt` to the UI shape, returning `None` for receipt types the
/// frontend doesn't render (retry/sender/server-error/etc.).
fn receipt_dto(r: &whatsapp_rust::wacore::types::events::Receipt) -> Option<ReceiptDto> {
    use whatsapp_rust::wacore::types::presence::ReceiptType as RT;
    let status = match &r.r#type {
        RT::Delivered => "delivered",
        RT::Sent => "sent",
        RT::Read | RT::ReadSelf => "read",
        RT::Played | RT::PlayedSelf => "played",
        _ => return None,
    };
    Some(ReceiptDto {
        chat_jid: normalize_chat_jid(&r.source.chat.to_string()),
        sender_jid: r.source.sender.to_string(),
        message_ids: r.message_ids.iter().map(|id| id.to_string()).collect(),
        status: status.to_string(),
        timestamp: r.timestamp.timestamp(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::wacore::types::events::MarkChatAsReadUpdate;

    fn update(read: Option<bool>, last_message_timestamp: Option<i64>) -> MarkChatAsReadUpdate {
        MarkChatAsReadUpdate {
            jid: "15550000001@s.whatsapp.net".parse().expect("jid"),
            timestamp: Default::default(),
            action: Box::new(wa::sync_action_value::MarkChatAsReadAction {
                read,
                message_range: last_message_timestamp.map(|t| {
                    wa::sync_action_value::SyncActionMessageRange {
                        last_message_timestamp: Some(t),
                        ..Default::default()
                    }
                }),
            }),
            from_full_sync: false,
        }
    }

    #[test]
    fn chat_read_carries_the_last_covered_message_time() {
        let want = Some(ChatReadDto {
            jid: "15550000001@s.whatsapp.net".into(),
            up_to: 1_700_000_000,
        });
        assert_eq!(chat_read_dto(&update(Some(true), Some(1_700_000_000))), want);
        assert_eq!(chat_read_dto(&update(Some(true), Some(1_700_000_000_000))), want);
    }

    #[test]
    fn chat_read_ignores_unread_marks_and_updates_without_a_range() {
        assert_eq!(chat_read_dto(&update(Some(false), Some(1_700_000_000))), None);
        assert_eq!(chat_read_dto(&update(Some(true), None)), None);
        assert_eq!(chat_read_dto(&update(Some(true), Some(0))), None);
    }
}
