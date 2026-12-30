//! Multi-session manager.
//!
//! whatsapp-rust is single-account per `Client`/`SqliteStore`. To support
//! several linked accounts we keep one booted `Client` per `sessionId`, each
//! backed by its own SQLite file. For the current testing scope the frontend
//! can omit `sessionId` and everything falls back to [`DEFAULT_SESSION`] — but
//! the plumbing is real, so wiring more sessions later is a frontend-only
//! change.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::json;
use tauri::Emitter;
use tokio::sync::Mutex;
use whatsapp_rust::prelude::*;
use whatsapp_rust::{ConflictKind, ProtocolTerminalReason, RunCompletionReason};
use whatsapp_rust::wacore::store::device::{default_history_sync_config, DevicePropsOverride};
use whatsapp_rust::wacore::types::events::{
    ConnectFailureReason, EventHandler, EventInterest, Subscription,
};

use crate::bridge;
use crate::error::{ApiError, ApiResult};

/// Session id used when the frontend doesn't specify one.
pub const DEFAULT_SESSION: &str = "default";

/// How long `reset` waits for the old run loop, and then for the old store to
/// be let go of, before pressing on.
const TEARDOWN_TIMEOUT: Duration = Duration::from_secs(10);

/// A single booted account: the background run-loop task plus its client.
pub struct Session {
    /// The run loop. `reset` waits for it to finish, so the SQLite handle it
    /// owns is closed before the files are deleted.
    run_task: std::sync::Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub client: Arc<Client>,
    /// Set before we shut the client down ourselves, so the run loop ending
    /// isn't reported to the UI as a dead QR.
    retired: Arc<AtomicBool>,
    /// Why the run loop gave up while paired, once it has (see [`ended_code`]).
    ended: Arc<OnceLock<&'static str>>,
    /// Dropping a subscription unregisters its handler (and ends the event
    /// pump), so they live exactly as long as the session.
    _subscriptions: Vec<Subscription>,
}

impl Session {
    /// We are ending this session ourselves: don't report the run loop stopping.
    pub fn retire(&self) {
        self.retired.store(true, Ordering::SeqCst);
    }

    /// Why the connection stopped for good, if it did.
    pub fn ended(&self) -> Option<&'static str> {
        self.ended.get().copied()
    }

    fn take_run_task(&self) -> Option<tauri::async_runtime::JoinHandle<()>> {
        self.run_task
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.retired.store(true, Ordering::SeqCst);
        if let Some(task) = self.take_run_task() {
            task.abort();
        }
    }
}

pub struct SessionManager {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    app: tauri::AppHandle,
    /// Directory where per-session SQLite files live (dev: rust-backend/).
    base_dir: PathBuf,
}

