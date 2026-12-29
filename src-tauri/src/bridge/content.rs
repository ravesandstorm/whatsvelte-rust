//! Reads the content of a `wa::Message`: text, kind, media, thumbnail, quote.
//!
//! Pure functions with no knowledge of how the message arrived, so live messages
//! (`messages.rs`) and history (`history.rs`) render identically.

use std::sync::OnceLock;

use base64::Engine;
use whatsapp_rust::wacore::proto_helpers::MessageExt;
use whatsapp_rust::waproto::whatsapp as wa;

use crate::dto::{MediaDescriptorDto, MediaDto, MessageDto, QuotedDto};

/// Whether a message has anything for the UI to draw. Protocol / control
/// payloads (and history-sync system stubs, which carry no message at all)
/// classify as "other" with no text or media.
pub(super) fn is_renderable(m: &MessageDto) -> bool {
    m.kind != "other" || m.text.is_some() || m.media.is_some() || m.thumbnail.is_some()
}

/// The parent message id when `msg` is an item of a media album. The album
/// association sits in `messageContextInfo`, which WA lifts to the outermost
/// message when wrapping the item (`associatedChildMessage`), so check each
/// layer on the way in.
pub(super) fn album_parent_of(msg: &wa::Message) -> Option<String> {
    use wa::message_association::AssociationType;
    let mut cur = Some(msg);
    while let Some(m) = cur {
        let assoc = m
            .message_context_info
            .as_option()
            .and_then(|c| c.message_association.as_option());
        if let Some(a) = assoc
            && a.association_type == Some(AssociationType::MEDIA_ALBUM)
            && let Some(id) = a.parent_message_key.as_option().and_then(|k| k.id.clone())
        {
            return Some(id);
        }
        cur = m
            .device_sent_message
            .as_option()
            .and_then(|d| d.message.as_option())
            .or_else(|| {
                m.associated_child_message
                    .as_option()
                    .and_then(|f| f.message.as_option())
            });
    }
    None
}

/// The payload to render: `get_base_message()` peels every chat wrapper. It also
/// peels poll-option images and event covers, which are attachments of another
/// message rather than chat messages, so those read as empty and stay hidden.
fn unwrap_wrappers(msg: &wa::Message) -> &wa::Message {
    static EMPTY: OnceLock<wa::Message> = OnceLock::new();
    let mut cur = Some(msg);
    while let Some(m) = cur {
        if m.poll_creation_option_image_message.is_set() || m.event_cover_image.is_set() {
            return EMPTY.get_or_init(Default::default);
        }
        cur = m
            .device_sent_message
            .as_option()
            .and_then(|d| d.message.as_option())
            .or_else(|| {
                m.ephemeral_message
                    .as_option()
                    .and_then(|f| f.message.as_option())
            });
    }
    msg.get_base_message()
}

pub(super) fn text_of(msg: &wa::Message) -> Option<String> {
    let base = unwrap_wrappers(msg);
    base.text_content()
        .or_else(|| base.get_caption())
        .map(str::to_string)
        // Business / interactive variants (buttons, lists, templates, polls, …)
        // aren't covered by text_content/caption — extract their readable text so
        // they never render as a bare "[other]" placeholder.
        .or_else(|| structured_text(base))
}

pub(super) fn classify(msg: &wa::Message) -> String {
    let b = unwrap_wrappers(msg);
    let k = if b.conversation.is_some() || b.extended_text_message.is_set() {
        "text"
    } else if b.image_message.is_set() {
        "image"
    } else if b.video_message.is_set() || b.ptv_message.is_set() {
        "video"
    } else if b.audio_message.is_set() {
        "audio"
    } else if b.document_message.is_set() {
        "document"
    } else if b.sticker_message.is_set() {
        "sticker"
    } else if b.buttons_message.is_set() || b.buttons_response_message.is_set() {
        "buttons"
    } else if b.list_message.is_set() || b.list_response_message.is_set() {
        "list"
    } else if b.interactive_message.is_set() || b.interactive_response_message.is_set() {
        "interactive"
    } else if b.template_message.is_set()
        || b.template_button_reply_message.is_set()
        || b.highly_structured_message.is_set()
    {
        "template"
    } else if b.poll_creation_message.is_set()
        || b.poll_creation_message_v2.is_set()
        || b.poll_creation_message_v3.is_set()
    {
        "poll"
    } else if b.order_message.is_set() {
        "order"
    } else if b.product_message.is_set() {
        "product"
    } else if b.contact_message.is_set() {
        "contact"
    } else if b.location_message.is_set() {
        "location"
    } else {
        "other"
    };
    k.to_string()
}

