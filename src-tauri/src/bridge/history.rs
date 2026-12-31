//! History sync: `wa://history`, one chunk per conversation.

use serde_json::json;
use tauri::{AppHandle, Emitter};
use whatsapp_rust::waproto::whatsapp as wa;

use super::content::{
    album_parent_of, classify, is_renderable, media_dto, quoted_dto, text_of, thumbnail_b64,
};
use super::jid::normalize_chat_jid;
use crate::dto::{ChatDto, HistoryDto, MessageDto};

/// Serializes history-sync decodes. A pairing delivers many `HistorySync`
/// events back to back; decoding them concurrently stacks every blob's inflate
/// window, protobufs and DTOs in memory at once. One at a time keeps the peak
/// at a single conversation. Held only on blocking-pool threads.
static HISTORY_DECODE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Decodes a `HistorySync` blob on a blocking thread (zlib + protobuf) and
/// emits one `wa://history` chunk per conversation *as it is decoded*, so the
/// whole sync is never materialized at once (only one conversation is alive).
pub(super) fn spawn_history_decode(
    app: &AppHandle,
    session_id: &str,
    lazy: &whatsapp_rust::wacore::types::events::LazyHistorySync,
) {
    // `Bytes` clone is a refcount bump, not a copy.
    let compressed = lazy.compressed_bytes().clone();
    let size = lazy.decompressed_size();
    let app = app.clone();
    let session_id = session_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        // A poisoned lock only means a previous decode panicked; the guarded
        // data is `()`, so it is always safe to continue.
        let _guard = HISTORY_DECODE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = stream_history(&compressed, size, |chunk| {
            let envelope = json!({
                "sessionId": session_id,
                "kind": "HistorySync",
                "payload": chunk,
            });
            let _ = app.emit("wa://history", envelope);
        });
        log::info!("[{session_id}] history sync decoded: {count} conversation(s)");
    });
}

/// Walks the history blob one conversation at a time, handing each converted
/// chunk to `emit` before decoding the next. Returns the conversation count.
fn stream_history(compressed: &[u8], size: usize, mut emit: impl FnMut(HistoryDto)) -> usize {
    use whatsapp_rust::wacore::history_sync::HistorySyncStream;
    let mut stream = HistorySyncStream::new(compressed, size as u64);
    let mut count = 0;
    loop {
        match stream.next_conversation() {
            Ok(Some(conv)) => {
                emit(convert_conversation(conv));
                count += 1;
            }
            Ok(None) => break,
            Err(e) => {
                log::warn!("history decode error: {e}");
                break;
            }
        }
    }
    count
}

fn convert_conversation(conv: wa::Conversation) -> HistoryDto {
    let chat_jid = normalize_chat_jid(&conv.id);
    let mut messages: Vec<MessageDto> = conv
        .messages
        .into_iter()
        .filter_map(|hsm| hsm.message.into_option())
        .map(|wmi| message_dto_history(&chat_jid, &wmi))
        .filter(is_renderable)
        .collect();

    // Newest message drives the chat preview + timestamp fallback.
    messages.sort_by_key(|m| m.timestamp);
    let last = messages.last();
    let last_message = last.and_then(|m| m.text.clone());
    let timestamp = conv
        .last_msg_timestamp
        .map(|t| t as i64)
        .or_else(|| last.map(|m| m.timestamp))
        .unwrap_or(0);

    let chat = ChatDto {
        jid: chat_jid,
        name: conv.name,
        last_message,
        timestamp,
        unread: conv.unread_count.unwrap_or(0),
    };
    HistoryDto {
        chats: vec![chat],
        messages,
    }
}

