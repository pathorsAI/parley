//! Running one extension: start its process, speak JSON-RPC over its stdio,
//! write its stderr to its log, and start it again when it crashes (with
//! backoff, giving up after repeated quick failures). Stopping it — disable,
//! uninstall, app quit — sends `shutdown`, waits briefly, then kills it.

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, Notify};

use super::manifest::Manifest;
use super::rpc::{self, Incoming};
use super::Hub;

/// How long an extension gets to exit on its own after `shutdown`.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// A run shorter than this counts as a quick failure.
const QUICK_FAILURE: Duration = Duration::from_secs(10);
/// Quick failures in a row after which Parley stops restarting it.
const MAX_QUICK_FAILURES: u32 = 5;
/// The longest wait between restarts.
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// How long reading the login shell's PATH may take before Parley gives up on it.
#[cfg(unix)]
const SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(3);
/// Marks where the PATH starts in the shell's output, past any banner it prints.
#[cfg(unix)]
const PATH_MARKER: &str = "__PARLEY_PATH__=";

/// The PATH an extension is started with. An app opened from Finder or the
/// Dock inherits launchd's bare PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), so a
/// script extension (`#!/usr/bin/env node`) would not find an interpreter the
/// user installed with Homebrew or nvm. Read the user's login-shell PATH once
/// and use it; fall back to the app's own PATH when that fails.
async fn extension_path() -> Option<String> {
    static PATH: tokio::sync::OnceCell<Option<String>> = tokio::sync::OnceCell::const_new();
    PATH.get_or_init(login_shell_path).await.clone()
}

#[cfg(unix)]
async fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty())?;
    let mut cmd = tokio::process::Command::new(shell);
    cmd.args(["-ilc", &format!("printf '%s%s' '{PATH_MARKER}' \"$PATH\"")])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(SHELL_PATH_TIMEOUT, cmd.output()).await.ok()?.ok()?;
    parse_shell_path(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(not(unix))]
async fn login_shell_path() -> Option<String> {
    None
}

/// The PATH from the shell's output: what follows the marker on its line.
#[cfg(unix)]
fn parse_shell_path(output: &str) -> Option<String> {
    let rest = &output[output.rfind(PATH_MARKER)? + PATH_MARKER.len()..];
    let path = rest.lines().next().unwrap_or("").trim();
    (!path.is_empty()).then(|| path.to_string())
}

/// The wait before restart number `attempt` (1-based): 1 s, 2 s, 4 s … 60 s.
pub fn backoff(attempt: u32) -> Duration {
    let secs = 1u64 << attempt.saturating_sub(1).min(6);
    Duration::from_secs(secs).min(MAX_BACKOFF)
}

/// What Parley tells the user about a running extension.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RunState {
    Starting,
    Running,
    /// Exited; waiting to start again.
    Restarting,
    /// Failed too often; Parley stopped trying until it is re-enabled.
    Crashed,
    Stopped,
}

/// The handle the hub keeps for a supervised extension.
pub struct Runner {
    pub state: RunState,
    pub status: Option<rpc::UiStatus>,
    pub last_error: Option<String>,
    /// Lines for the process's stdin, while one is running.
    pub outbox: Option<mpsc::UnboundedSender<String>>,
    /// Ends the supervisor.
    pub stop: Arc<Notify>,
}

/// Everything the supervisor needs to start the process.
pub struct Launch {
    pub manifest: Manifest,
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub log_path: PathBuf,
    pub granted_scopes: Vec<String>,
}

