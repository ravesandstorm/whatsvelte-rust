//! Messaging commands.

use std::sync::Arc;

use tauri::State;
use whatsapp_rust::wacore::proto_helpers::{build_quote_context, MessageExt};
use whatsapp_rust::waproto::protobuf::MessageField;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::wacore_binary::JidExt;
use whatsapp_rust::{EditRequest, Jid, MessageId, MessageRef, RevokeType};

use crate::dto::SendResultDto;
use crate::error::{ApiError, ApiResult};
use crate::session::SessionManager;

type Mgr<'a> = State<'a, Arc<SessionManager>>;

fn parse_jid(s: &str) -> ApiResult<Jid> {
    s.parse::<Jid>()
        .map_err(|e| ApiError::InvalidJid(format!("{s}: {e}")))
}

/// `sender` is the author of the target message. It is required for another
/// user's group or status message and ignored in DM message keys.
fn message_ref<'a>(
    chat: &'a Jid,
    id: &str,
    sender: Option<&'a Jid>,
    from_me: bool,
) -> ApiResult<MessageRef<'a>> {
    let id = MessageId::new(id).map_err(ApiError::library)?;
    MessageRef::new(chat, id, sender, from_me).map_err(ApiError::library)
}

fn reply_message(
    text: String,
    quoted_id: String,
    quoted_sender: String,
    quoted_text: Option<String>,
) -> wa::Message {
    let mut extended = wa::message::ExtendedTextMessage::default();
    extended.text = Some(text);
    let mut msg = wa::Message::default();
    msg.extended_text_message = MessageField::some(extended);

    let mut quoted = wa::Message::default();
    quoted.conversation = quoted_text.filter(|s| !s.is_empty());
    msg.set_context_info(build_quote_context(quoted_id, quoted_sender, &quoted));
    msg
}

fn edit_content(new_text: String) -> wa::Message {
    let mut msg = wa::Message::default();
    msg.conversation = Some(new_text);
    msg
}

/// No participant means the message is our own.
fn revoke_type(participant: Option<&str>) -> ApiResult<RevokeType> {
    Ok(match participant {
        Some(p) => RevokeType::Admin {
            original_sender: parse_jid(p)?,
        },
        None => RevokeType::Sender,
    })
}

