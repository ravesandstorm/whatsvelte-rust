//! Live inbound messages: `wa://message` and `wa://message/update`.

use whatsapp_rust::prelude::MessageInfo;
use whatsapp_rust::wacore::proto_helpers::MessageExt;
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
    if msg.get_base_message().secret_encrypted_message.is_some() {
        return None;
    }
    let dto = message_dto_live(msg, info);
    // Our own phone's device-to-device protocol traffic (app-state key shares,
    // history-sync notices, PDO responses, …) and album headers arrive as
    // messages in the self chat. The library has already acted on them; there is
    // nothing to show.
    is_renderable(&dto).then(|| Outgoing::new("wa://message", "Message", dto))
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
        from_me: info.source.is_from_me,
        timestamp: info.timestamp.timestamp(),
    };

    if let Some(pm) = base.protocol_message.as_ref() {
        let target_id = pm.key.as_ref().and_then(|k| k.id.clone()).unwrap_or_default();
        if pm.r#type == Some(PmType::Revoke as i32) {
            return Some(make("revoke", target_id, None));
        }
        if pm.r#type == Some(PmType::MessageEdit as i32) {
            let text = pm.edited_message.as_deref().and_then(text_of);
            return Some(make("edit", target_id, text));
        }
    }

    if let Some(rm) = base.reaction_message.as_ref() {
        let target_id = rm.key.as_ref().and_then(|k| k.id.clone()).unwrap_or_default();
        // An empty/absent emoji means the reaction was removed.
        return Some(make("reaction", target_id, Some(rm.text.clone().unwrap_or_default())));
    }

    None
}

fn message_dto_live(msg: &wa::Message, info: &MessageInfo) -> MessageDto {
    let push_name = (!info.push_name.is_empty()).then(|| info.push_name.clone());
    MessageDto {
        id: info.id.clone(),
        chat_jid: normalize_chat_jid(&info.source.chat.to_string()),
        sender_jid: info.source.sender.to_string(),
        from_me: info.source.is_from_me,
        timestamp: info.timestamp.timestamp(),
        push_name,
        text: text_of(msg),
        kind: classify(msg),
        thumbnail: thumbnail_b64(msg),
        media: media_dto(msg),
        quoted: quoted_dto(msg),
        album_parent_id: album_parent_of(msg),
    }
}
