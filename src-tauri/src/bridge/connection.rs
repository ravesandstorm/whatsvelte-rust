//! Pairing and connection events: `wa://auth/*`, `wa://conn/state`,
//! `wa://error/stream`.

use serde_json::json;
use whatsapp_rust::prelude::Event;

use super::Outgoing;

/// `None` when `event` is not a pairing/connection event the UI is told about.
pub(super) fn outgoing(event: &Event) -> Option<Outgoing> {
    let topic = match event {
        // Flatten pairing events to the documented {code, timeoutSecs} shape
        // (otherwise they serialize externally-tagged and the UI can't read
        // `payload.code`).
        Event::PairingQrCode(pairing) => {
            return Some(Outgoing::new(
                "wa://auth/qr",
                "PairingQrCode",
                json!({ "code": pairing.code, "timeoutSecs": pairing.timeout.as_secs() }),
            ));
        }
        Event::PairingCode(pairing) => {
            return Some(Outgoing::new(
                "wa://auth/pair-code",
                "PairingCode",
                json!({ "code": pairing.code, "timeoutSecs": pairing.timeout.as_secs() }),
            ));
        }
        Event::PairSuccess(_) => "wa://auth/paired",
        // Only the reason: the event also carries the account's ids.
        Event::PairError(e) => {
            return Some(Outgoing::new(
                "wa://auth/pair-error",
                "PairError",
                json!({ "error": e.error }),
            ));
        }
        Event::LoggedOut(_) => "wa://auth/logged-out",
        Event::Connected(_) | Event::Disconnected(_) => "wa://conn/state",
        Event::StreamError(_) | Event::ConnectFailure(_) | Event::TemporaryBan(_) => {
            "wa://error/stream"
        }
        _ => return None,
    };
    Some(Outgoing::raw(topic, event))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use whatsapp_rust::wacore::types::events::{Connected, PairError, PairingCode, PairingQrCode};

    #[test]
    fn pairing_events_keep_the_flat_shape() {
        let qr = Event::PairingQrCode(
            PairingQrCode::builder()
                .code("qr".into())
                .timeout(Duration::from_secs(60))
                .build(),
        );
        let pair = Event::PairingCode(
            PairingCode::builder()
                .code("ABCD1234".into())
                .timeout(Duration::from_secs(180))
                .build(),
        );
        for (event, topic, kind, code, secs) in [
            (qr, "wa://auth/qr", "PairingQrCode", "qr", 60),
            (pair, "wa://auth/pair-code", "PairingCode", "ABCD1234", 180),
        ] {
            let out = outgoing(&event).unwrap();
            assert_eq!((out.topic, out.kind.as_str()), (topic, kind));
            assert_eq!(out.payload, json!({ "code": code, "timeoutSecs": secs }));
        }
    }

    #[test]
    fn pair_error_carries_only_the_reason() {
        let event = Event::PairError(
            PairError::builder()
                .id("15550001111@s.whatsapp.net".parse().unwrap())
                .lid("100000000000001@lid".parse().unwrap())
                .business_name("Shop".into())
                .platform("android".into())
                .error("bad signature".into())
                .build(),
        );
        let out = outgoing(&event).unwrap();
        assert_eq!((out.topic, out.kind.as_str()), ("wa://auth/pair-error", "PairError"));
        assert_eq!(out.payload, json!({ "error": "bad signature" }));
    }

    #[test]
    fn connection_events_go_to_the_state_topic() {
        let event = Event::Connected(Connected::builder().build());
        let out = outgoing(&event).unwrap();
        assert_eq!((out.topic, out.kind.as_str()), ("wa://conn/state", "Connected"));
    }
}