/// Best-effort human-readable text for interactive / business message variants
/// that `text_content()` doesn't cover. Choices (list rows, poll options) are
/// encoded as `•` bullet lines so the bubble can render them verbatim.
fn structured_text(b: &wa::Message) -> Option<String> {
    // Buttons: prompt (+ footer).
    if let Some(m) = b.buttons_message.as_option() {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = m.content_text.clone() {
            parts.push(t);
        }
        if let Some(t) = m.footer_text.clone() {
            parts.push(t);
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(m) = b.buttons_response_message.as_option() {
        match &m.response {
            Some(wa::message::buttons_response_message::Response::SelectedDisplayText(t)) => {
                return Some(t.clone());
            }
            _ => {
                if let Some(t) = m.selected_button_id.clone() {
                    return Some(t);
                }
            }
        }
    }
    // List: title / description + row choices.
    if let Some(m) = b.list_message.as_option() {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = m.title.clone() {
            parts.push(t);
        }
        if let Some(t) = m.description.clone() {
            parts.push(t);
        }
        for row in m.sections.iter().flat_map(|s| s.rows.iter()) {
            if let Some(t) = row.title.clone() {
                parts.push(format!("• {t}"));
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(m) = b.list_response_message.as_option() {
        if let Some(t) = m.title.clone() {
            return Some(t);
        }
    }
    // Interactive (native flow / carousel): header title + body + footer.
    if let Some(m) = b.interactive_message.as_option() {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = m.header.as_option().and_then(|h| h.title.clone()) {
            parts.push(t);
        }
        if let Some(t) = m.body.as_option().and_then(|x| x.text.clone()) {
            parts.push(t);
        }
        if let Some(t) = m.footer.as_option().and_then(|f| f.text.clone()) {
            parts.push(t);
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(m) = b.interactive_response_message.as_option() {
        if let Some(t) = m.body.as_option().and_then(|x| x.text.clone()) {
            return Some(t);
        }
    }
    // Template (pre-approved business): hydrated title + content + footer.
    if let Some(ht) = b
        .template_message
        .as_option()
        .and_then(|m| m.hydrated_template.as_option())
    {
        let mut parts: Vec<String> = Vec::new();
        if let Some(wa::message::template_message::hydrated_four_row_template::Title::HydratedTitleText(t)) =
            &ht.title
        {
            parts.push(t.clone());
        }
        if let Some(t) = ht.hydrated_content_text.clone() {
            parts.push(t);
        }
        if let Some(t) = ht.hydrated_footer_text.clone() {
            parts.push(t);
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(m) = b.template_button_reply_message.as_option() {
        if let Some(t) = m.selected_display_text.clone() {
            return Some(t);
        }
    }
    if let Some(m) = b.highly_structured_message.as_option() {
        if let Some(t) = m
            .hydrated_hsm
            .as_option()
            .and_then(|t| t.hydrated_template.as_option())
            .and_then(|ht| ht.hydrated_content_text.clone())
        {
            return Some(t);
        }
        if let Some(t) = m.element_name.clone() {
            return Some(t);
        }
    }
    // Poll: question + options (any protocol version).
    let poll = b
        .poll_creation_message
        .as_option()
        .or(b.poll_creation_message_v2.as_option())
        .or(b.poll_creation_message_v3.as_option());
    if let Some(p) = poll {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = p.name.clone() {
            parts.push(t);
        }
        for o in p.options.iter() {
            if let Some(t) = o.option_name.clone() {
                parts.push(format!("• {t}"));
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    // Order.
    if let Some(m) = b.order_message.as_option() {
        if let Some(t) = m.order_title.clone().or_else(|| m.message.clone()) {
            return Some(t);
        }
    }
    // Product catalog item.
    if let Some(m) = b.product_message.as_option() {
        if let Some(t) = m
            .product
            .as_option()
            .and_then(|p| p.title.clone())
            .or_else(|| m.body.clone())
        {
            return Some(t);
        }
    }
    // Shared contact.
    if let Some(m) = b.contact_message.as_option() {
        if let Some(t) = m.display_name.clone() {
            return Some(t);
        }
    }
    // Location.
    if let Some(m) = b.location_message.as_option() {
        return Some(m.name.clone().or_else(|| m.address.clone()).unwrap_or_else(|| {
            format!(
                "{:.5}, {:.5}",
                m.degrees_latitude.unwrap_or(0.0),
                m.degrees_longitude.unwrap_or(0.0)
            )
        }));
    }
    None
}

/// Build a downloadable media descriptor + display info from a message's media
/// payload. Returns `None` for non-media or media missing the keys needed to
/// decrypt (in which case the inline thumbnail still renders).
pub(super) fn media_dto(msg: &wa::Message) -> Option<MediaDto> {
    let b = unwrap_wrappers(msg);
    let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

    let descriptor = |direct_path: &Option<String>,
                      media_key: &Option<Vec<u8>>,
                      file_sha256: &Option<Vec<u8>>,
                      file_enc_sha256: &Option<Vec<u8>>,
                      file_length: Option<u64>,
                      media_type: &str|
     -> Option<MediaDescriptorDto> {
        Some(MediaDescriptorDto {
            direct_path: direct_path.clone()?,
            media_key: b64(media_key.as_ref()?),
            file_sha256: b64(file_sha256.as_ref()?),
            file_enc_sha256: b64(file_enc_sha256.as_ref()?),
            file_length: file_length.unwrap_or(0),
            media_type: media_type.to_string(),
        })
    };

    if let Some(m) = b.image_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "image")?;
        return Some(MediaDto {
            kind: "image".into(),
            mimetype: m.mimetype.clone(),
            file_name: None,
            width: m.width,
            height: m.height,
            duration_secs: None,
            is_animated: None,
            descriptor: d,
        });
    }
    if let Some(m) = b.video_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "video")?;
        return Some(MediaDto {
            kind: "video".into(),
            mimetype: m.mimetype.clone(),
            file_name: None,
            width: m.width,
            height: m.height,
            duration_secs: m.seconds,
            is_animated: m.gif_playback,
            descriptor: d,
        });
    }
    if let Some(m) = b.ptv_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "video")?;
        return Some(MediaDto {
            kind: "video".into(),
            mimetype: m.mimetype.clone(),
            file_name: None,
            width: m.width,
            height: m.height,
            duration_secs: m.seconds,
            is_animated: m.gif_playback,
            descriptor: d,
        });
    }
    if let Some(m) = b.audio_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "audio")?;
        return Some(MediaDto {
            kind: "audio".into(),
            mimetype: m.mimetype.clone(),
            file_name: None,
            width: None,
            height: None,
            duration_secs: m.seconds,
            is_animated: None,
            descriptor: d,
        });
    }
    if let Some(m) = b.document_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "document")?;
        return Some(MediaDto {
            kind: "document".into(),
            mimetype: m.mimetype.clone(),
            file_name: m.file_name.clone(),
            width: None,
            height: None,
            duration_secs: None,
            is_animated: None,
            descriptor: d,
        });
    }
    if let Some(m) = b.sticker_message.as_option() {
        let d = descriptor(&m.direct_path, &m.media_key, &m.file_sha256, &m.file_enc_sha256, m.file_length, "sticker")?;
        return Some(MediaDto {
            kind: "sticker".into(),
            mimetype: m.mimetype.clone(),
            file_name: None,
            width: m.width,
            height: m.height,
            duration_secs: None,
            is_animated: m.is_animated,
            descriptor: d,
        });
    }
    None
}

/// Find the `ContextInfo` carried by whichever message variant has one.
fn context_info_of(base: &wa::Message) -> Option<&wa::ContextInfo> {
    macro_rules! first_ci {
        ($($f:ident),+ $(,)?) => {
            $(
                if let Some(c) = base.$f.as_option().and_then(|m| m.context_info.as_option()) {
                    return Some(c);
                }
            )+
        };
    }
    first_ci!(
        extended_text_message,
        image_message,
        video_message,
        audio_message,
        document_message,
        sticker_message,
    );
    None
}

/// Extract the quoted message for a reply (`ContextInfo` with a `stanza_id`).
pub(super) fn quoted_dto(msg: &wa::Message) -> Option<QuotedDto> {
    let ci = context_info_of(msg.get_base_message())?;
    let id = ci.stanza_id.clone()?; // a real reply always references a stanza
    let qm = ci.quoted_message.as_option();
    let (text, kind, thumbnail) = match qm {
        Some(m) => (text_of(m), classify(m), thumbnail_b64(m)),
        None => (None, "other".to_string(), None),
    };
    Some(QuotedDto {
        id,
        sender_jid: ci.participant.clone(),
        text,
        kind,
        thumbnail,
    })
}

pub(super) fn thumbnail_b64(msg: &wa::Message) -> Option<String> {
    let b = unwrap_wrappers(msg);
    let bytes = b
        .image_message
        .as_option()
        .and_then(|m| m.jpeg_thumbnail.as_ref())
        .or_else(|| b.video_message.as_option().and_then(|m| m.jpeg_thumbnail.as_ref()))
        .or_else(|| b.ptv_message.as_option().and_then(|m| m.jpeg_thumbnail.as_ref()))
        .or_else(|| b.extended_text_message.as_option().and_then(|m| m.jpeg_thumbnail.as_ref()))?;
    Some(base64::engine::general_purpose::STANDARD.encode(bytes))
}
