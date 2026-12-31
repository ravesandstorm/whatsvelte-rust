//! Messages the server refuses. A send resolves as soon as it is written to the
//! socket, so a refusal only ever shows up later, as an ack carrying an error.

use std::collections::VecDeque;

use serde_json::json;
use whatsapp_rust::wacore::types::events::ServerAck;

use super::Outgoing;

/// Accepted ids remembered; repairs follow the first ack closely.
const ACCEPTED_MAX: usize = 512;

/// The library may resend an accepted message under the same id, to reach a
/// device it missed. A refusal of that repair doesn't unsend the message, so
/// accepted ids are remembered and only a first refusal is reported.
#[derive(Default)]
pub(super) struct Acks {
    accepted: VecDeque<String>,
}

impl Acks {
    pub(super) fn outgoing(&mut self, ack: &ServerAck) -> Option<Outgoing> {
        if ack.class.as_deref() != Some("message") || self.accepted.contains(&ack.id) {
            return None;
        }
        let Some(code) = &ack.error else {
            if self.accepted.len() == ACCEPTED_MAX {
                self.accepted.pop_front();
            }
            self.accepted.push_back(ack.id.clone());
            return None;
        };
        Some(Outgoing::new(
            "wa://message/refused",
            "MessageRefused",
            json!({ "messageId": ack.id, "code": code }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ack(id: &str, class: &str, error: Option<&str>) -> ServerAck {
        ServerAck::builder()
            .id(id.to_string())
            .class(class.to_string())
            .maybe_error(error.map(str::to_string))
            .build()
    }

    #[test]
    fn a_refused_message_is_reported_with_its_code() {
        let out = Acks::default().outgoing(&ack("A", "message", Some("463"))).unwrap();
        assert_eq!(out.topic, "wa://message/refused");
        assert_eq!(out.payload, json!({ "messageId": "A", "code": "463" }));
    }

    #[test]
    fn accepted_messages_and_other_stanzas_are_not() {
        let mut acks = Acks::default();
        assert!(acks.outgoing(&ack("A", "message", None)).is_none());
        assert!(acks.outgoing(&ack("B", "receipt", Some("500"))).is_none());
    }

    #[test]
    fn a_refused_resend_of_an_accepted_message_is_not() {
        let mut acks = Acks::default();
        acks.outgoing(&ack("A", "message", None));
        assert!(acks.outgoing(&ack("A", "message", Some("479"))).is_none());
    }

    #[test]
    fn remembered_ids_are_bounded() {
        let mut acks = Acks::default();
        for i in 0..ACCEPTED_MAX + 10 {
            acks.outgoing(&ack(&i.to_string(), "message", None));
        }
        assert_eq!(acks.accepted.len(), ACCEPTED_MAX);
    }
}
