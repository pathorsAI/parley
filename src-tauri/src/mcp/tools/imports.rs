//! Audio and video imports. The frontend runs each import as a job (a long
//! recording transcribes for minutes, far past one RPC round trip); this
//! module starts it and, unless the caller opts out, waits it out by polling
//! the job's status — so a client gets the saved recording from one call.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::mcp::bridge::call_frontend;
use crate::mcp::context::McpContext;
use crate::mcp::registry::{tool, Domain, Field, Handler, ToolFuture};

pub(super) const DOMAIN: Domain = Domain {
    schemas,
    handlers: &[
        ("import_recording", Handler::Async(import_recording)),
        (
            "get_import_status",
            Handler::Forward(&[Field::Required("jobId")]),
        ),
    ],
};

/// How often a waiting `import_recording` asks how its job is doing.
const POLL_EVERY: Duration = Duration::from_secs(2);

/// The longest `import_recording` blocks. Past it the job keeps running in the
/// app and the call returns its current status, for get_import_status to
/// follow. Generous on purpose: hours of audio transcribe, diarize and analyze
/// well inside it.
const MAX_WAIT: Duration = Duration::from_secs(4 * 3600);

/// Status polls in a row that may fail (an occluded window answering late)
/// before the wait gives up on the job.
const POLL_ATTEMPTS: u32 = 3;

fn import_recording(state: &McpContext, args: Value) -> ToolFuture<'_> {
    Box::pin(async move {
        let rpc_args = import_args(&args)?;
        let wait = wait_flag(&args)?;
        let started = call_frontend(state, "import_recording", rpc_args).await?;
        if !wait {
            return Ok(started);
        }
        await_import(state, started, POLL_EVERY, MAX_WAIT).await
    })
}

/// The RPC arguments: `path` (required) and the optional fields, passed on as
/// given — the frontend validates them, by the same rules as its own import
/// doors. `wait` stays here: it only decides how this call returns.
fn import_args(args: &Value) -> anyhow::Result<Value> {
    let path = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!("path (absolute path of an audio or video file) is required")
        })?;
    let field = |key: &str| args.get(key).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "path": path,
        "title": field("title"),
        "createdAt": field("createdAt"),
        "folderId": field("folderId"),
        "folder": field("folder"),
        "speakerCount": field("speakerCount"),
    }))
}

fn wait_flag(args: &Value) -> anyhow::Result<bool> {
    match args.get("wait") {
        None | Some(Value::Null) => Ok(true),
        Some(Value::Bool(wait)) => Ok(*wait),
        Some(_) => anyhow::bail!("wait must be a boolean"),
    }
}

fn job_id(status: &Value) -> Option<&str> {
    status.get("jobId").and_then(Value::as_str)
}

/// Follow an import job from `status` until it is saved (its status is the
/// result), fails (the job's error becomes this call's), or `max_wait` passes
/// (the still-running status is returned so the caller can keep polling).
async fn await_import(
    state: &McpContext,
    mut status: Value,
    every: Duration,
    max_wait: Duration,
) -> anyhow::Result<Value> {
    let deadline = Instant::now() + max_wait;
    let mut misses = 0;
    loop {
        match status.get("stage").and_then(Value::as_str) {
            Some("saved") => return Ok(status),
            Some("failed") => {
                let error = status
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                let job = job_id(&status).unwrap_or("?");
                anyhow::bail!("import_recording failed (job {job}): {error}");
            }
            Some(_) => {}
            None => anyhow::bail!("the Parley app answered import_recording without a job stage"),
        }
        if Instant::now() >= deadline {
            return Ok(status);
        }
        let job = job_id(&status)
            .ok_or_else(|| anyhow::anyhow!("the Parley app answered import_recording without a jobId"))?
            .to_string();
        tokio::time::sleep(every).await;
        match call_frontend(state, "get_import_status", json!({ "jobId": job })).await {
            Ok(next) => {
                status = next;
                misses = 0;
            }
            Err(_) if misses + 1 < POLL_ATTEMPTS => misses += 1,
            Err(err) => {
                return Err(err.context(format!(
                    "lost track of import job {job} — it may still be running; check it with get_import_status"
                )));
            }
        }
    }
}

