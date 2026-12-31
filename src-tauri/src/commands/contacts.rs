//! Contact lookup commands (lazy, pull-on-demand).
//!
//! Display names for regular users are not server-queryable — they come from
//! history-sync conversation names and message pushNames. These commands mainly
//! provide profile-picture URLs and verified business names to enrich the UI.

use std::sync::Arc;

use tauri::State;
use whatsapp_rust::lid_pn_cache::LidPnEntry;
use whatsapp_rust::wacore_binary::JidExt;
use whatsapp_rust::{
    Jid, ProfilePictureLookup, ProfilePictureRequest, ProfilePictureTarget, ProfilePictureType,
    UserInfo,
};

use crate::dto::{ContactDto, ResolveJidDto};
use crate::error::{ApiError, ApiResult};
use crate::session::SessionManager;

type Mgr<'a> = State<'a, Arc<SessionManager>>;

fn parse_jid(s: &str) -> ApiResult<Jid> {
    s.parse::<Jid>()
        .map_err(|e| ApiError::InvalidJid(format!("{s}: {e}")))
}

/// No existing picture id is set: the server would then answer "unchanged"
/// with no URL, and the UI does not persist URLs.
fn picture_request(jid: &Jid, preview: bool) -> ProfilePictureRequest<'_> {
    let target = if jid.is_group() {
        ProfilePictureTarget::Group(jid)
    } else {
        ProfilePictureTarget::Contact(jid)
    };
    let size = if preview {
        ProfilePictureType::Preview
    } else {
        ProfilePictureType::Full
    };
    ProfilePictureRequest::new(target, size)
}

/// "No picture" and "not allowed to see it" are both a null URL for the UI.
fn picture_url(lookup: ProfilePictureLookup) -> Option<String> {
    lookup.into_found().map(|p| p.url)
}

fn contact_dto(jid: String, info: Option<UserInfo>, picture_url: Option<String>) -> ContactDto {
    let (verified_name, lid) = match info {
        Some(u) => (
            u.verified_name.and_then(|vn| vn.name),
            u.lid.map(|l| l.to_string()),
        ),
        None => (None, None),
    };
    ContactDto {
        jid,
        name: verified_name.clone(),
        verified_name,
        lid,
        picture_url,
    }
}

/// The entry holds bare user parts; the UI merges chats on these exact strings.
fn resolve_dto(entry: Option<LidPnEntry>) -> ResolveJidDto {
    match entry {
        Some(e) => ResolveJidDto {
            pn: Some(format!("{}@s.whatsapp.net", e.phone_number)),
            lid: Some(format!("{}@lid", e.lid)),
        },
        None => ResolveJidDto {
            pn: None,
            lid: None,
        },
    }
}

