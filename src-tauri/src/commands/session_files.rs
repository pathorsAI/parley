//! The live session as the MCP server sees it: the snapshot the frontend
//! writes, the queue of commands the server appends for it, and the results
//! the frontend appends back for RPC-style commands.

use std::path::{Path, PathBuf};

use tauri::AppHandle;

use super::config::{app_config_file, append_line, read_config_file, write_config_file};

/// Path to the live session snapshot the built-in MCP server reads.
pub(crate) fn session_path(app: &AppHandle) -> Result<PathBuf, String> {
    app_config_file(app, "session.json")
}

/// Write the live session snapshot (meeting status, transcript, todos,
/// evaluations) so MCP clients can read the current meeting state.
#[tauri::command]
pub fn write_session(app: AppHandle, json: String) -> Result<(), String> {
    write_config_file(&app, "session.json", &json)
}

/// Append-only queue of mutation commands the MCP server writes and the
/// frontend applies (add/check/remove todo, add/remove evaluation).
pub(crate) fn session_commands_path(app: &AppHandle) -> Result<PathBuf, String> {
    app_config_file(app, "session_commands.jsonl")
}

/// Empty the command queue, which otherwise grows for the app's whole life (the
/// frontend re-reads it every poll). The emptied file starts with a unique
/// `{"reset": …}` marker line: the frontend remembers the queue's first line,
/// so it recognises the truncation even if the file has grown past its old
/// cursor again before the next read (src/lib/sessionCommandQueue.ts), and
/// skips the marker itself (it carries no `action`). A missing or empty queue
/// is left alone. Only call this when no other instance is using the queue —
/// see `mcp::server`.
pub(crate) fn reset_session_command_queue(path: &Path) -> std::io::Result<bool> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.len() > 0 => {}
        _ => return Ok(false),
    }
    let marker = serde_json::json!({ "reset": uuid::Uuid::new_v4().to_string() });
    std::fs::write(path, format!("{marker}\n"))?;
    Ok(true)
}

/// Read the pending session-command queue (one JSON object per line). The
/// frontend polls this and applies commands it hasn't seen yet.
#[tauri::command]
pub fn read_session_commands(app: AppHandle) -> Result<String, String> {
    read_config_file(&app, "session_commands.jsonl")
}

/// Append-only results file for RPC-style session commands: the MCP server
/// enqueues a command carrying an `id`, the frontend executes it and appends
/// `{ id, ok, data|error }` here, and the MCP handler polls for its id.
pub(crate) fn session_command_results_path(app: &AppHandle) -> Result<PathBuf, String> {
    app_config_file(app, "session_command_results.jsonl")
}

/// Append one RPC command result (a JSON object line) for the MCP server to
/// pick up. Called by the frontend after executing a command that carried an id.
#[tauri::command]
pub fn append_session_command_result(app: AppHandle, json: String) -> Result<(), String> {
    append_line(&session_command_results_path(&app)?, json.trim())
}

#[cfg(test)]
mod tests {
    use super::reset_session_command_queue;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("parley-queue-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("session_commands.jsonl")
    }

    #[test]
    fn reset_replaces_the_queue_with_a_unique_marker() {
        let path = scratch("reset");
        std::fs::write(&path, "{\"action\":\"add_todo\",\"args\":{}}\n".repeat(3)).unwrap();
        assert!(reset_session_command_queue(&path).unwrap());
        let first = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = first.lines().collect();
        assert_eq!(lines.len(), 1);
        let marker: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert!(marker.get("reset").and_then(|v| v.as_str()).is_some());
        assert!(marker.get("action").is_none());

        // A second reset writes a different marker, so it is told apart too.
        std::fs::write(&path, format!("{first}{{\"action\":\"x\",\"args\":{{}}}}\n")).unwrap();
        assert!(reset_session_command_queue(&path).unwrap());
        assert_ne!(std::fs::read_to_string(&path).unwrap(), first);
    }

    #[test]
    fn reset_leaves_a_missing_or_empty_queue_alone() {
        let path = scratch("empty");
        assert!(!reset_session_command_queue(&path).unwrap());
        assert!(!path.exists());
        std::fs::write(&path, "").unwrap();
        assert!(!reset_session_command_queue(&path).unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
    }
}