fn schemas() -> Vec<Value> {
    vec![
        tool(
            "import_recording",
            "Import an audio or video file as a recording",
            "Import a local audio or video file as a normal personal recording — the same \
             pipeline as dragging the file onto the Parley window and running the import \
             wizard with its defaults, with no dialogs: batch transcription with the app's \
             own transcription provider and credentials, voice diarization (speaker count \
             auto-detected unless speakerCount is given), no trimming, then the first \
             analysis (meeting kind auto-detected; findings, action items and the brief) \
             when an AI provider is set up and auto-analysis is on. Video containers (mp4, \
             webm) are fine: only their audio track is transcribed. Accepted extensions: \
             mp3, m4a, wav, aac, flac, ogg, oga, opus, wma, webm, mp4 — use \
             import_transcript for .txt files. The import runs as a job inside the app. By \
             default (wait: true) this call blocks until the job settles and returns { \
             jobId, stage: \"saved\", id, title, createdAt, durationMs, folderId, analyzed, \
             brief, analysisSkipped, analysisError, speakers, warnings }, or fails with the \
             job's error (e.g. no transcription credential, file missing, unsupported \
             type). It waits up to 4 hours, then returns the still-running status. A 1-hour \
             recording typically takes several minutes; if your client cannot hold a call \
             that long, pass wait: false to get { jobId, stage } at once and poll \
             get_import_status. Requires the Parley app to be running; jobs are forgotten \
             when it restarts.",
            json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Absolute local path of the audio or video file."
                    },
                    "title": {
                        "type": "string",
                        "description": "Recording title; omit to derive it from the file name."
                    },
                    "createdAt": {
                        "type": ["string", "number"],
                        "description": "When the meeting happened: ISO 8601 or epoch ms. Omit to use a YYYY-MM-DD in the file name, else the file's modification time."
                    },
                    "folderId": {
                        "type": "string",
                        "description": "Existing personal folder id (from list_folders). Omit (and omit folder) for the default save folder set in Settings, else the personal root."
                    },
                    "folder": {
                        "type": "string",
                        "description": "Personal folder NAME instead of folderId: adopted if it exists, created if missing (the import_transcript rule)."
                    },
                    "speakerCount": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "description": "How many speakers the voice diarization should find; omit to auto-detect."
                    },
                    "wait": {
                        "type": "boolean",
                        "description": "Block until the import finishes (default true). false returns the job status at once; follow it with get_import_status."
                    }
                },
                "required": ["path"]
            }),
        ),
        tool(
            "get_import_status",
            "Check on an import_recording job",
            "Read-only. Where an import_recording job stands: { jobId, stage, path, \
             queuedAt, updatedAt } plus, once stage is \"saved\", the recording's id, \
             title, createdAt, durationMs, folderId, analyzed, brief, analysisSkipped, \
             analysisError, speakers and warnings — or error when stage is \"failed\". \
             Stages in order: queued, decoding, uploading, transcribing, diarizing, saving, \
             analyzing, then saved or failed. Imports run one at a time, so a job waits as \
             queued behind an earlier one. An unknown jobId means the app restarted since \
             the job started.",
            json!({
                "type": "object",
                "properties": {
                    "jobId": { "type": "string", "description": "The jobId import_recording returned." }
                },
                "required": ["jobId"]
            }),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::{json, Value};

    use super::{await_import, import_args, wait_flag};
    use crate::mcp::context::McpContext;
    use crate::mcp::tests::harness;

    const FAST: Duration = Duration::from_millis(10);
    const LONG: Duration = Duration::from_secs(60);

    /// Stands in for the webview: answers each RPC with the next of `answers`
    /// (repeating the last), and records the commands it received.
    fn spawn_job_frontend(
        state: &McpContext,
        answers: Vec<Value>,
    ) -> (tokio::task::JoinHandle<()>, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        let (commands, results) = (state.commands_path.clone(), state.results_path.clone());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let task = tokio::spawn(async move {
            use std::io::Write;
            let mut answered = std::collections::HashSet::new();
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                let raw = std::fs::read_to_string(&commands).unwrap_or_default();
                for cmd in raw
                    .lines()
                    .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                {
                    let Some(id) = cmd.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    if !answered.insert(id.to_string()) {
                        continue;
                    }
                    let n = log.lock().unwrap().len();
                    log.lock()
                        .unwrap()
                        .push(json!({ "action": cmd["action"], "args": cmd["args"] }));
                    let data = answers[n.min(answers.len() - 1)].clone();
                    let mut file = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&results)
                        .unwrap();
                    writeln!(file, "{}", json!({ "id": id, "ok": true, "data": data })).unwrap();
                }
            }
        });
        (task, seen)
    }

    #[tokio::test]
    async fn waits_out_a_job_until_it_is_saved() {
        let (state, dir, _) = harness("import-saved");
        let saved = json!({ "jobId": "j1", "stage": "saved", "id": "rec-9", "analyzed": true });
        let (frontend, seen) = spawn_job_frontend(
            &state,
            vec![
                json!({ "jobId": "j1", "stage": "transcribing" }),
                json!({ "jobId": "j1", "stage": "analyzing" }),
                saved.clone(),
            ],
        );
        let started = json!({ "jobId": "j1", "stage": "queued" });
        let result = await_import(&state, started, FAST, LONG).await.unwrap();
        frontend.abort();
        assert_eq!(result, saved);
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert!(seen.iter().all(|c| *c
            == json!({ "action": "get_import_status", "args": { "jobId": "j1" } })));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_failed_job_fails_the_call_with_its_error() {
        let (state, dir, _) = harness("import-failed");
        let (frontend, _) = spawn_job_frontend(
            &state,
            vec![json!({ "jobId": "j1", "stage": "failed", "error": "file missing" })],
        );
        let started = json!({ "jobId": "j1", "stage": "decoding" });
        let err = await_import(&state, started, FAST, LONG)
            .await
            .unwrap_err();
        frontend.abort();
        assert_eq!(
            err.to_string(),
            "import_recording failed (job j1): file missing"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_settled_start_returns_without_polling() {
        // No frontend: any poll would time out.
        let (state, dir, _) = harness("import-settled");
        let saved = json!({ "jobId": "j1", "stage": "saved", "id": "rec-1" });
        assert_eq!(
            await_import(&state, saved.clone(), FAST, LONG).await.unwrap(),
            saved
        );
        let failed = json!({ "jobId": "j1", "stage": "failed", "error": "no credential" });
        assert!(await_import(&state, failed, FAST, LONG)
            .await
            .unwrap_err()
            .to_string()
            .ends_with("no credential"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn past_the_wait_limit_the_running_status_comes_back() {
        // The job keeps running in the app; the caller follows it with
        // get_import_status instead of being told it failed.
        let (state, dir, _) = harness("import-deadline");
        let running = json!({ "jobId": "j1", "stage": "transcribing" });
        let result = await_import(&state, running.clone(), FAST, Duration::ZERO)
            .await
            .unwrap();
        assert_eq!(result, running);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_status_without_a_stage_or_job_is_an_error() {
        let (state, dir, _) = harness("import-malformed");
        let no_stage = await_import(&state, json!({ "jobId": "j1" }), FAST, LONG).await;
        assert!(no_stage.unwrap_err().to_string().contains("without a job stage"));
        let no_job = await_import(&state, json!({ "stage": "queued" }), FAST, LONG).await;
        assert!(no_job.unwrap_err().to_string().contains("without a jobId"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn arguments_are_checked_before_anything_is_queued() {
        assert!(import_args(&json!({})).is_err());
        assert!(import_args(&json!({ "path": "  " })).is_err());
        assert_eq!(
            import_args(&json!({ "path": " /tmp/a.mp4 ", "speakerCount": 2, "wait": false }))
                .unwrap(),
            json!({ "path": "/tmp/a.mp4", "title": null, "createdAt": null, "folderId": null,
                    "folder": null, "speakerCount": 2 })
        );
        assert!(wait_flag(&json!({})).unwrap());
        assert!(wait_flag(&json!({ "wait": null })).unwrap());
        assert!(!wait_flag(&json!({ "wait": false })).unwrap());
        assert!(wait_flag(&json!({ "wait": "no" })).is_err());
    }
}