#[tauri::command]
pub async fn get_contact(
    jid: String,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<ContactDto> {
    let (_, session) = mgr.session(session_id).await?;
    let parsed = parse_jid(&jid)?;

    // Only verified businesses expose a name here; regular names come from the
    // event/history stream. Best-effort: don't fail the whole call on lookup error.
    let info = session
        .client
        .contacts()
        .get_user_info(std::slice::from_ref(&parsed))
        .await
        .ok()
        .and_then(|mut m| m.remove(&parsed));

    let picture_url = session
        .client
        .pictures()
        .lookup(picture_request(&parsed, true))
        .await
        .ok()
        .and_then(picture_url);

    Ok(contact_dto(jid, info, picture_url))
}

/// Resolve a JID's LID ↔ phone-number identities so the UI can unify the two
/// addressing forms of one contact into a single conversation.
#[tauri::command]
pub async fn resolve_jid(
    jid: String,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<ResolveJidDto> {
    let (_, session) = mgr.session(session_id).await?;
    let parsed = parse_jid(&jid)?;
    let entry = session
        .client
        .get_lid_pn_entry(&parsed)
        .await
        .map_err(ApiError::library)?;
    Ok(resolve_dto(entry))
}

#[tauri::command]
pub async fn get_profile_picture_url(
    jid: String,
    preview: Option<bool>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<Option<String>> {
    let (_, session) = mgr.session(session_id).await?;
    let parsed = parse_jid(&jid)?;
    let lookup = session
        .client
        .pictures()
        .lookup(picture_request(&parsed, preview.unwrap_or(true)))
        .await
        .map_err(ApiError::library)?;
    Ok(picture_url(lookup))
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::lid_pn_cache::LearningSource;
    use whatsapp_rust::wacore::iq::spec::IqSpec;
    use whatsapp_rust::wacore::iq::usync::UserInfoSpec;
    use whatsapp_rust::{NodeBuilder, ProfilePicture};

    /// Run the library's own usync parser and look the entry up the way
    /// `get_contact` does.
    fn user_info(queried: &str, answered: &str, verified: Option<&str>) -> Option<UserInfo> {
        let parsed = parse_jid(queried).unwrap();
        let mut business = NodeBuilder::new("business");
        if let Some(name) = verified {
            business =
                business.children([NodeBuilder::new("verified_name").attr("name", name).build()]);
        }
        let user = NodeBuilder::new("user")
            .attr("jid", answered)
            .children([
                NodeBuilder::new("lid").attr("val", "100000001@lid").build(),
                business.build(),
            ])
            .build();
        let response = NodeBuilder::new("iq")
            .attr("type", "result")
            .children([NodeBuilder::new("usync")
                .children([NodeBuilder::new("list").children([user]).build()])
                .build()])
            .build();
        UserInfoSpec::new(vec![parsed.clone()], "sid")
            .parse_response(&response.as_node_ref())
            .unwrap()
            .remove(&parsed)
    }

    #[test]
    fn contact_dto_carries_verified_name_and_lid() {
        let jid = "15551234567@s.whatsapp.net";
        let info = user_info(jid, jid, Some("Acme"));
        let dto = contact_dto(jid.into(), info, Some("https://pic".into()));
        assert_eq!(dto.jid, jid);
        assert_eq!(dto.name.as_deref(), Some("Acme"));
        assert_eq!(dto.verified_name.as_deref(), Some("Acme"));
        assert_eq!(dto.lid.as_deref(), Some("100000001@lid"));
        assert_eq!(dto.picture_url.as_deref(), Some("https://pic"));
    }

    #[test]
    fn contact_dto_without_business_name_or_info() {
        let jid = "15551234567@s.whatsapp.net";
        let dto = contact_dto(jid.into(), user_info(jid, jid, None), None);
        assert_eq!((dto.name, dto.verified_name), (None, None));
        assert_eq!(dto.lid.as_deref(), Some("100000001@lid"));

        let dto = contact_dto(jid.into(), None, None);
        assert_eq!((dto.name, dto.lid, dto.picture_url), (None, None, None));
    }

    // Same as v0.6: the server answers with the bare JID, so a device-suffixed
    // input finds no entry, and the caller still gets its own string back.
    #[test]
    fn device_suffixed_input_finds_no_user_info() {
        let queried = "15551234567:7@s.whatsapp.net";
        let info = user_info(queried, "15551234567@s.whatsapp.net", Some("Acme"));
        let dto = contact_dto(queried.into(), info, None);
        assert_eq!(dto.jid, queried);
        assert_eq!(dto.name, None);
    }

    #[test]
    fn resolve_dto_builds_bare_jids() {
        let entry = LidPnEntry::new("100000012345678", "15551234567", LearningSource::Usync);
        let dto = resolve_dto(Some(entry));
        assert_eq!(dto.pn.as_deref(), Some("15551234567@s.whatsapp.net"));
        assert_eq!(dto.lid.as_deref(), Some("100000012345678@lid"));

        let dto = resolve_dto(None);
        assert_eq!((dto.pn, dto.lid), (None, None));
    }

    #[test]
    fn picture_request_picks_route_and_size_without_existing_id() {
        let group = parse_jid("123-456@g.us").unwrap();
        assert!(matches!(
            picture_request(&group, true).target(),
            ProfilePictureTarget::Group(_)
        ));
        for other in ["15551234567@s.whatsapp.net", "1@lid", "120363@newsletter"] {
            let jid = parse_jid(other).unwrap();
            assert!(matches!(
                picture_request(&jid, true).target(),
                ProfilePictureTarget::Contact(_)
            ));
        }
        // Size and existing id have no accessors, only `Debug`.
        let preview = format!("{:?}", picture_request(&group, true));
        let full = format!("{:?}", picture_request(&group, false));
        assert!(preview.contains("picture_type: Preview"), "{preview}");
        assert!(full.contains("picture_type: Full"), "{full}");
        assert!(preview.contains("existing_id: None"), "{preview}");
    }

    #[test]
    fn only_a_found_picture_has_a_url() {
        let found = ProfilePictureLookup::Found(ProfilePicture {
            id: "1".into(),
            url: "https://pic".into(),
            direct_path: None,
            hash: None,
        });
        assert_eq!(picture_url(found).as_deref(), Some("https://pic"));
        for none in [
            ProfilePictureLookup::NotFound,
            ProfilePictureLookup::NotAuthorized,
            ProfilePictureLookup::Unchanged,
        ] {
            assert_eq!(picture_url(none), None);
        }
    }
}
