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
        .filter_map(|hsm| hsm.message)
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

    let (text, kind, thumbnail, media, quoted, album_parent_id) = match wmi.message.as_deref() {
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
    }
}