impl SessionManager {
    pub fn new(app: tauri::AppHandle, base_dir: PathBuf) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            app,
            base_dir,
        }
    }

    /// Normalize an optional id from the frontend to a concrete session id.
    pub fn resolve_id(session_id: Option<String>) -> String {
        session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_SESSION.to_string())
    }

    /// Return the session, booting it (which starts emitting QR/connection
    /// events) if it isn't running yet.
    pub async fn get_or_create(&self, session_id: &str) -> ApiResult<Arc<Session>> {
        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(session_id) {
            return Ok(existing.clone());
        }
        let session = self.boot(session_id).await?;
        map.insert(session_id.to_string(), session.clone());
        Ok(session)
    }

    /// Convenience: resolve an optional id and fetch/boot in one call.
    pub async fn session(&self, session_id: Option<String>) -> ApiResult<(String, Arc<Session>)> {
        let id = Self::resolve_id(session_id);
        let session = self.get_or_create(&id).await?;
        Ok((id, session))
    }

    /// Hard-reset a session: drop the live client, delete its SQLite files so
    /// the device key is regenerated, then boot a fresh (unregistered) session
    /// that will emit a new QR. Used by logout and by stale-data recovery — if
    /// the on-disk key is stale the QR never generates, so we wipe and recreate.
    pub async fn reset(&self, session_id: &str) -> ApiResult<Arc<Session>> {
        // Hold the map lock for the whole reset, so a command arriving meanwhile
        // can't boot a client on the half-deleted database.
        let mut map = self.sessions.lock().await;
        if let Some(old) = map.remove(session_id) {
            teardown(session_id, old).await;
        }
        self.delete_db_files(session_id).await;
        let session = self.boot(session_id).await?;
        map.insert(session_id.to_string(), session.clone());
        Ok(session)
    }

    /// Delete the db plus its WAL/SHM sidecars; a missing file is not an error.
    /// Windows refuses to delete a file that still has an open handle (e.g. a
    /// command that was mid-query when the reset began), so retry briefly.
    async fn delete_db_files(&self, session_id: &str) {
        let paths: Vec<PathBuf> = ["", "-shm", "-wal"]
            .iter()
            .map(|suffix| self.base_dir.join(format!("whatsapp-{session_id}.db{suffix}")))
            .collect();
        for attempt in 0..30 {
            let mut busy = false;
            for path in &paths {
                match std::fs::remove_file(path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        busy = true;
                        if attempt == 29 {
                            log::warn!(
                                "[{session_id}] failed to delete {}: {e}",
                                path.display()
                            );
                        }
                    }
                }
            }
            if !busy {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    async fn boot(&self, session_id: &str) -> ApiResult<Arc<Session>> {
        let db_path = self.base_dir.join(format!("whatsapp-{session_id}.db"));
        log::info!("[{session_id}] booting session, db = {}", db_path.display());

        let bot = build_bot(&db_path).await?;

        // Register the event handlers BEFORE spawning the run loop, so the QR /
        // pairing events emitted right after connect are never missed.
        let client = bot.client();
        let (handler, rx) = bridge::BridgeHandler::new();
        let subscriptions = vec![
            client.subscribe_handler(handler),
            client.subscribe_handler(Arc::new(QrExhausted {
                app: self.app.clone(),
                session_id: session_id.to_string(),
            })),
        ];

        // Drive the run loop ourselves (rather than `bot.spawn()`) so we can react
        // when it shuts down. Once all QR codes expire the library shuts the
        // client down and the loop exits for good — it won't restart itself, so
        // if we're still unpaired the on-screen QR is now dead and the app must
        // be relaunched.
        let retired = Arc::new(AtomicBool::new(false));
        let dead_retired = retired.clone();
        let dead_app = self.app.clone();
        let dead_sid = session_id.to_string();
        let dead_client = client.clone();
        let ended = Arc::new(OnceLock::new());
        let dead_ended = ended.clone();
        let run_task = tauri::async_runtime::spawn(async move {
            let reason = bot.run().await;
            let paired = dead_client.is_logged_in()
                || dead_client
                    .persistence_manager()
                    .get_device_snapshot()
                    .is_registered();
            if qr_is_dead(dead_retired.load(Ordering::SeqCst), paired) {
                log::warn!("[{dead_sid}] run loop ended while unpaired ({reason:?}); QR is dead, restart required");
                emit_dead(&dead_app, &dead_sid);
                return;
            }
            log::info!("[{dead_sid}] run loop ended ({reason:?})");
            if dead_retired.load(Ordering::SeqCst) {
                return;
            }
            // Paired, yet the library won't reconnect. It sends no
            // `Disconnected` for this, so the UI would look connected.
            if let Some(code) = ended_code(&reason) {
                let _ = dead_ended.set(code);
                emit_ended(&dead_app, &dead_sid, code);
            }
        });

        // Drain the library event stream into Tauri events for this session.
        let app = self.app.clone();
        let sid = session_id.to_string();
        tauri::async_runtime::spawn(bridge::pump(app, sid, rx));

        Ok(Arc::new(Session {
            run_task: std::sync::Mutex::new(Some(run_task)),
            client,
            retired,
            ended,
            _subscriptions: subscriptions,
        }))
    }
}

/// Open (creating or migrating) the session database and build its bot. Nothing
/// connects until the bot is run.
async fn build_bot(db_path: &Path) -> ApiResult<Bot> {
    let store = SqliteStore::open(&db_path.to_string_lossy())
        .await
        .map_err(ApiError::library)?;
    Bot::builder()
        .with_backend(store)
        .with_device_props(device_props())
        .build()
        .await
        .map_err(ApiError::library)
}

/// What we ask the phone for when pairing: the last 30 days of history. The
/// library's own default doesn't request a full sync, and the UI has no other
/// source of older messages.
fn device_props() -> DevicePropsOverride {
    DevicePropsOverride::new()
        .with_require_full_sync(true)
        .with_history_sync_config(
            default_history_sync_config()
                .with_full_sync_days_limit(30)
                .with_support_call_log_history(false),
        )
}

/// Shut a session down for good and wait until its database is closed.
async fn teardown(session_id: &str, session: Arc<Session>) {
    session.retire();
    // Taken before the last client handles go; it owns neither.
    let released = session.client.store_release();
    let report = session.client.shutdown().await;
    log::debug!("[{session_id}] shutdown: {report:?}");
    if let Some(mut task) = session.take_run_task() {
        if tokio::time::timeout(TEARDOWN_TIMEOUT, &mut task)
            .await
            .is_err()
        {
            // `abort` only requests cancellation; wait for it to take effect.
            task.abort();
            let _ = task.await;
        }
    }
    drop(session);
    // Detached library tasks and in-flight commands can outlive the run loop.
    if tokio::time::timeout(TEARDOWN_TIMEOUT, released.wait())
        .await
        .is_err()
    {
        log::warn!("[{session_id}] the old store is still in use after shutdown");
    }
}

/// Whether the run loop ending means the on-screen QR will never rotate again.
fn qr_is_dead(retired: bool, paired: bool) -> bool {
    !retired && !paired
}

/// What to tell the UI when a paired session's run loop ends on its own. `None`
/// when the library reports it as a logout instead, which has its own event.
fn ended_code(reason: &RunCompletionReason) -> Option<&'static str> {
    let RunCompletionReason::AutoReconnectDisabled { protocol_error, .. } = reason else {
        return Some("stopped");
    };
    match protocol_error {
        None => Some("stopped"),
        Some(ProtocolTerminalReason::StreamErrorCode(409))
        | Some(ProtocolTerminalReason::Conflict(ConflictKind::Replaced)) => Some("replaced"),
        // Every other terminal stream error or conflict is a logout.
        Some(ProtocolTerminalReason::StreamErrorCode(_) | ProtocolTerminalReason::Conflict(_)) => {
            None
        }
        Some(ProtocolTerminalReason::ConnectFailure(r)) if r.is_logged_out() => None,
        Some(ProtocolTerminalReason::ConnectFailure(ConnectFailureReason::TempBanned)) => {
            Some("banned")
        }
        Some(ProtocolTerminalReason::ConnectFailure(ConnectFailureReason::ClientOutdated)) => {
            Some("outdated")
        }
        Some(_) => Some("refused"),
    }
}

