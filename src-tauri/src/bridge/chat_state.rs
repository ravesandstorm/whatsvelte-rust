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
    let t = u.action.message_range.as_option()?.last_message_timestamp?;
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
        timestamp: r.timestamp.as_secs(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use whatsapp_rust::Timestamp;
    use whatsapp_rust::wacore::types::events::{
        AppStateSyncOrigin, ArchiveUpdate, DeleteMessageForMeUpdate, MarkChatAsReadUpdate,
        MuteUpdate, PinUpdate, Receipt,
    };
    use whatsapp_rust::wacore::types::message::MessageSource;
    use whatsapp_rust::wacore::types::presence::ReceiptType as RT;
    use whatsapp_rust::waproto::protobuf::MessageField;
    use whatsapp_rust::waproto::whatsapp::sync_action_value as sav;

    const CHAT: &str = "15550000001@s.whatsapp.net";
    /// The same chat as a device-suffixed address.
    const CHAT_DEVICE: &str = "15550000001:7@s.whatsapp.net";

    fn jid(s: &str) -> whatsapp_rust::Jid {
        s.parse().expect("jid")
    }

    fn at(secs: i64) -> Timestamp {
        Timestamp::from_secs(secs).expect("timestamp")
    }

    fn emitted(event: &Event) -> (&'static str, String, Value) {
        let out = outgoing(event).expect("forwarded");
        (out.topic, out.kind, out.payload)
    }

    fn receipt(r#type: RT) -> Event {
        Event::Receipt(
            Receipt::builder()
                .source(MessageSource {
                    chat: jid(CHAT_DEVICE),
                    sender: jid(CHAT_DEVICE),
                    ..Default::default()
                })
                .message_ids(vec!["A1".into(), "B2".into()])
                // Sub-second part: the UI gets whole seconds.
                .timestamp(Timestamp::from_millis(1_700_000_000_999).expect("timestamp"))
                .r#type(r#type)
                .offline(false)
                .build(),
        )
    }

    #[test]
    fn receipts_reach_the_ui_under_their_status_names() {
        for (r#type, status) in [
            (RT::Delivered, "delivered"),
            (RT::Sent, "sent"),
            (RT::Read, "read"),
            // Our own devices: the UI takes these as "read on our phone".
            (RT::ReadSelf, "read"),
            (RT::Played, "played"),
            (RT::PlayedSelf, "played"),
        ] {
            assert_eq!(
                emitted(&receipt(r#type)),
                (
                    "wa://receipt",
                    "Receipt".to_string(),
                    json!({
                        "chatJid": CHAT,
                        "senderJid": CHAT_DEVICE,
                        "messageIds": ["A1", "B2"],
                        "status": status,
                        "timestamp": 1_700_000_000,
                    })
                )
            );
        }
    }

    #[test]
    fn protocol_receipts_are_dropped() {
        for r#type in [
            RT::Sender,
            RT::Retry,
            RT::EncRekeyRetry,
            RT::ServerError,
            RT::Inactive,
            RT::PeerMsg,
            RT::HistorySync,
            RT::Other("view".into()),
        ] {
            assert!(outgoing(&receipt(r#type.clone())).is_none(), "{type:?}");
        }
    }

    fn mute(muted: Option<bool>) -> Event {
        let mut action = sav::MuteAction::default();
        action.muted = muted;
        Event::MuteUpdate(
            MuteUpdate::builder()
                .jid(jid(CHAT_DEVICE))
                .timestamp(at(1))
                .action(Box::new(action))
                .sync_origin(AppStateSyncOrigin::Incremental)
                .build(),
        )
    }

    fn pin(pinned: Option<bool>) -> Event {
        let mut action = sav::PinAction::default();
        action.pinned = pinned;
        Event::PinUpdate(
            PinUpdate::builder()
                .jid(jid(CHAT))
                .timestamp(at(1))
                .action(Box::new(action))
                .sync_origin(AppStateSyncOrigin::Incremental)
                .build(),
        )
    }

    fn archive(archived: Option<bool>) -> Event {
        let mut action = sav::ArchiveChatAction::default();
        action.archived = archived;
        Event::ArchiveUpdate(
            ArchiveUpdate::builder()
                .jid(jid(CHAT))
                .timestamp(at(1))
                .action(Box::new(action))
                .sync_origin(AppStateSyncOrigin::FullSync)
                .build(),
        )
    }

    /// `null` is "not mentioned": the UI keeps what it had. Off must be `false`.
    #[test]
    fn chat_flags_carry_only_what_the_update_mentions() {
        for value in [Some(true), Some(false), None] {
            for (event, muted, pinned, archived) in [
                (mute(value), value, None, None),
                (pin(value), None, value, None),
                (archive(value), None, None, value),
            ] {
                assert_eq!(
                    emitted(&event),
                    (
                        "wa://chat/flags",
                        "ChatFlags".to_string(),
                        json!({
                            "jid": CHAT,
                            "muted": muted,
                            "pinned": pinned,
                            "archived": archived,
                        })
                    )
                );
            }
        }
    }

    fn mark_read(read: Option<bool>, range: Option<Option<i64>>) -> Event {
        let mut action = sav::MarkChatAsReadAction::default();
        action.read = read;
        if let Some(last_message_timestamp) = range {
            let mut range = sav::SyncActionMessageRange::default();
            range.last_message_timestamp = last_message_timestamp;
            action.message_range = MessageField::some(range);
        }
        Event::MarkChatAsReadUpdate(
            MarkChatAsReadUpdate::builder()
                .jid(jid(CHAT_DEVICE))
                // When the mark was made; never a stand-in for the range.
                .timestamp(at(1_800_000_000))
                .action(Box::new(action))
                .sync_origin(AppStateSyncOrigin::Incremental)
                .build(),
        )
    }

    #[test]
    fn chat_read_carries_the_last_covered_message_time() {
        for t in [1_700_000_000, 1_700_000_000_000] {
            assert_eq!(
                emitted(&mark_read(Some(true), Some(Some(t)))),
                (
                    "wa://chat/read",
                    "ChatRead".to_string(),
                    json!({ "jid": CHAT, "upTo": 1_700_000_000 })
                )
            );
        }
    }

    #[test]
    fn chat_read_ignores_unread_marks_and_updates_without_a_range() {
        for event in [
            mark_read(Some(false), Some(Some(1_700_000_000))),
            mark_read(None, Some(Some(1_700_000_000))),
            // What `mark_chat_as_read(.., None)` echoes back.
            mark_read(Some(true), None),
            mark_read(Some(true), Some(None)),
            mark_read(Some(true), Some(Some(0))),
        ] {
            assert!(outgoing(&event).is_none(), "{event:?}");
        }
    }

    #[test]
    fn delete_for_me_names_the_chat_and_message() {
        let event = Event::DeleteMessageForMeUpdate(
            DeleteMessageForMeUpdate::builder()
                .chat_jid(jid("120363000000000001@g.us"))
                .participant_jid(jid(CHAT))
                .message_id("A1".to_string())
                .from_me(false)
                .timestamp(at(1))
                .action(Box::default())
                .sync_origin(AppStateSyncOrigin::Incremental)
                .build(),
        );
        assert_eq!(
            emitted(&event),
            (
                "wa://message/delete-for-me",
                "DeleteForMe".to_string(),
                json!({ "chatJid": "120363000000000001@g.us", "messageId": "A1" })
            )
        );
    }
}
