//! Desktop extensions: separate programs Parley starts and talks to over
//! stdio (JSON-RPC 2.0, one message per line), so third parties — a meeting
//! bot vendor, a CRM bridge — plug in without changing Parley's source.
//!
//! - `manifest`: what an extension declares (id, names, scopes, events,
//!   action buttons, how to start it) and the rules it must meet.
//! - `signing`: only packages signed by a key bundled in the app install;
//!   developer mode additionally allows a local folder.
//! - `registry`: what is installed, where, and the install/remove file work.
//! - `host`: one supervisor per running extension (start, restart with
//!   backoff, stop).
//! - `rpc`: the wire format, scope checks and param validation.
//! - `live`: live sources an extension adds to the recording meeting.
//!
//! The protocol is documented for extension authors in
//! `docs/design/extension-protocol.md`.

pub mod host;
pub mod live;
pub mod manifest;
pub mod registry;
pub mod rpc;
pub mod signing;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{oneshot, Notify};

use host::{RunState, Runner};
use manifest::{LocalizedText, Manifest};
use registry::{Dirs, Installed, Origin, Registry};
use rpc::{code, RpcError};

/// Emitted whenever the installed list or a running extension's state or
/// status line changes; the Settings page and the action buttons re-read.
pub const CHANGED_EVENT: &str = "extensions://changed";
/// An extension asked to import a recording; the frontend saves it into the
/// library and answers with `extension_reply`.
pub const IMPORT_EVENT: &str = "extension://import";
/// An extension's audio stream failed to transcribe (bad key, quota…). Only
/// that source stops; the meeting carries on.
pub const LIVE_ERROR_EVENT: &str = "extension://live-error";

/// How long the frontend has to save an imported recording.
const IMPORT_TIMEOUT: Duration = Duration::from_secs(60);

/// Events the frontend reports (the meeting lifecycle is reported here, by
/// the backend that runs it).
const FRONTEND_EVENTS: &[&str] = &["recording.saved", "recording.analyzed", "draft.upcoming"];

pub struct Hub {
    pub app: AppHandle,
    dirs: Dirs,
    registry: Mutex<Registry>,
    runners: Mutex<HashMap<String, Runner>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    pub live: live::LiveHub,
}

/// Tauri managed state.
#[derive(Clone)]
pub struct Extensions(pub Arc<Hub>);

/// Load the registry and start every enabled extension. A missing app data
/// directory leaves extensions off (logged), never the app.
pub fn init(app: &AppHandle) -> Extensions {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("parley"));
    let dirs = Dirs::new(&dir);
    let registry = Registry::load(&dirs);
    let hub = Arc::new(Hub {
        app: app.clone(),
        dirs,
        registry: Mutex::new(registry),
        runners: Mutex::new(HashMap::new()),
        pending: Mutex::new(HashMap::new()),
        live: live::LiveHub::default(),
    });
    let ids: Vec<String> = hub
        .registry
        .lock()
        .unwrap()
        .extensions
        .iter()
        .map(|e| e.manifest.id.clone())
        .collect();
    for id in ids {
        hub.start_if_allowed(&id);
    }
    Extensions(hub)
}

