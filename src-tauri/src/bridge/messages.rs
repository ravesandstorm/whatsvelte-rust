//! Live inbound messages: `wa://message` and `wa://message/update`.

use whatsapp_rust::prelude::MessageInfo;
use whatsapp_rust::wacore::proto_helpers::MessageExt;
use whatsapp_rust::wacore::types::events::{DecryptFailMode, UnavailableType, UndecryptableMessage};
use whatsapp_rust::wacore::types::message::{
    EditAttribute, MessageCategory, PollType, StanzaMessageType,
};
use whatsapp_rust::wacore_binary::JidExt;
use whatsapp_rust::waproto::whatsapp as wa;

use super::content::{
    album_parent_of, classify, is_renderable, media_dto, quoted_dto, text_of, thumbnail_b64,
};
use super::jid::normalize_chat_jid;
use super::Outgoing;
use crate::dto::{MessageDto, MessageUpdateDto};

/// What the UI should be told about one inbound message, if anything.
pub(super) fn outgoing(msg: &wa::Message, info: &MessageInfo) -> Option<Outgoing> {
    // Control messages (revoke/edit/reaction) patch an existing bubble rather
    // than adding one — route them to a separate topic.
    if let Some(update) = message_update_dto(msg, info) {
        return Some(Outgoing::new("wa://message/update", "MessageUpdate", update));
    }
    // An undecryptable encrypted edit/reaction (parent messageSecret unknown) is
    // dispatched as the raw field-82 message. Don't materialize it as a spurious
    // "[other]" bubble.
    if msg.get_base_message().secret_encrypted_message.is_set() {
        return None;
    }
    let dto = message_dto_live(msg, info);
    // Our own phone's device-to-device protocol traffic (app-state key shares,
    // history-sync notices, PDO responses, …) and album headers arrive as
    // messages in the self chat. The library has already acted on them; there is
    // nothing to show.
    is_renderable(&dto).then(|| Outgoing::new("wa://message", "Message", dto))
}

/// A placeholder for a message that could not be read. If it is recovered later
/// it arrives as an ordinary message under the same id.
pub(super) fn undecryptable(event: &UndecryptableMessage) -> Option<Outgoing> {
    let info = &*event.info;
    if event.decrypt_fail_mode == DecryptFailMode::Hide || !would_be_a_bubble(info) {
        return None;
    }
    let kind = if event.unavailable_type == UnavailableType::ViewOnce {
        "view_once"
    } else {
        "undecryptable"
    };
    Some(Outgoing::new("wa://message", "Message", envelope_dto(info, kind.to_string())))
}

/// Judged from the envelope alone, as there is no content to look at.
fn would_be_a_bubble(info: &MessageInfo) -> bool {
    let chat = &info.source.chat;
    // Edits, revokes and pins change another message.
    let add_on = info.edit != EditAttribute::Empty
        || match info.r#type {
            Some(StanzaMessageType::Reaction) => true,
            Some(StanzaMessageType::Poll) => {
                info.meta_info.as_ref().and_then(|m| m.poll_type) == Some(PollType::Vote)
            }
            _ => false,
        };
    !add_on
        // Traffic between our own devices.
        && info.category != MessageCategory::Peer
        && !chat.is_status_broadcast()
        && !chat.is_newsletter()
}

/// Detect a control message (revoke / edit / reaction) that patches an existing
/// bubble. Returns `None` for ordinary content messages.
fn message_update_dto(msg: &wa::Message, info: &MessageInfo) -> Option<MessageUpdateDto> {
    use wa::message::protocol_message::Type as PmType;
    let base = msg.get_base_message();

    let make = |kind: &str, target_id: String, text: Option<String>| MessageUpdateDto {
        chat_jid: normalize_chat_jid(&info.source.chat.to_string()),
        target_id,
        kind: kind.to_string(),
        text,
        sender_jid: Some(info.source.sender.to_string()),
        sender_alt_jid: info.source.sender_alt.as_ref().map(|j| j.to_string()),
        from_me: info.source.is_from_me,
        by_admin: kind == "revoke" && info.edit == EditAttribute::AdminRevoke,
        timestamp: info.timestamp.as_secs(),
    };

    if let Some(pm) = base.protocol_message.as_option() {
        let target_id = pm.key.as_option().and_then(|k| k.id.clone()).unwrap_or_default();
        if pm.r#type == Some(PmType::REVOKE) {
            return Some(make("revoke", target_id, None));
        }
        if pm.r#type == Some(PmType::MESSAGE_EDIT) {
            let text = pm.edited_message.as_option().and_then(text_of);
            return Some(make("edit", target_id, text));
        }
    }

    if let Some(rm) = base.reaction_message.as_option() {
        let target_id = rm.key.as_option().and_then(|k| k.id.clone()).unwrap_or_default();
        // An empty/absent emoji means the reaction was removed.
        return Some(make("reaction", target_id, Some(rm.text.clone().unwrap_or_default())));
    }

    None
}

