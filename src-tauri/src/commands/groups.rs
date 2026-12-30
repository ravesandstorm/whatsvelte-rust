//! Group commands. Live messages carry their sender's name but not the group's,
//! so `list_groups` is how the UI learns what a group is called.

use std::sync::Arc;

use tauri::State;
use whatsapp_rust::GroupOverview;

use crate::dto::GroupNameDto;
use crate::error::{ApiError, ApiResult};
use crate::session::SessionManager;

type Mgr<'a> = State<'a, Arc<SessionManager>>;

/// `None` when the server didn't send a usable name.
fn name_dto(group: GroupOverview) -> Option<GroupNameDto> {
    named(group.id.to_string(), group.subject)
}

fn named(jid: String, subject: Option<String>) -> Option<GroupNameDto> {
    let name = subject.filter(|s| !s.trim().is_empty())?;
    Some(GroupNameDto { jid, name })
}

/// Names of every group this account is in. One live query, whatever the number
/// of groups; requires an active connection.
#[tauri::command]
pub async fn list_groups(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<Vec<GroupNameDto>> {
    let (_, session) = mgr.session(session_id).await?;
    let groups = session
        .client
        .groups()
        .list_participating()
        .await
        .map_err(ApiError::library)?;
    Ok(groups.into_iter().filter_map(name_dto).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_without_a_name_are_left_out() {
        let jid = || "120363000000000001@g.us".to_string();
        assert_eq!(named(jid(), Some("Family".into())).unwrap().name, "Family");
        assert!(named(jid(), None).is_none());
        assert!(named(jid(), Some(" ".into())).is_none());
    }
}