/// Send a plain text message to a JID (user or group).
#[tauri::command]
pub async fn send_text(
    jid: String,
    text: String,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<SendResultDto> {
    let (id, session) = mgr.session(session_id).await?;
    let to = parse_jid(&jid)?;
    let result = session
        .client
        .send_text(to, text)
        .await
        .map_err(ApiError::library)?;
    Ok(SendResultDto {
        session_id: id,
        message_id: result.message_id.to_string(),
        to: result.to.to_string(),
    })
}

/// Send a text reply that quotes an existing message. The quoted preview is a
/// best-effort text snapshot (the backend keeps no message store to reconstruct
/// the original proto); the `quotedId` is what actually links the reply.
#[tauri::command]
pub async fn send_reply(
    jid: String,
    text: String,
    quoted_id: String,
    quoted_sender: String,
    quoted_text: Option<String>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<SendResultDto> {
    let (id, session) = mgr.session(session_id).await?;
    let to = parse_jid(&jid)?;

    let msg = reply_message(text, quoted_id, quoted_sender, quoted_text);

    let result = session
        .client
        .send_message(to, msg)
        .await
        .map_err(ApiError::library)?;
    Ok(SendResultDto {
        session_id: id,
        message_id: result.message_id.to_string(),
        to: result.to.to_string(),
    })
}

/// Edit one of our own text messages in place. The returned `message_id` is the
/// edited message's, not that of the edit stanza. Community announcement groups
/// are rejected: their edits need the original message secret.
#[tauri::command]
pub async fn edit_message(
    jid: String,
    original_id: String,
    new_text: String,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<SendResultDto> {
    let (id, session) = mgr.session(session_id).await?;
    let to = parse_jid(&jid)?;
    let target = message_ref(&to, &original_id, None, true)?;
    session
        .client
        .edit_message(EditRequest::new(target, edit_content(new_text)))
        .await
        .map_err(ApiError::library)?;
    Ok(SendResultDto {
        session_id: id,
        message_id: original_id,
        to: to.to_string(),
    })
}

/// React to a message with an emoji (empty string removes our reaction). For a
/// group message, pass the target's sender as `participant`.
#[tauri::command]
pub async fn send_reaction(
    jid: String,
    target_id: String,
    from_me: bool,
    emoji: String,
    participant: Option<String>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    let chat = parse_jid(&jid)?;
    let sender = participant.as_deref().map(parse_jid).transpose()?;
    let target = message_ref(&chat, &target_id, sender.as_ref(), from_me)?;
    session
        .client
        .send_reaction(&target, &emoji)
        .await
        .map_err(ApiError::library)?;
    Ok(())
}

/// Delete a message for everyone (revoke). For your own message pass
/// `participant: None`; as a group admin deleting another user's message, pass
/// that user's JID (as-is, no LID→PN canonicalization) as `participant`.
#[tauri::command]
pub async fn revoke_message(
    jid: String,
    message_id: String,
    participant: Option<String>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    let to = parse_jid(&jid)?;
    let revoke_type = revoke_type(participant.as_deref())?;
    session
        .client
        .revoke_message_raw(to, message_id, revoke_type)
        .await
        .map_err(ApiError::library)?;
    Ok(())
}

/// Delete a message locally only ("delete for me"). For a group message or
/// status from someone else, pass their JID as `participant`.
#[tauri::command]
pub async fn delete_for_me(
    jid: String,
    message_id: String,
    from_me: bool,
    participant: Option<String>,
    timestamp: Option<i64>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    let chat = parse_jid(&jid)?;
    // The library can't sync this for channel posts; the UI has already removed
    // the post here, which is all "for me" can mean.
    if chat.is_newsletter() {
        return Ok(());
    }
    let sender = participant.as_deref().map(parse_jid).transpose()?;
    let target = message_ref(&chat, &message_id, sender.as_ref(), from_me)?;
    session
        .client
        .chat_actions()
        .delete_message_for_me(&target, false, timestamp)
        .await
        .map_err(ApiError::library)?;
    Ok(())
}

/// Send read receipts for specific message ids (viewport-driven). For group
/// messages pass the message's sender; for DMs/status pass `None`.
#[tauri::command]
pub async fn mark_read_messages(
    jid: String,
    sender: Option<String>,
    message_ids: Vec<String>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<()> {
    if message_ids.is_empty() {
        return Ok(());
    }
    let (_, session) = mgr.session(session_id).await?;
    let chat = parse_jid(&jid)?;
    let sender_jid = match sender {
        Some(s) => Some(parse_jid(&s)?),
        None => None,
    };
    let ids: Vec<&str> = message_ids.iter().map(String::as_str).collect();
    session
        .client
        .mark_as_read(&chat, sender_jid.as_ref(), &ids)
        .await
        .map_err(ApiError::library)
}

/// Mark a chat as read (clears the unread badge for the whole chat).
#[tauri::command]
pub async fn mark_read(
    jid: String,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    let chat = parse_jid(&jid)?;
    session
        .client
        .chat_actions()
        .mark_chat_as_read(&chat, true, None)
        .await
        .map_err(ApiError::library)
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::wacore::proto_helpers::build_reaction_message;

    const DM: &str = "15550001111@s.whatsapp.net";
    const LID_DM: &str = "100000000000001@lid";
    const GROUP: &str = "120363000000000001@g.us";
    const AUTHOR: &str = "15550002222@s.whatsapp.net";

    fn jid(s: &str) -> Jid {
        s.parse().unwrap()
    }

    fn key(chat: &str, sender: Option<&str>, from_me: bool) -> wa::MessageKey {
        let chat = jid(chat);
        let sender = sender.map(jid);
        message_ref(&chat, "ID1", sender.as_ref(), from_me)
            .unwrap()
            .to_raw_key()
    }

    fn reply_context(msg: &wa::Message) -> &wa::ContextInfo {
        let extended = msg.extended_text_message.as_option().unwrap();
        assert_eq!(extended.text.as_deref(), Some("answer"));
        extended.context_info.as_option().unwrap()
    }

    #[test]
    fn reply_quotes_id_participant_and_text() {
        let msg = reply_message(
            "answer".into(),
            "Q1".into(),
            "15550002222:7@s.whatsapp.net".into(),
            Some("question".into()),
        );
        let ctx = reply_context(&msg);
        assert_eq!(ctx.stanza_id.as_deref(), Some("Q1"));
        assert_eq!(
            ctx.participant.as_deref(),
            Some("15550002222:7@s.whatsapp.net")
        );
        let quoted = ctx.quoted_message.as_option().unwrap();
        assert_eq!(quoted.conversation.as_deref(), Some("question"));
    }

    #[test]
    fn reply_without_quoted_text_still_carries_an_empty_quote() {
        for text in [None, Some(String::new())] {
            let msg = reply_message("answer".into(), "Q1".into(), AUTHOR.into(), text);
            let ctx = reply_context(&msg);
            assert_eq!(ctx.stanza_id.as_deref(), Some("Q1"));
            let quoted = ctx.quoted_message.as_option().unwrap();
            assert_eq!(quoted.conversation, None);
        }
    }

    #[test]
    fn dm_keys_never_name_a_participant() {
        for chat in [DM, LID_DM] {
            for from_me in [true, false] {
                let key = key(chat, Some(AUTHOR), from_me);
                assert_eq!(key.remote_jid.as_deref(), Some(chat));
                assert_eq!(key.id.as_deref(), Some("ID1"));
                assert_eq!(key.from_me, Some(from_me));
                assert_eq!(key.participant, None);
            }
        }
    }

    #[test]
    fn group_key_for_another_member_names_them() {
        let key = key(GROUP, Some(AUTHOR), false);
        assert_eq!(key.from_me, Some(false));
        assert_eq!(key.participant.as_deref(), Some(AUTHOR));
    }

    #[test]
    fn own_group_target_needs_no_sender() {
        assert_eq!(key(GROUP, None, true).from_me, Some(true));
    }

    #[test]
    fn another_members_group_or_status_target_needs_a_sender() {
        for chat in [GROUP, "status@broadcast"] {
            assert!(message_ref(&jid(chat), "ID1", None, false).is_err());
        }
    }

    #[test]
    fn empty_target_id_is_rejected() {
        assert!(message_ref(&jid(DM), "", None, true).is_err());
    }

    #[test]
    fn delete_for_me_receipt_sender_depends_on_chat() {
        // The library builds the sync index from these.
        let (group, dm, author) = (jid(GROUP), jid(DM), jid(AUTHOR));
        let other = message_ref(&group, "ID1", Some(&author), false).unwrap();
        assert_eq!(other.receipt_sender(), Some(&author));
        let direct = message_ref(&dm, "ID1", None, false).unwrap();
        assert_eq!(direct.receipt_sender(), None);
        assert!(!direct.from_me());
        let own = message_ref(&group, "ID1", None, true).unwrap();
        assert_eq!(own.receipt_sender(), None);
        assert!(own.from_me());
    }

    #[test]
    fn empty_emoji_stays_an_explicit_removal() {
        for emoji in ["\u{1F44D}", ""] {
            let msg = build_reaction_message(key(GROUP, Some(AUTHOR), false), emoji, 1);
            let reaction = msg.reaction_message.as_option().unwrap();
            assert_eq!(reaction.text.as_deref(), Some(emoji));
        }
    }

    #[test]
    fn edit_content_is_plain_text_and_targets_our_message() {
        assert_eq!(
            edit_content("new".into()).conversation.as_deref(),
            Some("new")
        );
        let chat = jid(GROUP);
        let target = message_ref(&chat, "ID1", None, true).unwrap();
        assert!(target.require_own().is_ok());
        assert!(target.require_chat_operation().is_ok());
    }

    #[test]
    fn revoke_is_own_without_participant_and_admin_with_one() {
        assert_eq!(revoke_type(None).unwrap(), RevokeType::Sender);
        assert_eq!(
            revoke_type(Some(AUTHOR)).unwrap(),
            RevokeType::Admin {
                original_sender: jid(AUTHOR)
            }
        );
        assert!(matches!(
            revoke_type(Some("15550002222@nowhere")),
            Err(ApiError::InvalidJid(_))
        ));
    }
}