fn message_dto_history(chat_jid: &str, wmi: &wa::WebMessageInfo) -> MessageDto {
    let key = &wmi.key;
    let from_me = key.from_me.unwrap_or(false);
    let sender_jid = wmi
        .participant
        .clone()
        .or_else(|| key.participant.clone())
        .unwrap_or_else(|| if from_me { String::new() } else { chat_jid.to_string() });

    let (text, kind, thumbnail, media, quoted, album_parent_id) = match wmi.message.as_option() {
        Some(m) => (
            text_of(m),
            classify(m),
            thumbnail_b64(m),
            media_dto(m),
            quoted_dto(m),
            album_parent_of(m),
        ),
        None => (None, "other".to_string(), None, None, None, None),
    };

    MessageDto {
        id: key.id.clone().unwrap_or_default(),
        chat_jid: chat_jid.to_string(),
        sender_jid,
        from_me,
        timestamp: wmi.message_timestamp.unwrap_or(0) as i64,
        push_name: wmi.push_name.clone(),
        text,
        kind,
        thumbnail,
        media,
        quoted,
        album_parent_id,
        server_id: wmi.newsletter_server_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use whatsapp_rust::protobuf::{Message as _, MessageField};

    /// A zlib stream of uncompressed ("stored") deflate blocks; the crate has
    /// no compressor in reach.
    fn zlib_stored(data: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01];
        let mut blocks = data.chunks(0xFFFF).peekable();
        while let Some(block) = blocks.next() {
            out.push(u8::from(blocks.peek().is_none()));
            let len = block.len() as u16;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(!len).to_le_bytes());
            out.extend_from_slice(block);
        }
        let (a, b) = data.iter().fold((1u32, 0u32), |(a, b), &byte| {
            let a = (a + u32::from(byte)) % 65521;
            (a, (b + a) % 65521)
        });
        out.extend_from_slice(&((b << 16) | a).to_be_bytes());
        out
    }

    fn blob(conversations: Vec<wa::Conversation>) -> (Vec<u8>, usize) {
        let mut sync = wa::HistorySync::default();
        sync.conversations = conversations;
        let raw = sync.encode_to_vec();
        (zlib_stored(&raw), raw.len())
    }

    fn conversation(id: &str, messages: Vec<wa::WebMessageInfo>) -> wa::Conversation {
        let mut conv = wa::Conversation::default();
        conv.id = id.into();
        conv.messages = messages
            .into_iter()
            .map(|m| {
                let mut hsm = wa::HistorySyncMsg::default();
                hsm.message = MessageField::some(m);
                hsm
            })
            .collect();
        conv
    }

    fn info(id: &str, from_me: bool, timestamp: u64, text: Option<&str>) -> wa::WebMessageInfo {
        let mut key = wa::MessageKey::default();
        key.id = Some(id.into());
        key.from_me = Some(from_me);
        let mut wmi = wa::WebMessageInfo::default();
        wmi.key = MessageField::some(key);
        wmi.message_timestamp = Some(timestamp);
        if let Some(text) = text {
            let mut msg = wa::Message::default();
            msg.conversation = Some(text.into());
            wmi.message = MessageField::some(msg);
        }
        wmi
    }

    fn run(compressed: &[u8], size: usize) -> Vec<Value> {
        let mut chunks = Vec::new();
        let count = stream_history(compressed, size, |chunk| {
            chunks.push(serde_json::to_value(chunk).unwrap());
        });
        assert_eq!(count, chunks.len());
        chunks
    }

    fn keys(value: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        keys
    }

    #[test]
    fn emits_one_chunk_per_conversation_with_the_ui_shape() {
        let mut incoming = info("in", false, 100, Some("hello"));
        incoming.push_name = Some("Alice".into());
        let mut dm = conversation(
            "111@s.whatsapp.net",
            vec![info("out", true, 200, Some("newest")), incoming],
        );
        dm.name = Some("Alice A".into());
        dm.unread_count = Some(3);
        dm.last_msg_timestamp = Some(250);

        let mut by_info = info("g1", false, 300, Some("first"));
        by_info.participant = Some("222@s.whatsapp.net".into());
        let mut by_key = info("g2", false, 400, Some("second"));
        by_key.key.get_or_insert_default().participant = Some("333@s.whatsapp.net".into());
        let mut group = conversation("999@g.us", vec![by_info, by_key]);
        let mut member = wa::GroupParticipant::default();
        member.user_jid = "222@s.whatsapp.net".into();
        group.participant = vec![member];

        let empty = conversation("444@s.whatsapp.net", Vec::new());

        let mut stub = info("stub", false, 500, None);
        stub.message_stub_type = Some(wa::web_message_info::StubType::GROUP_CREATE);
        let stubbed = conversation("555@g.us", vec![stub]);

        let (compressed, size) = blob(vec![dm, group, empty, stubbed]);
        let chunks = run(&compressed, size);
        assert_eq!(chunks.len(), 4);

        let dm = &chunks[0];
        assert_eq!(keys(dm), ["chats", "messages"]);
        assert_eq!(
            dm["chats"],
            json!([{
                "jid": "111@s.whatsapp.net",
                "name": "Alice A",
                "lastMessage": "newest",
                "timestamp": 250,
                "unread": 3,
            }])
        );
        assert_eq!(
            keys(&dm["messages"][0]),
            [
                "albumParentId", "chatJid", "fromMe", "id", "kind", "media", "pushName",
                "quoted", "senderJid", "serverId", "text", "thumbnail", "timestamp",
            ]
        );
        assert_eq!(dm["messages"][0]["id"], "in");
        assert_eq!(dm["messages"][0]["senderJid"], "111@s.whatsapp.net");
        assert_eq!(dm["messages"][0]["pushName"], "Alice");
        assert_eq!(dm["messages"][0]["timestamp"], 100);
        assert_eq!(dm["messages"][1]["id"], "out");
        assert_eq!(dm["messages"][1]["fromMe"], true);
        assert_eq!(dm["messages"][1]["senderJid"], "");

        let group = &chunks[1];
        assert_eq!(group["chats"][0]["timestamp"], 400);
        assert_eq!(group["chats"][0]["lastMessage"], "second");
        assert_eq!(group["chats"][0]["unread"], 0);
        assert_eq!(group["messages"][0]["senderJid"], "222@s.whatsapp.net");
        assert_eq!(group["messages"][1]["senderJid"], "333@s.whatsapp.net");

        for chunk in &chunks[2..] {
            assert_eq!(chunk["chats"][0]["timestamp"], 0);
            assert_eq!(chunk["chats"][0]["lastMessage"], Value::Null);
            assert_eq!(chunk["messages"], json!([]));
        }
    }

    #[test]
    fn a_channel_post_keeps_its_server_id() {
        let mut wmi = info("p", false, 1, Some("post"));
        wmi.newsletter_server_id = Some(777);
        let chat = "120363000000000001@newsletter";
        assert_eq!(message_dto_history(chat, &wmi).server_id, Some(777));
    }

    #[test]
    fn truncated_blob_keeps_the_conversations_already_decoded() {
        let long = "x".repeat(4096);
        let (compressed, size) = blob(vec![
            conversation("111@s.whatsapp.net", vec![info("a", false, 1, Some("kept"))]),
            conversation("222@s.whatsapp.net", vec![info("b", false, 2, Some(&long))]),
        ]);
        let chunks = run(&compressed[..compressed.len() / 2], size);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0]["messages"][0]["text"], "kept");
    }
}
