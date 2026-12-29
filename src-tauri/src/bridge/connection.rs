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
        Event::PairingQrCode { code, timeout } => {
            return Some(Outgoing::new(
                "wa://auth/qr",
                "PairingQrCode",
                json!({ "code": code, "timeoutSecs": timeout.as_secs() }),
            ));
        }
        Event::PairingCode { code, timeout } => {
            return Some(Outgoing::new(
                "wa://auth/pair-code",
                "PairingCode",
                json!({ "code": code, "timeoutSecs": timeout.as_secs() }),
            ));
        }
        Event::PairSuccess(_) => "wa://auth/paired",
        Event::PairError(_) => "wa://auth/pair-error",
        Event::LoggedOut(_) => "wa://auth/logged-out",
        Event::Connected(_) | Event::Disconnected(_) => "wa://conn/state",
        Event::StreamError(_) | Event::ConnectFailure(_) | Event::TemporaryBan(_) => {
            "wa://error/stream"
        }
        _ => return None,
    };
    Some(Outgoing::raw(topic, event))
}