/// Stop every extension (app quit). Blocks briefly so each gets its
/// `shutdown` and, failing that, a kill before the process exits.
pub fn shutdown_all(app: &AppHandle) {
    let Some(ext) = app.try_state::<Extensions>() else {
        return;
    };
    let hub = ext.0.clone();
    let ids: Vec<String> = hub.runners.lock().unwrap().keys().cloned().collect();
    for id in &ids {
        hub.stop(id);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        let busy = hub
            .runners
            .lock()
            .unwrap()
            .values()
            .any(|r| !matches!(r.state, RunState::Stopped | RunState::Crashed));
        if !busy {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The meeting started recording: tell subscribed extensions.
pub fn meeting_started(app: &AppHandle, meeting_id: &str, started_at_ms: u64, meeting_app: Option<String>) {
    if let Some(ext) = app.try_state::<Extensions>() {
        ext.0.dispatch(
            "meeting.started",
            json!({
                "meetingId": meeting_id,
                "startedAt": iso8601(started_at_ms),
                "app": meeting_app,
            }),
            None,
        );
    }
}

/// The meeting stopped (saved or cancelled): close its live sources and tell
/// subscribed extensions.
pub fn meeting_stopped(app: &AppHandle, meeting_id: &str, started_at_ms: u64, cancelled: bool) {
    if let Some(ext) = app.try_state::<Extensions>() {
        ext.0.live.detach_all(app);
        ext.0.dispatch(
            "meeting.stopped",
            json!({
                "meetingId": meeting_id,
                "startedAt": iso8601(started_at_ms),
                "stoppedAt": iso8601(now_ms()),
                "cancelled": cancelled,
            }),
            None,
        );
    }
}

impl Hub {
    fn notify_changed(&self) {
        let _ = self.app.emit(CHANGED_EVENT, Value::Null);
    }

    pub(crate) fn set_state(&self, id: &str, state: RunState, error: Option<String>) {
        if let Some(r) = self.runners.lock().unwrap().get_mut(id) {
            r.state = state;
            if error.is_some() || state == RunState::Running {
                r.last_error = error;
            }
            if state != RunState::Running {
                r.status = None;
            }
        }
        self.notify_changed();
    }

    pub(crate) fn set_error(&self, id: &str, error: String) {
        if let Some(r) = self.runners.lock().unwrap().get_mut(id) {
            r.last_error = Some(error);
        }
        self.notify_changed();
    }

    pub(crate) fn set_outbox(&self, id: &str, outbox: Option<tokio::sync::mpsc::UnboundedSender<String>>) {
        if let Some(r) = self.runners.lock().unwrap().get_mut(id) {
            r.outbox = outbox;
        }
    }

    /// A development folder's manifest as it is on disk now (an author editing
    /// it): kept in the registry when it stays within the grant, otherwise the
    /// extension is blocked and `None` comes back.
    fn current_folder_manifest(&self, id: &str, entry: &registry::Installed) -> Option<Manifest> {
        match registry::read_folder(&entry.root) {
            Ok(m) if m.id == entry.manifest.id && registry::within_grant(entry, &m) => {
                if m != entry.manifest {
                    if let Some(e) = self.registry.lock().unwrap().get_mut(id) {
                        e.manifest = m.clone();
                    }
                    let _ = self.save();
                }
                Some(m)
            }
            Ok(_) => {
                self.mark_blocked(id, "its manifest changed and asks for new permissions; reinstall it");
                None
            }
            Err(e) => {
                self.mark_blocked(id, &e);
                None
            }
        }
    }

    /// Start `id` when it is enabled and allowed to run: a development folder
    /// needs developer mode, and must not ask for more than was granted.
    fn start_if_allowed(self: &Arc<Self>, id: &str) {
        let (entry, dev_mode) = {
            let reg = self.registry.lock().unwrap();
            match reg.get(id) {
                Some(e) => (e.clone(), reg.developer_mode),
                None => return,
            }
        };
        if !entry.enabled {
            return;
        }
        let manifest = match entry.origin {
            Origin::Signed => entry.manifest.clone(),
            Origin::Folder if !dev_mode => return,
            Origin::Folder => match self.current_folder_manifest(id, &entry) {
                Some(m) => m,
                None => return,
            },
        };
        registry::ensure_executable(&entry.root, &manifest);
        let stop = Arc::new(Notify::new());
        {
            let mut runners = self.runners.lock().unwrap();
            if runners
                .get(id)
                .is_some_and(|r| !matches!(r.state, RunState::Stopped | RunState::Crashed))
            {
                return;
            }
            runners.insert(
                id.to_string(),
                Runner {
                    state: RunState::Starting,
                    status: None,
                    last_error: None,
                    outbox: None,
                    stop: stop.clone(),
                },
            );
        }
        let launch = host::Launch {
            root: entry.root.clone(),
            data_dir: self.dirs.data(id),
            log_path: self.dirs.log(id),
            granted_scopes: entry.granted_scopes.clone(),
            manifest,
        };
        log::info!("extensions: starting {id}");
        tauri::async_runtime::spawn(host::supervise(self.clone(), launch, stop));
    }

    fn mark_blocked(&self, id: &str, reason: &str) {
        log::warn!("extensions: {id} not started: {reason}");
        self.runners.lock().unwrap().insert(
            id.to_string(),
            Runner {
                state: RunState::Crashed,
                status: None,
                last_error: Some(reason.to_string()),
                outbox: None,
                stop: Arc::new(Notify::new()),
            },
        );
        self.notify_changed();
    }

    /// The supervisor stopping its own extension (it refused `initialize`).
    pub(crate) fn stop_self(&self, id: &str) {
        if let Some(r) = self.runners.lock().unwrap().get(id) {
            r.stop.notify_one();
        }
    }

    /// Ask a running extension to stop (its supervisor sends `shutdown`,
    /// then kills it).
    fn stop(&self, id: &str) {
        if let Some(r) = self.runners.lock().unwrap().get(id) {
            r.stop.notify_one();
        }
        self.live.detach_extension(&self.app, id);
    }

    /// Wait (bounded) until `id`'s supervisor has finished.
    async fn stopped(&self, id: &str) {
        for _ in 0..80 {
            let done = self
                .runners
                .lock()
                .unwrap()
                .get(id)
                .is_none_or(|r| matches!(r.state, RunState::Stopped | RunState::Crashed));
            if done {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Send an event to every running extension that receives it (or only to
    /// `only`).
    fn dispatch(&self, kind: &str, data: Value, only: Option<&str>) {
        let targets: Vec<(String, Manifest)> = {
            let reg = self.registry.lock().unwrap();
            reg.extensions
                .iter()
                .filter(|e| only.is_none_or(|o| o == e.manifest.id))
                .filter(|e| e.manifest.receives(kind))
                .map(|e| (e.manifest.id.clone(), e.manifest.clone()))
                .collect()
        };
        let runners = self.runners.lock().unwrap();
        for (id, manifest) in targets {
            let Some(outbox) = runners.get(&id).and_then(|r| r.outbox.clone()) else {
                continue;
            };
            let data = scrub_for(&manifest, kind, data.clone());
            let _ = outbox.send(rpc::event(kind, data));
        }
    }

    /// One call from an extension, after its scope check.
    pub(crate) async fn call(
        self: &Arc<Self>,
        manifest: &Manifest,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        rpc::authorize(manifest, method)?;
        match method {
            "recordings.import" => self.import(manifest, params).await,
            "live.attach" => {
                let attach = rpc::parse_attach(&params)?;
                let app = self.app.clone();
                let audio: live::AudioSessionFn = Arc::new(move |label, leg, offset| {
                    crate::commands::meeting::attach_extension_audio(&app, label, leg, offset)
                });
                self.live.attach(
                    &self.app,
                    &manifest.id,
                    crate::commands::meeting::recording_meeting(&self.app).map(|m| {
                        live::ActiveMeeting {
                            meeting_id: m.meeting_id,
                            started_at_ms: m.started_at_ms,
                        }
                    }),
                    attach,
                    audio,
                )
            }
            "live.push" => {
                let (stream, segments) = rpc::parse_push(&params)?;
                let n = self.live.push(&self.app, &manifest.id, &stream, segments)?;
                Ok(json!({ "accepted": n }))
            }
            "live.detach" => {
                let stream = params
                    .get("streamId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::params("streamId is required"))?;
                if self.live.detach(&self.app, &manifest.id, stream) {
                    Ok(json!({ "detached": true }))
                } else {
                    Err(RpcError::new(code::UNKNOWN_STREAM, "unknown streamId"))
                }
            }
            "ui.status" => {
                let status = rpc::parse_status(&params)?;
                if let Some(r) = self.runners.lock().unwrap().get_mut(&manifest.id) {
                    r.status = (!status.text.is_null()).then_some(status);
                }
                self.notify_changed();
                Ok(json!({}))
            }
            other => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("method not found: {other}"),
            )),
        }
    }

    /// `recordings.import`: the frontend owns the library, so the body goes
    /// there (the same save path the transcript import uses) and the answer
    /// comes back through `extension_reply`.
    async fn import(&self, manifest: &Manifest, body: Value) -> Result<Value, RpcError> {
        rpc::validate_import(&body)?;
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(request_id.clone(), tx);
        let _ = self.app.emit(
            IMPORT_EVENT,
            json!({
                "requestId": request_id,
                "extensionId": manifest.id,
                "extensionName": manifest.name,
                "body": body,
            }),
        );
        let outcome = tokio::time::timeout(IMPORT_TIMEOUT, rx).await;
        self.pending.lock().unwrap().remove(&request_id);
        match outcome {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(message))) => Err(RpcError::new(code::IMPORT_FAILED, message)),
            _ => Err(RpcError::new(
                code::IMPORT_FAILED,
                "Parley did not save the recording in time (is the main window open?)",
            )),
        }
    }

    fn view(&self, entry: &Installed) -> ExtensionView {
        let runners = self.runners.lock().unwrap();
        let r = runners.get(&entry.manifest.id);
        ExtensionView {
            id: entry.manifest.id.clone(),
            name: entry.manifest.name.clone(),
            publisher: entry.manifest.publisher.clone(),
            version: entry.manifest.version.clone(),
            description: entry.manifest.description.clone(),
            origin: entry.origin,
            enabled: entry.enabled,
            scopes: entry.granted_scopes.clone(),
            events: entry.manifest.events.clone(),
            actions: entry.manifest.actions.clone(),
            source: entry.manifest.source_label(),
            root: entry.root.clone(),
            log_path: self.dirs.log(&entry.manifest.id),
            state: r.map(|r| r.state).unwrap_or(RunState::Stopped),
            status: r.and_then(|r| r.status.clone()),
            last_error: r.and_then(|r| r.last_error.clone()),
        }
    }

    fn list(&self) -> ExtensionsList {
        let reg = self.registry.lock().unwrap().clone();
        ExtensionsList {
            developer_mode: reg.developer_mode,
            extensions: reg.extensions.iter().map(|e| self.view(e)).collect(),
        }
    }

    fn save(&self) -> Result<(), String> {
        self.registry.lock().unwrap().save(&self.dirs)
    }
}

/// Payload trimming by permission: an `action.invoked` on a draft carries the
/// draft only to an extension that may read drafts (its id stays, so the
/// extension can still tell which button press it was).
fn scrub_for(manifest: &Manifest, kind: &str, mut data: Value) -> Value {
    if kind == "action.invoked" && !manifest.has_scope("drafts:read") {
        if let Some(draft) = data.get_mut("draft") {
            let id = draft.get("id").cloned().unwrap_or(Value::Null);
            *draft = json!({ "id": id });
        }
    }
    data
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionView {
    id: String,
    name: LocalizedText,
    publisher: Option<String>,
    version: Option<String>,
    description: Option<LocalizedText>,
    origin: Origin,
    enabled: bool,
    scopes: Vec<String>,
    events: Vec<String>,
    actions: Vec<manifest::Action>,
    source: String,
    root: PathBuf,
    log_path: PathBuf,
    state: RunState,
    status: Option<rpc::UiStatus>,
    last_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsList {
    developer_mode: bool,
    extensions: Vec<ExtensionView>,
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub fn extensions_list(ext: State<Extensions>) -> ExtensionsList {
    ext.0.list()
}

#[tauri::command]
pub fn extensions_set_developer_mode(ext: State<Extensions>, enabled: bool) -> Result<ExtensionsList, String> {
    let hub = ext.0.clone();
    let folders: Vec<String> = {
        let mut reg = hub.registry.lock().unwrap();
        reg.developer_mode = enabled;
        reg.extensions
            .iter()
            .filter(|e| e.origin == Origin::Folder)
            .map(|e| e.manifest.id.clone())
            .collect()
    };
    hub.save()?;
    for id in &folders {
        if enabled {
            hub.start_if_allowed(id);
        } else {
            hub.stop(id);
        }
    }
    log::info!("extensions: developer mode {}", if enabled { "on" } else { "off" });
    hub.notify_changed();
    Ok(hub.list())
}

/// Read a package (a file: its signature is checked) or a development folder
/// (developer mode only) for the install sheet. Nothing is installed.
#[tauri::command]
pub fn extension_inspect(ext: State<Extensions>, path: String) -> Result<registry::Inspected, String> {
    let hub = &ext.0;
    let path = PathBuf::from(path);
    let (manifest, origin) = if path.is_dir() {
        if !hub.registry.lock().unwrap().developer_mode {
            return Err("loading a folder needs developer mode (Settings › Extensions)".into());
        }
        (registry::read_folder(&path)?, Origin::Folder)
    } else {
        (registry::read_package(&path)?.1, Origin::Signed)
    };
    let replaces = hub.registry.lock().unwrap().get(&manifest.id).is_some();
    Ok(registry::Inspected {
        manifest,
        origin,
        replaces,
    })
}

/// Install (or upgrade) after the user agreed to the permissions shown by
/// `extension_inspect`. The package is verified again: the sheet's answer
/// never stands in for the signature check.
#[tauri::command]
pub async fn extension_install(ext: State<'_, Extensions>, path: String) -> Result<ExtensionsList, String> {
    let hub = ext.0.clone();
    let path = PathBuf::from(path);
    let (manifest, origin, root) = if path.is_dir() {
        if !hub.registry.lock().unwrap().developer_mode {
            return Err("loading a folder needs developer mode (Settings › Extensions)".into());
        }
        let m = registry::read_folder(&path)?;
        let root = path.canonicalize().map_err(|e| e.to_string())?;
        (m, Origin::Folder, root)
    } else {
        let (bytes, m) = registry::read_package(&path)?;
        // An upgrade: stop the running copy before its files are replaced.
        hub.stop(&m.id);
        hub.stopped(&m.id).await;
        let root = registry::extract_package(&hub.dirs, &bytes, &m)?;
        (m, Origin::Signed, root)
    };
    let id = manifest.id.clone();
    hub.stop(&id);
    hub.stopped(&id).await;
    let entry = Installed {
        granted_scopes: manifest.scopes.clone(),
        manifest,
        origin,
        root,
        enabled: true,
        installed_at_ms: now_ms(),
    };
    hub.registry.lock().unwrap().upsert(entry);
    hub.save()?;
    hub.runners.lock().unwrap().remove(&id);
    log::info!("extensions: installed {id} ({origin:?})");
    hub.start_if_allowed(&id);
    hub.notify_changed();
    Ok(hub.list())
}

#[tauri::command]
pub async fn extension_set_enabled(
    ext: State<'_, Extensions>,
    id: String,
    enabled: bool,
) -> Result<ExtensionsList, String> {
    let hub = ext.0.clone();
    {
        let mut reg = hub.registry.lock().unwrap();
        let entry = reg.get_mut(&id).ok_or("no such extension")?;
        entry.enabled = enabled;
    }
    hub.save()?;
    if enabled {
        hub.runners.lock().unwrap().remove(&id);
        hub.start_if_allowed(&id);
    } else {
        hub.stop(&id);
        hub.stopped(&id).await;
    }
    hub.notify_changed();
    Ok(hub.list())
}

#[tauri::command]
pub async fn extension_uninstall(ext: State<'_, Extensions>, id: String) -> Result<ExtensionsList, String> {
    let hub = ext.0.clone();
    hub.stop(&id);
    hub.stopped(&id).await;
    let entry = {
        let mut reg = hub.registry.lock().unwrap();
        let entry = reg.get(&id).cloned().ok_or("no such extension")?;
        reg.extensions.retain(|e| e.manifest.id != id);
        entry
    };
    hub.save()?;
    hub.runners.lock().unwrap().remove(&id);
    registry::remove_files(&hub.dirs, &entry);
    log::info!("extensions: uninstalled {id}");
    hub.notify_changed();
    Ok(hub.list())
}

/// An event the frontend knows about first (a recording saved or analyzed, a
/// draft about to start).
#[tauri::command]
pub fn extension_dispatch_event(ext: State<Extensions>, kind: String, data: Value) -> Result<(), String> {
    if !FRONTEND_EVENTS.contains(&kind.as_str()) {
        return Err(format!("{kind} is not an event the app reports"));
    }
    ext.0.dispatch(&kind, data, None);
    Ok(())
}

/// A manifest-declared button was pressed. `context` is
/// `{ on, draft? , recordingId?, meetingId? }`.
#[tauri::command]
pub fn extension_invoke_action(
    ext: State<Extensions>,
    extension_id: String,
    action_id: String,
    context: Value,
) -> Result<(), String> {
    let hub = &ext.0;
    let manifest = hub
        .registry
        .lock()
        .unwrap()
        .get(&extension_id)
        .map(|e| e.manifest.clone())
        .ok_or("no such extension")?;
    let action = manifest.action(&action_id).ok_or("no such action")?;
    let on = context.get("on").and_then(Value::as_str).unwrap_or_default();
    if on != action.on {
        return Err(format!("the action belongs on a {}", action.on));
    }
    if !hub
        .runners
        .lock()
        .unwrap()
        .get(&extension_id)
        .is_some_and(|r| r.outbox.is_some())
    {
        return Err("the extension is not running".into());
    }
    let mut data = context;
    data["actionId"] = json!(action_id);
    hub.dispatch("action.invoked", data, Some(&extension_id));
    Ok(())
}

/// The frontend's answer to an `extension://import` request.
#[tauri::command]
pub fn extension_reply(
    ext: State<Extensions>,
    request_id: String,
    ok: bool,
    data: Option<Value>,
    error: Option<String>,
) {
    if let Some(tx) = ext.0.pending.lock().unwrap().remove(&request_id) {
        let _ = tx.send(if ok {
            Ok(data.unwrap_or(Value::Null))
        } else {
            Err(error.unwrap_or_else(|| "the import failed".into()))
        });
    }
}

// ---------------------------------------------------------------- helpers

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Epoch milliseconds as RFC 3339 UTC (`2026-12-09T06:00:00.000Z`).
pub fn iso8601(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_formats_utc() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(1_796_796_000_123), "2026-12-09T06:00:00.123Z");
        assert_eq!(iso8601(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn drafts_reach_only_extensions_that_may_read_them() {
        let m = |scopes: &[&str]| {
            Manifest::parse(
                json!({
                    "id": "demo",
                    "name": { "zh-TW": "示範", "en": "Demo" },
                    "scopes": scopes,
                    "events": ["action.invoked"],
                    "hosts": { "desktop": { "command": "run", "platforms": ["macos", "windows", "linux"] } }
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap()
        };
        let data = json!({ "on": "draft", "draft": { "id": "d1", "title": "Weekly", "meetingUrl": "https://x" } });
        let without = scrub_for(&m(&["events:subscribe"]), "action.invoked", data.clone());
        assert_eq!(without["draft"], json!({ "id": "d1" }));
        let with = scrub_for(&m(&["events:subscribe", "drafts:read"]), "action.invoked", data.clone());
        assert_eq!(with["draft"]["meetingUrl"], "https://x");
    }
}