fn emit_ended(app: &tauri::AppHandle, session_id: &str, code: &str) {
    let envelope = json!({ "sessionId": session_id, "kind": "ConnectionEnded", "payload": { "reason": code } });
    let _ = app.emit("wa://conn/ended", envelope);
}

fn emit_dead(app: &tauri::AppHandle, session_id: &str) {
    let envelope = json!({ "sessionId": session_id, "kind": "ClientDead", "payload": {} });
    let _ = app.emit("wa://auth/dead", envelope.clone());
    let _ = app.emit("wa://event", envelope);
}

/// The QR codes can run out without the run loop ending: with a pair code still
/// outstanding the library keeps the socket open. (When it does disconnect, the
/// run loop's exit reports it.)
struct QrExhausted {
    app: tauri::AppHandle,
    session_id: String,
}

impl EventHandler for QrExhausted {
    fn handle_event(&self, event: Arc<Event>) {
        if matches!(&*event, Event::PairingQrCodesExhausted(e) if !e.disconnected) {
            log::warn!("[{}] QR codes ran out; the on-screen QR is dead", self.session_id);
            emit_dead(&self.app, &self.session_id);
        }
    }

    fn interest(&self) -> EventInterest {
        EventInterest::of(&[EventKind::PairingQrCodesExhausted])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::wacore::runtime::wait_for_shutdown;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wa-session-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn qr_is_dead_only_when_an_unpaired_loop_ends_on_its_own() {
        assert!(qr_is_dead(false, false));
        assert!(!qr_is_dead(true, false), "a reset is not a dead QR");
        assert!(!qr_is_dead(false, true), "a paired exit is not a dead QR");
    }

    #[test]
    fn a_paired_session_that_gives_up_says_why() {
        use ConnectFailureReason as F;
        use ProtocolTerminalReason as P;
        let ended = |protocol_error| {
            ended_code(&RunCompletionReason::AutoReconnectDisabled {
                connection: None,
                connect_error: None,
                protocol_error,
            })
        };
        for (reason, code) in [
            (P::ConnectFailure(F::TempBanned), Some("banned")),
            (P::ConnectFailure(F::ClientOutdated), Some("outdated")),
            (P::ConnectFailure(F::BadUserAgent), Some("refused")),
            (P::InvalidPrimaryIdentity, Some("refused")),
            (P::StreamErrorCode(409), Some("replaced")),
            (P::Conflict(ConflictKind::Replaced), Some("replaced")),
            // Reported as a logout instead.
            (P::ConnectFailure(F::LoggedOut), None),
            (P::ConnectFailure(F::AccountLocked), None),
            (P::StreamErrorCode(401), None),
            (P::StreamErrorCode(516), None),
            (P::Conflict(ConflictKind::DeviceRemoved), None),
        ] {
            assert_eq!(ended(Some(reason)), code, "{reason:?}");
        }
        assert_eq!(ended(None), Some("stopped"));
        assert_eq!(ended_code(&RunCompletionReason::Stopped), Some("stopped"));
    }

    #[tokio::test]
    async fn pairing_asks_for_a_month_of_history() {
        let dir = temp_dir("props");
        let bot = build_bot(&dir.join("whatsapp-test.db")).await.unwrap();
        let device = bot.client().persistence_manager().get_device_snapshot();
        let props = &device.device_props;
        assert_eq!(props.require_full_sync, Some(true));
        let config = props.history_sync_config.as_option().expect("config");
        assert_eq!(config.full_sync_days_limit, Some(30));
        assert_eq!(config.support_group_history, Some(true));
        drop((device, bot));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_new_store_reopens_unregistered() {
        let dir = temp_dir("reopen");
        let db = dir.join("whatsapp-test.db");
        for _ in 0..2 {
            let bot = build_bot(&db).await.unwrap();
            let client = bot.client();
            assert!(!client
                .persistence_manager()
                .get_device_snapshot()
                .is_registered());
            let released = client.store_release();
            let _ = client.shutdown().await;
            drop((client, bot));
            released.wait().await;
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn teardown_releases_the_store_and_ends_the_event_stream() {
        let dir = temp_dir("teardown");
        let bot = build_bot(&dir.join("whatsapp-test.db")).await.unwrap();
        let client = bot.client();
        let (handler, rx) = bridge::BridgeHandler::new();
        let subscriptions = vec![client.subscribe_handler(handler)];
        let released = client.store_release();
        // Runs the bot only once it is shut down, so it never dials out.
        let shutdown = client.shutdown_signal();
        let run_task = tauri::async_runtime::spawn(async move {
            wait_for_shutdown(&shutdown).await;
            bot.run().await;
        });
        let retired = Arc::new(AtomicBool::new(false));
        let session = Arc::new(Session {
            run_task: std::sync::Mutex::new(Some(run_task)),
            client,
            retired: retired.clone(),
            ended: Arc::default(),
            _subscriptions: subscriptions,
        });

        teardown("test", session).await;

        assert!(retired.load(Ordering::SeqCst));
        tokio::time::timeout(Duration::from_secs(1), released.wait())
            .await
            .expect("the store is still held after teardown");
        tokio::time::timeout(Duration::from_secs(1), async {
            while rx.recv().await.is_ok() {}
        })
        .await
        .expect("the event pump would never end");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
