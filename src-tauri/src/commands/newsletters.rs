//! Newsletter (channel) commands. The frontend has no other way to learn which
//! channels the account follows — they're not part of history sync and only
//! arrive live when a new post comes in. `list_newsletters` fetches the
//! subscribed set so the Channels section is populated on connect.

use std::sync::Arc;

use tauri::State;
use whatsapp_rust::NewsletterMetadata;

use crate::dto::ChatDto;
use crate::error::{ApiError, ApiResult};
use crate::session::SessionManager;

type Mgr<'a> = State<'a, Arc<SessionManager>>;

fn chat_dto(meta: NewsletterMetadata) -> ChatDto {
    ChatDto {
        jid: meta.jid.to_string(),
        name: Some(meta.name),
        last_message: None,
        // Epoch seconds, as the server sends it.
        timestamp: meta.creation_time.map(|t| t as i64).unwrap_or(0),
        unread: 0,
    }
}

/// List the channels (newsletters) this account is subscribed to, as chat rows.
/// Live network call (MEX over the socket) — requires an active connection.
#[tauri::command]
pub async fn list_newsletters(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<Vec<ChatDto>> {
    let (_, session) = mgr.session(session_id).await?;
    let newsletters: Vec<NewsletterMetadata> = session
        .client
        .newsletter()
        .list_subscribed()
        .await
        .map_err(ApiError::library)?;

    Ok(newsletters.into_iter().map(chat_dto).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::{NewsletterState, NewsletterVerification};

    fn metadata(creation_time: Option<u64>) -> NewsletterMetadata {
        NewsletterMetadata::builder()
            .jid("120363000000000001@newsletter".parse().unwrap())
            .name("News".to_string())
            .subscriber_count(5)
            .verification(NewsletterVerification::Unverified)
            .state(NewsletterState::Active)
            .maybe_creation_time(creation_time)
            .build()
    }

    #[test]
    fn chat_row_keeps_jid_name_and_seconds() {
        let dto = chat_dto(metadata(Some(1_700_000_000)));
        assert_eq!(dto.jid, "120363000000000001@newsletter");
        assert_eq!(dto.name.as_deref(), Some("News"));
        assert_eq!(dto.timestamp, 1_700_000_000);
        assert_eq!((dto.last_message, dto.unread), (None, 0));
    }

    #[test]
    fn missing_creation_time_is_zero() {
        assert_eq!(chat_dto(metadata(None)).timestamp, 0);
    }
}
