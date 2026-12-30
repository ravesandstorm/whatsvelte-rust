//! Lifecycle & pairing commands.

use std::sync::Arc;
use std::time::Duration;

use tauri::State;
use whatsapp_rust::pair_code::PairCodeOptions;
use whatsapp_rust::{Client, ConnectError};

use crate::dto::{PairCodeDto, StatusDto};
use crate::error::{ApiError, ApiResult};
use crate::session::SessionManager;

type Mgr<'a> = State<'a, Arc<SessionManager>>;

const SOCKET_TIMEOUT: Duration = Duration::from_secs(30);

/// Boot the session if needed and report login/connection state. The QR code
/// (if not yet paired) arrives separately on the `wa://auth/qr` event.
#[tauri::command]
pub async fn auth_status(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<StatusDto> {
    let (id, session) = mgr.session(session_id).await?;
    Ok(status(id, &session.client, session.ended()))
}

fn status(session_id: String, client: &Client, ended: Option<&'static str>) -> StatusDto {
    let device = client.persistence_manager().get_device_snapshot();
    let push_name = device.push_name.clone();
    StatusDto {
        session_id,
        logged_in: client.is_logged_in(),
        connected: client.is_socket_connected(),
        jid: client.pn().map(|j| j.to_string()),
        lid: client.lid().map(|j| j.to_string()),
        registered: device.is_registered(),
        push_name: if push_name.is_empty() {
            None
        } else {
            Some(push_name.to_string())
        },
        ended,
    }
}

/// Ensure the session is running so QR pairing starts. Idempotent. The code is
/// pushed via the `wa://auth/qr` event.
#[tauri::command]
pub async fn auth_start_qr(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<()> {
    mgr.session(session_id).await?;
    Ok(())
}

/// Request a phone-number pairing code (alternative to scanning the QR).
#[tauri::command]
pub async fn auth_start_pair_code(
    phone: String,
    custom_code: Option<String>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<PairCodeDto> {
    let (id, session) = mgr.session(session_id).await?;
    // The companion-hello IQ needs a live socket. The library's own bot pairs
    // only after wait_for_socket; mirror that so a click right after launch
    // doesn't fail with IqError::NotConnected.
    session
        .client
        .wait_for_socket_ready(SOCKET_TIMEOUT)
        .await
        .map_err(ApiError::source_chain)?;
    // The library refuses a second code while one is still valid; asking again
    // replaces it.
    session.client.cancel_pair_code().await;
    let code = session
        .client
        .pair_with_code(PairCodeOptions {
            phone_number: phone,
            custom_code,
            ..Default::default()
        })
        .await
        .map_err(ApiError::source_chain)?;
    Ok(PairCodeDto {
        session_id: id,
        code,
    })
}

/// Undo `disconnect`, returning once the socket is up. The session's run loop
/// does the dialling: a connection made by hand would have no reader.
#[tauri::command]
pub async fn connect(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    resume(&session.client, SOCKET_TIMEOUT).await
}

async fn resume(client: &Client, timeout: Duration) -> ApiResult<()> {
    if client.shutdown_signal().is_fired() {
        return Err(ApiError::library(ConnectError::Shutdown));
    }
    if client.is_socket_connected() && !client.is_paused() {
        return Err(ApiError::library(ConnectError::AlreadyConnected));
    }
    client.resume();
    client
        .wait_for_socket_ready(timeout)
        .await
        .map_err(ApiError::source_chain)
}

/// Drop the connection and stay offline until `connect`. (`shutdown` would end
/// the client for good.)
#[tauri::command]
pub async fn disconnect(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    session.client.pause().await;
    Ok(())
}

#[tauri::command]
pub async fn auth_logout(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<()> {
    let (_, session) = mgr.session(session_id).await?;
    session.retire();
    // Best effort, as it always was: the local session ends even when the
    // server can't be told, and `wa://auth/logged-out` still fires.
    let report = session.client.logout().await;
    log::info!("logout: {report:?}");
    Ok(())
}

/// Hard-reset the on-disk session: delete the SQLite db (regenerating the device
/// key) and boot a fresh session so a clean QR can be generated. The frontend
/// calls this after a logout event and on stale-data recovery.
#[tauri::command]
pub async fn reset_session(session_id: Option<String>, mgr: Mgr<'_>) -> ApiResult<()> {
    let id = SessionManager::resolve_id(session_id);
    mgr.reset(&id).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::prelude::{Bot, SqliteStore};

    /// An unpaired client that is never run, so it never dials out.
    async fn offline_bot(name: &str) -> Bot {
        // The library can't snapshot an in-memory database, so use a file.
        let db = std::env::temp_dir().join(format!("wa-auth-{name}-{}.db", std::process::id()));
        for suffix in ["", "-shm", "-wal"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
        let store = SqliteStore::open(&db.to_string_lossy()).await.unwrap();
        Bot::builder().with_backend(store).build().await.unwrap()
    }

    #[tokio::test]
    async fn status_of_an_unpaired_client() {
        let bot = offline_bot("status").await;
        let dto = status("s".into(), &bot.client(), None);
        assert_eq!(
            serde_json::to_value(dto).unwrap(),
            serde_json::json!({
                "sessionId": "s",
                "loggedIn": false,
                "connected": false,
                "jid": null,
                "lid": null,
                "registered": false,
                "pushName": null,
                "ended": null,
            })
        );
    }

    #[tokio::test]
    async fn connect_resumes_a_paused_client_and_refuses_a_shut_down_one() {
        let bot = offline_bot("connect").await;
        let client = bot.client();
        client.pause().await;
        assert!(client.is_paused());
        // No run loop here, so the socket never comes up.
        assert!(resume(&client, Duration::from_millis(10)).await.is_err());
        assert!(!client.is_paused());

        let _ = client.shutdown().await;
        let error = resume(&client, Duration::from_secs(30)).await.unwrap_err();
        assert_eq!(error.to_string(), ConnectError::Shutdown.to_string());
    }
}