/// Supervise one extension until `stop` is notified.
pub async fn supervise(hub: Arc<Hub>, launch: Launch, stop: Arc<Notify>) {
    let id = launch.manifest.id.clone();
    let mut quick_failures = 0u32;
    let mut attempt = 0u32;
    loop {
        hub.set_state(&id, RunState::Starting, None);
        let started = Instant::now();
        let outcome = run_once(&hub, &launch, &stop).await;
        hub.live.detach_extension(&hub.app, &id);
        hub.set_outbox(&id, None);
        let reason = match outcome {
            Exit::Stopped => {
                hub.set_state(&id, RunState::Stopped, None);
                log_line(&launch.log_path, "parley: stopped");
                return;
            }
            Exit::Exited(reason) => reason,
        };
        log_line(&launch.log_path, &format!("parley: {reason}"));
        log::warn!("extensions: {id} {reason}");
        if started.elapsed() < QUICK_FAILURE {
            quick_failures += 1;
        } else {
            quick_failures = 0;
            attempt = 0;
        }
        if quick_failures >= MAX_QUICK_FAILURES {
            hub.set_state(&id, RunState::Crashed, Some(reason));
            log_line(&launch.log_path, "parley: giving up after repeated failures");
            return;
        }
        attempt += 1;
        hub.set_state(&id, RunState::Restarting, Some(reason));
        tokio::select! {
            _ = tokio::time::sleep(backoff(attempt)) => {}
            _ = stop.notified() => {
                hub.set_state(&id, RunState::Stopped, None);
                return;
            }
        }
    }
}

enum Exit {
    Stopped,
    Exited(String),
}

async fn run_once(hub: &Arc<Hub>, launch: &Launch, stop: &Arc<Notify>) -> Exit {
    let id = launch.manifest.id.clone();
    let Some(desktop) = launch.manifest.hosts.desktop.as_ref() else {
        return Exit::Exited("no desktop host".into());
    };
    let _ = std::fs::create_dir_all(&launch.data_dir);
    if let Some(parent) = launch.log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    rotate_log(&launch.log_path);
    let program = launch.root.join(&desktop.command);
    let mut cmd = tokio::process::Command::new(&program);
    cmd.args(&desktop.args)
        .current_dir(&launch.root)
        .env("PARLEY_EXTENSION_ID", &id)
        .env("PARLEY_EXTENSION_DATA_DIR", &launch.data_dir)
        .env("PARLEY_VERSION", env!("CARGO_PKG_VERSION"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(path) = extension_path().await {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    {
        // No console window flashing up for a background process.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Exit::Exited(format!("could not start {}: {e}", program.display())),
    };
    log_line(&launch.log_path, &format!("parley: started (pid {:?})", child.id()));
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");

    // Writer: everything for the process goes through one queue.
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let writer = tauri::async_runtime::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err()
                || stdin.write_all(b"\n").await.is_err()
                || stdin.flush().await.is_err()
            {
                break;
            }
        }
    });
    // stderr → the extension's log.
    let log_path = launch.log_path.clone();
    let err_task = tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            log_line(&log_path, &line);
        }
    });

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let init_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let _ = tx.send(rpc::request(
        init_id,
        "initialize",
        json!({
            "protocolVersion": rpc::PROTOCOL_VERSION,
            "parley": {
                "version": env!("CARGO_PKG_VERSION"),
                "platform": super::manifest::current_platform(),
            },
            "extension": {
                "id": id,
                "dataDir": launch.data_dir,
                "grantedScopes": launch.granted_scopes,
                "events": launch.manifest.events,
            },
        }),
    ));
    // Events and actions reach it only once it has answered `initialize`
    // (see `handle_line`).

    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();
    let exit = loop {
        buf.clear();
        tokio::select! {
            read = read_line_bounded(&mut reader, &mut buf) => match read {
                Ok(0) => break None,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf);
                    let line = line.trim();
                    if line.is_empty() { continue; }
                    handle_line(hub, &launch.manifest, line, init_id, &tx);
                }
                Err(e) => {
                    log_line(&launch.log_path, &format!("parley: stdout read failed: {e}"));
                    break None;
                }
            },
            status = child.wait() => break Some(status),
            _ = stop.notified() => {
                let _ = tx.send(rpc::notification("shutdown", json!({})));
                let waited = tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await;
                if waited.is_err() {
                    let _ = child.kill().await;
                }
                writer.abort();
                err_task.abort();
                return Exit::Stopped;
            }
        }
    };
    let status = match exit {
        Some(s) => s.ok(),
        // stdout closed: give the process a moment to exit, then make sure.
        None => match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(s) => s.ok(),
            Err(_) => {
                let _ = child.kill().await;
                None
            }
        },
    };
    writer.abort();
    let _ = tokio::time::timeout(Duration::from_millis(500), err_task).await;
    Exit::Exited(match status {
        Some(s) => format!("exited ({s})"),
        None => "closed its output".to_string(),
    })
}

