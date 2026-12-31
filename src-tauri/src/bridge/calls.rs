//! Incoming calls: `wa://call`, sent only while a call is ringing.

use serde_json::json;
use whatsapp_rust::wacore::types::call::{CallAction, IncomingCall};

use super::Outgoing;

/// `None` unless this is the start of a call that can still be answered.
pub(super) fn outgoing(call: &IncomingCall) -> Option<Outgoing> {
    // Replayed or already over: nothing to ring for.
    if call.offline || call.offer_state.is_ended() {
        return None;
    }
    let (call_id, from, video, group) = match &call.action {
        CallAction::Offer {
            call_id,
            call_creator,
            caller_pn,
            is_video,
            group_jid,
            ..
        } => (call_id, caller_pn.as_ref().unwrap_or(call_creator), *is_video, group_jid.is_some()),
        CallAction::OfferNotice {
            call_id,
            call_creator,
            is_video,
            is_group,
        } => (call_id, call_creator, *is_video, *is_group),
        _ => return None,
    };
    Some(Outgoing::new(
        "wa://call",
        "IncomingCall",
        json!({
            "callId": call_id,
            "from": from.to_non_ad().to_string(),
            "fromName": call.notify,
            "video": video,
            "group": group,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use whatsapp_rust::Jid;
    use whatsapp_rust::wacore::types::call::OfferState;

    use super::*;

    const LID: &str = "100000000000001:4@lid";
    const PN: &str = "15550001111:4@s.whatsapp.net";

    fn jid(s: &str) -> Jid {
        s.parse().unwrap()
    }

    fn offer(caller_pn: Option<&str>, is_video: bool, group_jid: Option<&str>) -> CallAction {
        CallAction::Offer {
            call_id: "CALL".into(),
            call_creator: jid(LID),
            caller_pn: caller_pn.map(jid),
            caller_country_code: None,
            device_class: None,
            joinable: false,
            is_video,
            audio: Vec::new(),
            group_jid: group_jid.map(jid),
        }
    }

    fn notice() -> CallAction {
        CallAction::OfferNotice {
            call_id: "CALL".into(),
            call_creator: jid(LID),
            is_video: true,
            is_group: true,
        }
    }

    fn call(action: CallAction, offline: bool, offer_state: OfferState) -> IncomingCall {
        IncomingCall::builder()
            .from(jid(LID))
            .stanza_id("STANZA".into())
            .notify("Ann".into())
            .offline(offline)
            .offer_state(offer_state)
            .action(action)
            .build()
    }

    fn live(action: CallAction) -> Value {
        let out = outgoing(&call(action, false, OfferState::Live)).expect("rings");
        assert_eq!((out.topic, out.kind.as_str()), ("wa://call", "IncomingCall"));
        out.payload
    }

    #[test]
    fn a_live_offer_is_flat_and_prefers_the_phone_number() {
        assert_eq!(
            live(offer(Some(PN), false, None)),
            json!({
                "callId": "CALL",
                "from": "15550001111@s.whatsapp.net",
                "fromName": "Ann",
                "video": false,
                "group": false,
            })
        );
        let payload = live(offer(None, true, Some("120363000000000001@g.us")));
        assert_eq!(payload["from"], "100000000000001@lid");
        assert_eq!((&payload["video"], &payload["group"]), (&json!(true), &json!(true)));
    }

    #[test]
    fn a_group_notice_rings_too() {
        let payload = live(notice());
        assert_eq!(payload["from"], "100000000000001@lid");
        assert_eq!((&payload["video"], &payload["group"]), (&json!(true), &json!(true)));
    }

    #[test]
    fn a_missing_name_is_null() {
        let mut unnamed = call(offer(None, false, None), false, OfferState::Live);
        unnamed.notify = None;
        assert_eq!(outgoing(&unnamed).unwrap().payload["fromName"], Value::Null);
    }

    #[test]
    fn offline_and_ended_offers_do_not_ring() {
        for action in [offer(Some(PN), false, None), notice()] {
            assert!(outgoing(&call(action.clone(), true, OfferState::Live)).is_none());
            let ended = OfferState::Ended { terminate_reason: None };
            assert!(outgoing(&call(action, false, ended)).is_none());
        }
    }

    #[test]
    fn other_call_actions_emit_nothing() {
        let (call_id, call_creator) = ("CALL".to_string(), jid(LID));
        for action in [
            CallAction::PreAccept {
                call_id: call_id.clone(),
                call_creator: call_creator.clone(),
                audio: Vec::new(),
            },
            CallAction::Accept {
                call_id: call_id.clone(),
                call_creator: call_creator.clone(),
                audio: Vec::new(),
            },
            CallAction::Reject {
                call_id: call_id.clone(),
                call_creator: call_creator.clone(),
                reason: None,
            },
            CallAction::Terminate {
                call_id: call_id.clone(),
                call_creator: call_creator.clone(),
                reason: None,
                duration: None,
                audio_duration: None,
            },
            CallAction::RelayLatency { call_id, call_creator },
        ] {
            assert!(outgoing(&call(action, false, OfferState::Live)).is_none());
        }
    }
}
