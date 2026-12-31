//! Bridges the whatsapp-rust `Event` bus to Tauri events.
//!
//! Each library `Event` is re-emitted once, on its per-kind topic
//! (`wa://message`, `wa://auth/qr`, …). Every payload is wrapped with
//! `sessionId` so a multi-session frontend knows the account.
//!
//! The bridge subscribes only to the event kinds the UI consumes
//! ([`BridgeHandler`]), so the library never builds — and the unbounded
//! channel never queues — events that would just be dropped here (typing
//! indicators, presence, raw notifications, …). Debug builds subscribe to
//! everything and additionally mirror events onto the catch-all `wa://event`
//! for inspection; release builds skip that second serialization entirely.
//!
//! Each group of events is converted by its own module, which returns what to
//! emit as an [`Outgoing`]; this file only subscribes, routes and emits.
//!
//! Messages are normalized to `MessageDto` here so the frontend never parses
//! protobuf. History sync is decoded into per-conversation `wa://history` chunks.

use std::sync::Arc;

use async_channel::{Receiver, Sender};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use whatsapp_rust::prelude::{Event, EventKind};
use whatsapp_rust::wacore::stanza::groups::GroupNotificationAction;
use whatsapp_rust::wacore::types::events::{EventHandler, EventInterest};

use crate::dto::GroupNameDto;

mod chat_state;
mod acks;
mod calls;
mod connection;
mod content;
mod history;
mod jid;
mod messages;

// `send_media` describes what it just sent the same way inbound media is read.
pub(crate) use content::media_dto;

/// Catch-all topic: debug builds mirror every event here; in release only kinds
/// without a dedicated topic would land here, and those aren't subscribed to.
const GLOBAL_TOPIC: &str = "wa://event";

/// Mirror events onto [`GLOBAL_TOPIC`] (debug builds only — nothing in the UI
/// listens to it, and it doubles the per-event serialization cost).
const MIRROR_GLOBAL: bool = cfg!(debug_assertions);

/// Event kinds the bridge forwards in release builds: everything with a
/// dedicated topic except high-volume presence/typing, which the UI ignores.
const FORWARDED: &[EventKind] = &[
    EventKind::PairingQrCode,
    EventKind::PairingCode,
    EventKind::PairSuccess,
    EventKind::PairError,
    EventKind::LoggedOut,
    EventKind::Connected,
    EventKind::Disconnected,
    EventKind::Messages,
    EventKind::UndecryptableMessage,
    EventKind::Receipt,
    EventKind::HistorySync,
    EventKind::MuteUpdate,
    EventKind::PinUpdate,
    EventKind::ArchiveUpdate,
    EventKind::MarkChatAsReadUpdate,
    EventKind::DeleteMessageForMeUpdate,
    EventKind::ServerAck,
    EventKind::GroupUpdate,
    EventKind::ContactUpdated,
    EventKind::IncomingCall,
    EventKind::StreamError,
    EventKind::ConnectFailure,
    EventKind::TemporaryBan,
];

/// Library event handler feeding [`pump`]. Unlike the stock
/// `ChannelEventHandler` (which subscribes to every kind), it declares a narrow
/// interest so unwanted events are never materialized or queued.
pub struct BridgeHandler {
    tx: Sender<Arc<Event>>,
}

impl BridgeHandler {
    pub fn new() -> (Arc<Self>, Receiver<Arc<Event>>) {
        let (tx, rx) = async_channel::unbounded();
        (Arc::new(Self { tx }), rx)
    }
}

impl EventHandler for BridgeHandler {
    fn handle_event(&self, event: Arc<Event>) {
        let _ = self.tx.try_send(event);
    }

    fn interest(&self) -> EventInterest {
        if MIRROR_GLOBAL {
            EventInterest::ALL
        } else {
            EventInterest::of(FORWARDED)
        }
    }
}

/// Emit `envelope` on `topic`, plus the debug-only catch-all mirror.

/// One Tauri event ready to send, minus the session envelope.
struct Outgoing {
    topic: &'static str,
    kind: String,
    payload: Value,
}

impl Outgoing {
    fn new(topic: &'static str, kind: &str, payload: impl serde::Serialize) -> Self {
        Self {
            topic,
            kind: kind.to_string(),
            payload: serde_json::to_value(payload).unwrap_or(Value::Null),
        }
    }