/// Read one line of at most [`rpc::MAX_LINE_BYTES`].
async fn read_line_bounded<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> std::io::Result<usize> {
    use tokio::io::AsyncReadExt;
    let mut limited = reader.take(rpc::MAX_LINE_BYTES as u64 + 1);
    let n = limited.read_until(b'\n', buf).await?;
    if buf.len() > rpc::MAX_LINE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "a message longer than the limit",
        ));
    }
    Ok(n)
}

fn handle_line(
    hub: &Arc<Hub>,
    manifest: &Manifest,
    line: &str,
    init_id: u64,
    tx: &mpsc::UnboundedSender<String>,
) {
    match rpc::parse_line(line) {
        Incoming::Response { id, error, .. } => {
            if id == json!(init_id) {
                match error {
                    // An extension that refuses to start is stopped, not
                    // restarted: it would refuse again.
                    Some(e) => {
                        hub.set_error(&manifest.id, format!("initialize failed: {e}"));
                        hub.stop_self(&manifest.id);
                    }
                    None => {
                        hub.set_outbox(&manifest.id, Some(tx.clone()));
                        hub.set_state(&manifest.id, RunState::Running, None);
                    }
                }
            }
        }
        Incoming::Invalid { id, error } => {
            let _ = tx.send(rpc::error_reply(&id, &error));
        }
        Incoming::Request { id, method, params } => {
            let hub = hub.clone();
            let manifest = manifest.clone();
            let tx = tx.clone();
            tauri::async_runtime::spawn(async move {
                let reply = match hub.call(&manifest, &method, params).await {
                    Ok(result) => rpc::ok_reply(&id, result),
                    Err(e) => rpc::error_reply(&id, &e),
                };
                let _ = tx.send(reply);
            });
        }
        Incoming::Notification { method, params } => {
            let hub = hub.clone();
            let manifest = manifest.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = hub.call(&manifest, &method, params).await {
                    log::warn!(
                        "extensions: {} notification {method} failed: {}",
                        manifest.id,
                        e.message
                    );
                }
            });
        }
    }
}

/// Keep a log from growing without bound: past 1 MB it becomes `.log.1`.
fn rotate_log(path: &std::path::Path) {
    if std::fs::metadata(path).map(|m| m.len() > 1_000_000).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("log.1"));
    }
}

pub fn log_line(path: &std::path::Path, line: &str) {
    let stamp = chrono_like_now();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{stamp} {line}");
    }
}

/// `YYYY-MM-DDTHH:MM:SSZ` without a date crate.
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    super::iso8601(secs * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_login_shell_path_is_read_past_any_banner() {
        let out = "Welcome!\n__PARLEY_PATH__=/opt/homebrew/bin:/usr/bin";
        assert_eq!(parse_shell_path(out).as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(parse_shell_path("no marker here"), None);
        assert_eq!(parse_shell_path("__PARLEY_PATH__="), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_login_shell_path_is_read_from_the_users_shell() {
        if std::env::var("SHELL").map(|s| s.is_empty()).unwrap_or(true) {
            return;
        }
        let path = login_shell_path().await.expect("a PATH from the login shell");
        assert!(path.contains("/usr/bin"), "{path}");
    }

    #[test]
    fn backoff_doubles_up_to_a_minute() {
        let secs: Vec<u64> = (1..=9).map(|a| backoff(a).as_secs()).collect();
        assert_eq!(secs, vec![1, 2, 4, 8, 16, 32, 60, 60, 60]);
    }

    #[tokio::test]
    async fn overlong_lines_are_refused() {
        let data = vec![b'x'; rpc::MAX_LINE_BYTES + 10];
        let mut reader = BufReader::new(&data[..]);
        let mut buf = Vec::new();
        assert!(read_line_bounded(&mut reader, &mut buf).await.is_err());
        let mut reader = BufReader::new(&b"{}\nnext"[..]);
        let mut buf = Vec::new();
        assert_eq!(read_line_bounded(&mut reader, &mut buf).await.unwrap(), 3);
    }
}