/// Everything the envelope says about a message, with no content yet.
fn envelope_dto(info: &MessageInfo, kind: String) -> MessageDto {
    let push_name = (!info.push_name.is_empty()).then(|| info.push_name.to_string());
    MessageDto {
        id: info.id.to_string(),
        chat_jid: normalize_chat_jid(&info.source.chat.to_string()),
        sender_jid: info.source.sender.to_string(),
        from_me: info.source.is_from_me,
        timestamp: info.timestamp.as_secs(),
        push_name,
        text: None,
        kind,
        thumbnail: None,
        media: None,
        quoted: None,
        album_parent_id: None,
        server_id: info.newsletter_server_id,
    }
}

fn message_dto_live(msg: &wa::Message, info: &MessageInfo) -> MessageDto {
    MessageDto {
        text: text_of(msg),
        thumbnail: thumbnail_b64(msg),
        media: media_dto(msg),
        quoted: quoted_dto(msg),
        album_parent_id: album_parent_of(msg),
        ..envelope_dto(info, classify(msg))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use whatsapp_rust::wacore::types::message::MsgMetaInfo;
    use whatsapp_rust::waproto::protobuf::MessageField;
    use whatsapp_rust::Timestamp;

    const CHAT: &str = "15551234567@s.whatsapp.net";

    fn info() -> MessageInfo {
        let mut info = MessageInfo::default();
        info.id = "MSG1".into();
        info.source.chat = "15551234567:7@s.whatsapp.net".parse().unwrap();
        info.source.sender = "100000012345678:3@lid".parse().unwrap();
        info.timestamp = Timestamp::from_secs(1_700_000_000).unwrap();
        info
    }

    fn emitted(msg: &wa::Message) -> (&'static str, Value) {
        let out = outgoing(msg, &info()).expect("message should be emitted");
        (out.topic, out.payload)
    }

    fn text(s: &str) -> wa::Message {
        let mut m = wa::Message::default();
        m.conversation = Some(s.into());
        m
    }

    fn wrapped(inner: wa::Message) -> MessageField<wa::message::FutureProofMessage> {
        let mut w = wa::message::FutureProofMessage::default();
        w.message = MessageField::some(inner);
        MessageField::some(w)
    }

    fn device_sent(inner: wa::Message) -> wa::Message {
        let mut d = wa::message::DeviceSentMessage::default();
        d.message = MessageField::some(inner);
        let mut m = wa::Message::default();
        m.device_sent_message = MessageField::some(d);
        m
    }

    fn image(with_keys: bool) -> wa::Message {
        let mut i = wa::message::ImageMessage::default();
        i.caption = Some("cap".into());
        i.mimetype = Some("image/jpeg".into());
        i.width = Some(4);
        i.height = Some(3);
        i.jpeg_thumbnail = Some(vec![1, 2, 3]);
        if with_keys {
            i.direct_path = Some("/v/path".into());
            i.media_key = Some(vec![0xff, 0xfe]);
            i.file_sha256 = Some(vec![1]);
            i.file_enc_sha256 = Some(vec![2]);
            i.file_length = Some(5_000_000_000);
        }
        let mut m = wa::Message::default();
        m.image_message = MessageField::some(i);
        m
    }

    fn key(id: &str) -> MessageField<wa::MessageKey> {
        let mut k = wa::MessageKey::default();
        k.id = Some(id.into());
        MessageField::some(k)
    }

    fn protocol(kind: wa::message::protocol_message::Type) -> wa::message::ProtocolMessage {
        let mut p = wa::message::ProtocolMessage::default();
        p.key = key("TARGET");
        p.r#type = Some(kind);
        p
    }

    fn reaction(emoji: Option<&str>) -> wa::Message {
        let mut r = wa::message::ReactionMessage::default();
        r.key = key("TARGET");
        r.text = emoji.map(Into::into);
        let mut m = wa::Message::default();
        m.reaction_message = MessageField::some(r);
        m
    }

    fn update(kind: &str, text: Value) -> Value {
        json!({
            "chatJid": CHAT,
            "targetId": "TARGET",
            "kind": kind,
            "text": text,
            "senderJid": "100000012345678:3@lid",
            "senderAltJid": null,
            "fromMe": false,
            "byAdmin": false,
            "timestamp": 1_700_000_000,
        })
    }

    #[test]
    fn plain_text_has_the_full_dto_shape() {
        let (topic, v) = emitted(&text("hi"));
        assert_eq!(topic, "wa://message");
        assert_eq!(
            v,
            json!({
                "id": "MSG1",
                "chatJid": CHAT,
                "senderJid": "100000012345678:3@lid",
                "fromMe": false,
                "timestamp": 1_700_000_000,
                "pushName": null,
                "text": "hi",
                "kind": "text",
                "thumbnail": null,
                "media": null,
                "quoted": null,
                "albumParentId": null,
                "serverId": null,
            })
        );
    }

    #[test]
    fn push_name_is_passed_when_present() {
        let mut i = info();
        i.push_name = "Ann".into();
        let out = outgoing(&text("hi"), &i).unwrap();
        assert_eq!(out.payload["pushName"], "Ann");
    }

    #[test]
    fn a_channel_post_carries_its_server_id() {
        let mut i = info();
        i.source.chat = "120363000000000001@newsletter".parse().unwrap();
        i.newsletter_server_id = Some(777);
        let out = outgoing(&text("post"), &i).unwrap();
        assert_eq!(out.payload["serverId"], 777);
    }

    fn failed(
        info: MessageInfo,
        unavailable_type: UnavailableType,
        mode: DecryptFailMode,
    ) -> Option<Outgoing> {
        undecryptable(
            &UndecryptableMessage::builder()
                .info(std::sync::Arc::new(info))
                .is_unavailable(unavailable_type != UnavailableType::Unknown)
                .unavailable_type(unavailable_type)
                .decrypt_fail_mode(mode)
                .build(),
        )
    }

    fn shown(info: MessageInfo) -> bool {
        failed(info, UnavailableType::Unknown, DecryptFailMode::Show).is_some()
    }

    #[test]
    fn an_undecryptable_message_is_a_placeholder_under_its_own_id() {
        let mut i = info();
        i.push_name = "Ann".into();
        i.source.is_from_me = true;
        let out = failed(i, UnavailableType::Unknown, DecryptFailMode::Show).unwrap();
        assert_eq!((out.topic, out.kind.as_str()), ("wa://message", "Message"));
        assert_eq!(
            out.payload,
            json!({
                "id": "MSG1",
                "chatJid": CHAT,
                "senderJid": "100000012345678:3@lid",
                "fromMe": true,
                "timestamp": 1_700_000_000,
                "pushName": "Ann",
                "text": null,
                "kind": "undecryptable",
                "thumbnail": null,
                "media": null,
                "quoted": null,
                "albumParentId": null,
                "serverId": null,
            })
        );
    }

    #[test]
    fn a_withheld_view_once_is_named_as_such() {
        for (unavailable_type, kind) in [
            (UnavailableType::ViewOnce, "view_once"),
            (UnavailableType::Hosted, "undecryptable"),
            (UnavailableType::Bot, "undecryptable"),
        ] {
            let out = failed(info(), unavailable_type, DecryptFailMode::Show).unwrap();
            assert_eq!(out.payload["kind"], kind);
        }
    }

    #[test]
    fn a_hidden_failure_emits_nothing() {
        assert!(failed(info(), UnavailableType::Unknown, DecryptFailMode::Hide).is_none());
        assert!(failed(info(), UnavailableType::ViewOnce, DecryptFailMode::Hide).is_none());
    }

    #[test]
    fn an_undecryptable_edit_or_revoke_emits_nothing() {
        for edit in [
            EditAttribute::MessageEdit,
            EditAttribute::PinInChat,
            EditAttribute::AdminEdit,
            EditAttribute::SenderRevoke,
            EditAttribute::AdminRevoke,
        ] {
            let mut i = info();
            i.edit = edit.clone();
            assert!(!shown(i), "{edit:?}");
        }
    }

    #[test]
    fn an_undecryptable_reaction_or_vote_emits_nothing() {
        let typed = |stanza: StanzaMessageType, poll_type: Option<PollType>| {
            let mut i = info();
            i.r#type = Some(stanza);
            let mut meta = MsgMetaInfo::default();
            meta.poll_type = poll_type;
            i.meta_info = Some(Box::new(meta));
            i
        };
        assert!(!shown(typed(StanzaMessageType::Reaction, None)));
        assert!(!shown(typed(StanzaMessageType::Poll, Some(PollType::Vote))));
        for (stanza, poll_type) in [
            (StanzaMessageType::Poll, Some(PollType::Creation)),
            (StanzaMessageType::Poll, None),
            (StanzaMessageType::Text, None),
            (StanzaMessageType::Media, None),
        ] {
            assert!(shown(typed(stanza, poll_type)));
        }
    }

    #[test]
    fn an_undecryptable_peer_message_emits_nothing() {
        let mut i = info();
        i.category = MessageCategory::Peer;
        assert!(!shown(i));
    }

    #[test]
    fn undecryptable_statuses_and_channel_posts_emit_nothing() {
        for chat in ["status@broadcast", "120363000000000001@newsletter"] {
            let mut i = info();
            i.source.chat = chat.parse().unwrap();
            assert!(!shown(i), "{chat}");
        }
    }

    #[test]
    fn extended_text_reply_carries_the_quote() {
        let mut ci = wa::ContextInfo::default();
        ci.stanza_id = Some("ORIG".into());
        ci.participant = Some(CHAT.into());
        ci.quoted_message = MessageField::some(text("earlier"));
        let mut e = wa::message::ExtendedTextMessage::default();
        e.text = Some("reply".into());
        e.context_info = MessageField::some(ci);
        let mut m = wa::Message::default();
        m.extended_text_message = MessageField::some(e);

        let (_, v) = emitted(&m);
        assert_eq!((&v["kind"], &v["text"]), (&json!("text"), &json!("reply")));
        assert_eq!(
            v["quoted"],
            json!({"id": "ORIG", "senderJid": CHAT, "text": "earlier", "kind": "text", "thumbnail": null})
        );
    }

    #[test]
    fn image_with_keys_has_a_descriptor() {
        let (_, v) = emitted(&image(true));
        assert_eq!((&v["kind"], &v["text"], &v["thumbnail"]), (&json!("image"), &json!("cap"), &json!("AQID")));
        assert_eq!(
            v["media"],
            json!({
                "kind": "image", "mimetype": "image/jpeg", "fileName": null,
                "width": 4, "height": 3, "durationSecs": null, "isAnimated": null,
                "descriptor": {
                    "directPath": "/v/path", "mediaKey": "//4=", "fileSha256": "AQ==",
                    "fileEncSha256": "Ag==", "fileLength": 5_000_000_000u64, "mediaType": "image",
                },
            })
        );
    }

    #[test]
    fn image_without_keys_keeps_only_the_thumbnail() {
        let (_, v) = emitted(&image(false));
        assert_eq!((&v["kind"], &v["media"], &v["thumbnail"]), (&json!("image"), &Value::Null, &json!("AQID")));
    }

    #[test]
    fn album_item_inside_a_device_sent_wrapper() {
        let mut a = wa::MessageAssociation::default();
        a.association_type = Some(wa::message_association::AssociationType::MEDIA_ALBUM);
        a.parent_message_key = key("ALBUM");
        let mut c = wa::MessageContextInfo::default();
        c.message_association = MessageField::some(a);
        let mut child = wa::Message::default();
        child.associated_child_message = wrapped(image(true));
        child.message_context_info = MessageField::some(c);

        let (_, v) = emitted(&device_sent(child));
        assert_eq!((&v["kind"], &v["albumParentId"]), (&json!("image"), &json!("ALBUM")));
    }

    #[test]
    fn poll_lists_its_options() {
        let mut option = wa::message::poll_creation_message::Option::default();
        option.option_name = Some("yes".into());
        let mut p = wa::message::PollCreationMessage::default();
        p.name = Some("Q?".into());
        p.options = vec![option];
        let mut m = wa::Message::default();
        m.poll_creation_message_v3 = MessageField::some(p);

        let (_, v) = emitted(&m);
        assert_eq!((&v["kind"], &v["text"]), (&json!("poll"), &json!("Q?\n• yes")));
    }

    #[test]
    fn view_once_and_ephemeral_wrappers_are_peeled() {
        let mut once = wa::Message::default();
        once.view_once_message_v2 = wrapped(image(true));
        let mut m = wa::Message::default();
        m.ephemeral_message = wrapped(once);
        assert_eq!(emitted(&m).1["kind"], "image");
    }

    #[test]
    fn protocol_noise_and_attachments_emit_nothing() {
        let mut share = wa::Message::default();
        share.protocol_message = MessageField::some(protocol(
            wa::message::protocol_message::Type::APP_STATE_SYNC_KEY_SHARE,
        ));
        let mut secret = wa::Message::default();
        secret.secret_encrypted_message = MessageField::some(Default::default());
        let mut enc_reaction = wa::Message::default();
        enc_reaction.enc_reaction_message = MessageField::some(Default::default());
        let mut cover = wa::Message::default();
        cover.event_cover_image = wrapped(image(true));
        let mut option_image = wa::Message::default();
        option_image.poll_creation_option_image_message = wrapped(image(true));

        for m in [wa::Message::default(), share, secret, enc_reaction, cover, device_sent(option_image)] {
            assert!(outgoing(&m, &info()).is_none(), "{m:?}");
        }
    }

    #[test]
    fn revoke_patches_the_target() {
        let mut m = wa::Message::default();
        m.protocol_message = MessageField::some(protocol(wa::message::protocol_message::Type::REVOKE));
        assert_eq!(emitted(&m), ("wa://message/update", update("revoke", Value::Null)));
    }

    #[test]
    fn edit_patches_the_target_with_the_new_text() {
        let mut p = protocol(wa::message::protocol_message::Type::MESSAGE_EDIT);
        p.edited_message = MessageField::some(text("fixed"));
        let mut m = wa::Message::default();
        m.protocol_message = MessageField::some(p);
        assert_eq!(emitted(&m), ("wa://message/update", update("edit", json!("fixed"))));

        // Legacy edits arrive inside the edited_message wrapper.
        let mut outer = wa::Message::default();
        outer.edited_message = wrapped(m);
        assert_eq!(emitted(&outer), ("wa://message/update", update("edit", json!("fixed"))));
    }

    #[test]
    fn reaction_add_and_remove() {
        assert_eq!(emitted(&reaction(Some("+1"))), ("wa://message/update", update("reaction", json!("+1"))));
        for removed in [Some(""), None] {
            assert_eq!(emitted(&reaction(removed)), ("wa://message/update", update("reaction", json!(""))));
        }
    }

    #[test]
    fn only_a_server_stamped_revoke_is_marked_as_an_admins() {
        let mut revoke = wa::Message::default();
        revoke.protocol_message =
            MessageField::some(protocol(wa::message::protocol_message::Type::REVOKE));
        let mut info = info();
        info.source.sender_alt = Some("15551234567@s.whatsapp.net".parse().unwrap());
        for (edit, by_admin) in [
            (EditAttribute::AdminRevoke, true),
            (EditAttribute::SenderRevoke, false),
            (EditAttribute::Empty, false),
        ] {
            info.edit = edit;
            let payload = outgoing(&revoke, &info).unwrap().payload;
            assert_eq!(payload["byAdmin"], by_admin);
            assert_eq!(payload["senderAltJid"], "15551234567@s.whatsapp.net");
        }
        info.edit = EditAttribute::AdminRevoke;
        let reaction = outgoing(&reaction(Some("+1")), &info).unwrap().payload;
        assert_eq!(reaction["byAdmin"], false);
    }
}