    /// The library event as is: externally-tagged JSON (`{"Connected":null}`, …),
    /// disambiguated by `kind`.
    fn raw(topic: &'static str, event: &Event) -> Self {
        Self::new(topic, &format!("{:?}", event.kind()), event)
    }
}

/// Emit on the event's topic, plus the debug-only catch-all mirror.
fn emit(app: &AppHandle, session_id: &str, out: Outgoing) {
    let envelope = json!({
        "sessionId": session_id,
        "kind": out.kind,
        "payload": out.payload,
    });
    if MIRROR_GLOBAL && out.topic != GLOBAL_TOPIC {
        let _ = app.emit(GLOBAL_TOPIC, &envelope);
    }
    if out.topic != GLOBAL_TOPIC || MIRROR_GLOBAL {
        let _ = app.emit(out.topic, envelope);
    }
}

pub async fn pump(app: AppHandle, session_id: String, rx: Receiver<Arc<Event>>) {
    log::info!("[{session_id}] event bridge started");
    let mut acks = acks::Acks::default();
    while let Ok(event) = rx.recv().await {
        match event.as_ref() {
            Event::ServerAck(ack) => {
                if let Some(out) = acks.outgoing(ack) {
                    emit(&app, &session_id, out);
                }
            }
            // History sync is large and lazy; it is decoded off-thread and
            // emitted in per-conversation chunks.
            Event::HistorySync(lazy) => history::spawn_history_decode(&app, &session_id, lazy),
            other => {
                for out in convert(other) {
                    emit(&app, &session_id, out);
                }
            }
        }
    }
    log::info!("[{session_id}] event bridge stopped");
}

/// Everything to emit for one library event, in order.
fn convert(event: &Event) -> Vec<Outgoing> {
    match event {
        // An offline drain delivers many messages in one batch.
        Event::Messages(batch) => batch
            .iter()
            .filter_map(|m| messages::outgoing(&m.message, &m.info))
            .collect(),
        Event::UndecryptableMessage(u) => messages::undecryptable(u).into_iter().collect(),
        Event::IncomingCall(call) => calls::outgoing(call).into_iter().collect(),
        Event::Receipt(_)
        | Event::MuteUpdate(_)
        | Event::PinUpdate(_)
        | Event::ArchiveUpdate(_)
        | Event::MarkChatAsReadUpdate(_)
        | Event::DeleteMessageForMeUpdate(_) => chat_state::outgoing(event).into_iter().collect(),
        Event::GroupUpdate(update) => {
            let renamed = match &*update.action {
                GroupNotificationAction::Subject { subject, .. } => Some(Outgoing::new(
                    "wa://group/name",
                    "GroupName",
                    GroupNameDto { jid: update.group_jid.to_string(), name: subject.clone() },
                )),
                _ => None,
            };
            [Outgoing::raw(topic_for(event.kind()), event)].into_iter().chain(renamed).collect()
        }
        // Not serializable / too noisy for the UI; skip entirely.
        Event::Notification(_) | Event::RawNode(_) => Vec::new(),
        other => vec![
            connection::outgoing(other)
                .unwrap_or_else(|| Outgoing::raw(topic_for(other.kind()), other)),
        ],
    }
}

/// Topic of the events no module converts. Kinds without a dedicated topic fall
/// through to the catch-all only.
fn topic_for(kind: EventKind) -> &'static str {
    match kind {
        EventKind::Presence | EventKind::ChatPresence => "wa://presence",
        EventKind::GroupUpdate => "wa://group/update",
        EventKind::ContactUpdated => "wa://contact/update",
        _ => GLOBAL_TOPIC,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_read_is_forwarded_in_release_builds() {
        assert!(FORWARDED.contains(&EventKind::MarkChatAsReadUpdate));
    }

    #[test]
    fn undecryptable_messages_are_forwarded_in_release_builds() {
        assert!(FORWARDED.contains(&EventKind::UndecryptableMessage));
    }

    #[test]
    fn refused_sends_are_forwarded_in_release_builds() {
        assert!(FORWARDED.contains(&EventKind::ServerAck));
    }
}
