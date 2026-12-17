//! Local history of finished meetings — recording + analysis, saved on disk so
//! the user can reopen any past session and replay it.
//!
//! Layout: `<app_data_dir>/history/<id>/` holds three files:
//!
//! - `meta.json` — the full `HistoryEntry` (segments, findings, action items,
//!   negotiation context). Written verbatim by the frontend so the schema lives
//!   in one place (TypeScript).
//! - `summary.json` — a lightweight card for the history grid, so listing never
//!   has to parse every full entry.
//! - `audio.ogg` — Ogg/Opus recording (live: encoded from the captured mix;
//!   upload: the source file compressed). Optional.
//!
//! The frontend owns the JSON shapes; Rust only does file I/O + audio placement.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};

/// Base directory for all history entries (`<app_data_dir>/history`). Also used
/// by the MCP server (mcp.rs) for its read-only recording tools.
pub(crate) fn history_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("history"))
}

/// Reduce an id to a single safe path component (it's a minted UUID, but guard
/// against separators/traversal regardless).
pub(crate) fn safe_id(id: &str) -> String {
    id.replace(['/', '\\', '.'], "-")
}

/// Move a file, falling back to copy+remove across filesystems (the temp dir and
/// the app-data dir are often different mounts, where `rename` fails with EXDEV).
fn move_file(src: &Path, dest: &Path) -> Result<(), String> {
    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dest).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(src);
    Ok(())
}

/// Result of `read_history_entry`: the raw `meta.json` plus the resolved absolute
/// path to the recording (if the file exists), which the frontend turns into an
/// `asset://` URL with `convertFileSrc`.
#[derive(Serialize)]
pub struct HistoryRead {
    meta: serde_json::Value,
    #[serde(rename = "audioPath")]
    audio_path: Option<String>,
    /// The recording's size on disk, so cloud sync can refuse one the cloud
    /// would reject (over its 100 MB body limit) without reading it.
    #[serde(rename = "audioBytes")]
    audio_bytes: Option<u64>,
}

/// Save (or overwrite) a history entry. `meta_json` / `summary_json` are written
/// verbatim. If `audio_source_path` is given it becomes `audio.ogg`:
///   - `compress = true`  (upload): Opus at 16 kHz mono — the file already
///     compressed for its transcription when there is one, else the source
///     encoded now (see [`place_upload_audio`]).
///   - `compress = false` (live): the source is already an encoded temp `.ogg`,
///     so just move it into place.
/// Returns the absolute entry directory.
///
/// `async` + `spawn_blocking` deliberately: a plain `#[tauri::command]` runs on
/// the MAIN THREAD, and the `compress = true` branch decodes and re-encodes the
/// whole source recording — over a minute of CPU for a long meeting. Every other
/// command (and every window) queues behind the main thread while that runs, so
/// saving an uploaded recording used to freeze the app outright — voice typing
/// included, which is exactly when the user wants to dictate elsewhere.
#[tauri::command]
pub async fn save_history_entry(
    app: AppHandle,
    id: String,
    summary_json: String,
    meta_json: String,
    audio_source_path: Option<String>,
    compress: bool,
) -> Result<String, String> {
    let dir = history_dir(&app)?.join(safe_id(&id));
    tauri::async_runtime::spawn_blocking(move || {
        write_entry(&dir, summary_json, meta_json, audio_source_path, compress)
    })
    .await
    .map_err(|e| format!("history save task panicked: {e}"))?
}

/// The file-side of [`save_history_entry`], split out so it can run on a
/// blocking worker. Synchronous by design; do not call it from the main thread.
fn write_entry(
    dir: &Path,
    summary_json: String,
    meta_json: String,
    audio_source_path: Option<String>,
    compress: bool,
) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;

    if let Some(src) = audio_source_path.filter(|s| !s.trim().is_empty()) {
        let src = PathBuf::from(src);
        let dest = dir.join("audio.ogg");
        if compress {
            place_upload_audio(&src, &dest)?;
        } else {
            move_file(&src, &dest)?;
        }
    }

    std::fs::write(dir.join("summary.json"), summary_json).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("meta.json"), meta_json).map_err(|e| e.to_string())?;
    log::info!("history: saved entry {}", dir.to_string_lossy());
    Ok(dir.to_string_lossy().into_owned())
}

/// Put an uploaded recording's audio at `dest` as Opus, cheapest way first:
///   1. the file compressed for its transcription moments ago (replay.rs keeps
///      it): moved into place, no second encode of the same source;
///   2. a source that already is 16 kHz mono low-bitrate Opus (a split part,
///      the app's own recording): copied as is — copied, never moved, since it
///      may be the user's own file;
///   3. otherwise compressed now, falling back to a raw copy for an odd codec.
fn place_upload_audio(src: &Path, dest: &Path) -> Result<(), String> {
    if let Some(tmp) = crate::replay_audio::take_compressed(src) {
        log::info!("history: reusing the upload's compressed audio");
        return move_file(&tmp, dest);
    }
    if crate::replay_audio::is_upload_ready(src) {
        std::fs::copy(src, dest).map_err(|e| e.to_string())?;
        return Ok(());
    }
    match crate::replay_audio::compress_for_upload(src) {
        Ok(tmp) => move_file(&tmp, dest),
        Err(e) => {
            log::warn!("history: compress failed ({e}); copying raw source");
            std::fs::copy(src, dest).map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}

/// Save an entry pulled from the cloud: when `audio_url` is given, fetch the
/// recording HERE (reqwest, bearer auth — off the JS↔Rust IPC, no `number[]`
/// round-trip) and write `audio.ogg` plus the meta/summary JSON, so a cloud-only
/// recording becomes an ordinary local entry that loads into replay unchanged.
///
/// The audio is fetched BEFORE anything is written, so a failed download leaves
/// nothing partial for a new entry and doesn't disturb the existing files for a
/// "stale" re-pull (the on-disk invariant: a summary claiming `hasAudio` always
/// has `audio.ogg`). Mirrors pushLocalEntry's "audio first, then commit".
#[tauri::command]
pub async fn save_remote_history_entry(
    app: AppHandle,
    id: String,
    summary_json: String,
    meta_json: String,
    audio_url: Option<String>,
    token: Option<String>,
) -> Result<String, String> {
    // Fetch the audio first — bail (writing nothing) if it fails.
    let audio_bytes = match (audio_url, token) {
        (Some(url), Some(token)) => Some(fetch_cloud_audio(&url, &token).await?),
        _ => None,
    };
    let dir = history_dir(&app)?.join(safe_id(&id));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if let Some(bytes) = &audio_bytes {
        std::fs::write(dir.join("audio.ogg"), bytes).map_err(|e| e.to_string())?;
    }
    std::fs::write(dir.join("summary.json"), summary_json).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("meta.json"), meta_json).map_err(|e| e.to_string())?;
    log::info!("history: saved remote entry {}", dir.to_string_lossy());
    Ok(dir.to_string_lossy().into_owned())
}

/// The longest a cloud audio download may take end to end. Generous — an hour of
/// Opus is ~10 MB — but finite: without it a stalled connection left the
/// download (and the "downloading…" state the user sees) waiting forever.
const AUDIO_DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);
/// Giving up on a server that never accepts the connection takes far less.
const AUDIO_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Fetch a cloud recording (bearer auth) and check that what came back is audio
/// before anyone writes it as `audio.ogg`.
async fn fetch_cloud_audio(url: &str, token: &str) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(AUDIO_CONNECT_TIMEOUT)
        .timeout(AUDIO_DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let build = crate::transcription::parley::client_id();
    let res = crate::app_signature::send_signed("GET", url, token, || {
        client
            .get(url)
            .bearer_auth(token)
            .header("X-Parley-Client", &build)
    })
    .await
    .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("audio download failed: {}", res.status()));
    }
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = Vec::from(res.bytes().await.map_err(|e| e.to_string())?);
    if !looks_like_audio(&bytes, content_type.as_deref()) {
        log::warn!(
            "history: audio download returned {} bytes that are not audio (content-type {:?})",
            bytes.len(),
            content_type
        );
        return Err("audio download returned an error page instead of the recording".into());
    }
    Ok(bytes)
}

/// Whether a downloaded body can be a recording rather than, say, an HTML error
/// page or a JSON error served with a 200. Recordings are Ogg from every
/// platform — except a desktop upload whose compression failed, which is kept
/// (and synced) as a raw copy of the source under the same `audio.ogg` name, and
/// that can be any container the importer accepts (WMA/ASF, AIFF, CAF, …).
/// Listing audio magics would refuse whichever one was missed and leave that
/// entry unsyncable everywhere else, so this rejects what an error looks like
/// instead: an empty body, a text/JSON content type, or a body that opens (after
/// an optional BOM and whitespace) like markup or JSON. No audio container
/// starts with `<`, `{` or `[`.
fn looks_like_audio(bytes: &[u8], content_type: Option<&str>) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if let Some(ct) = content_type {
        let mime = ct
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if mime.starts_with("text/") || mime == "application/json" || mime.ends_with("+json") {
            return false;
        }
    }
    let body = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let first = body.iter().find(|b| !b.is_ascii_whitespace());
    !matches!(first, Some(b'<' | b'{' | b'['))
}

/// Write the bundled onboarding sample's `audio.ogg` from bytes the webview
/// sends as the raw IPC body (entry id in the `x-entry-id` header). The sample's
/// audio ships inside the frontend assets, not as a file Rust can reach, so no
/// path-based save fits. Writes ONLY the recording: the caller then saves
/// meta/summary through [`save_history_entry`], keeping the on-disk invariant
/// that a summary claiming `hasAudio` always has `audio.ogg`.
///
/// Restricted to `sample-` ids so a webview bug can never overwrite a real
/// recording through this door.
#[tauri::command]
pub async fn write_sample_audio(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    const MAX_BYTES: usize = 20 * 1024 * 1024;
    let id = request
        .headers()
        .get("x-entry-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-entry-id header")?
        .to_string();
    if !id.starts_with("sample-") {
        return Err("write_sample_audio only accepts sample entries".into());
    }
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected a raw audio body".into());
    };
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(format!("sample audio has an unexpected size ({} bytes)", bytes.len()));
    }
    let dir = history_dir(&app)?.join(safe_id(&id));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("audio.ogg"), bytes).map_err(|e| e.to_string())?;
    log::info!("history: wrote sample audio {}", dir.to_string_lossy());
    Ok(())
}

/// Download a cloud audio file to a temp cache path and return it, so an ORG
/// recording can be replayed WITHOUT persisting it under the personal `history/`
/// dir (org recordings must never pollute the local history list). Fetched here
/// (reqwest, bearer auth) so the multi-MB blob never crosses the JS↔Rust IPC. The
/// file lands in `<app_cache_dir>/org-audio/<id>.ogg`; replay reads it via
/// `convertFileSrc`. Re-downloaded on each open (a cache, not a record).
#[tauri::command]
pub async fn download_remote_audio(
    app: AppHandle,
    id: String,
    url: String,
    token: String,
) -> Result<String, String> {
    let bytes = fetch_cloud_audio(&url, &token).await?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("org-audio");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{}.ogg", safe_id(&id)));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// List every entry's `summary.json` (raw strings; the frontend parses + sorts).
/// Missing/corrupt summaries are skipped rather than failing the whole list.
///
/// `async` + `spawn_blocking` for the same reason as [`save_history_entry`]: this
/// opens one file per recording, and the library re-lists on every focus and
/// every history update. On the main thread that is a stall of every window
/// (voice typing included) that grows with the size of the library.
#[tauri::command]
pub async fn list_history(app: AppHandle) -> Result<Vec<String>, String> {
    let base = history_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || read_summaries(&base))
        .await
        .map_err(|e| format!("history list task panicked: {e}"))?
}

/// The largest range [`read_history_audio_range`] returns: the cloud's
/// multipart part ceiling (pathorsAI/parley#755). Clients send 32 MiB parts.
pub(crate) const MAX_AUDIO_RANGE_BYTES: u64 = 64 * 1024 * 1024;

/// The size in bytes of entry `id`'s recording, or `None` when it has none.
/// The cloud push picks single PUT or multipart from it without reading the
/// file (pathorsAI/parley#755).
#[tauri::command]
pub fn history_audio_size(app: AppHandle, id: String) -> Result<Option<u64>, String> {
    let audio = history_dir(&app)?.join(safe_id(&id)).join("audio.ogg");
    match std::fs::metadata(&audio) {
        Ok(m) => Ok(Some(m.len())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// `length` bytes of entry `id`'s recording from `offset` (fewer at the end of
/// the file), as raw bytes — an `ArrayBuffer` in the webview. A multipart cloud
/// upload reads each part as it sends it, so a many-hour recording is never
/// held whole in the webview (pathorsAI/parley#755). Only an entry's own
/// `audio.ogg` is reachable, and a range is capped at
/// [`MAX_AUDIO_RANGE_BYTES`].
#[tauri::command]
pub async fn read_history_audio_range(
    app: AppHandle,
    id: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    let audio = history_dir(&app)?.join(safe_id(&id)).join("audio.ogg");
    let bytes = tauri::async_runtime::spawn_blocking(move || read_range(&audio, offset, length))
        .await
        .map_err(|e| format!("audio range task panicked: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// The file side of [`read_history_audio_range`].
fn read_range(path: &Path, offset: u64, length: u64) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    if length > MAX_AUDIO_RANGE_BYTES {
        return Err(format!(
            "audio range too large: {length} bytes (max {MAX_AUDIO_RANGE_BYTES})"
        ));
    }
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(length as usize);
    file.take(length)
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// The file-side of [`list_history`]. Synchronous; runs on a blocking worker.
fn read_summaries(base: &Path) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(base) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        if let Ok(s) = std::fs::read_to_string(entry.path().join("summary.json")) {
            out.push(s);
        }
    }
    Ok(out)
}

/// Read one full entry (`meta.json` + resolved audio path) for loading into replay.
///
/// `async` + `spawn_blocking` for the same reason as [`list_history`]: a long
/// meeting's `meta.json` (every segment, the analysis) is megabytes to read and
/// parse, and on the main thread every window waits for it.
#[tauri::command]
pub async fn read_history_entry(app: AppHandle, id: String) -> Result<HistoryRead, String> {
    let dir = history_dir(&app)?.join(safe_id(&id));
    tauri::async_runtime::spawn_blocking(move || read_entry(&dir))
        .await
        .map_err(|e| format!("history read task panicked: {e}"))?
}

/// The file-side of [`read_history_entry`]. Synchronous; runs on a blocking worker.
fn read_entry(dir: &Path) -> Result<HistoryRead, String> {
    let raw = std::fs::read_to_string(dir.join("meta.json")).map_err(|e| e.to_string())?;
    let meta: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let audio = dir.join("audio.ogg");
    let audio_bytes = std::fs::metadata(&audio)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len());
    let audio_path = audio.exists().then(|| audio.to_string_lossy().into_owned());
    Ok(HistoryRead {
        meta,
        audio_path,
        audio_bytes,
    })
}

/// Rename an entry: patch `title` in both `meta.json` and `summary.json` (leaving
/// the recording + analysis untouched), and retire the pending filing
/// suggestion's title in the same write (see [`apply_rename`]).
#[tauri::command]
pub fn rename_history_entry(app: AppHandle, id: String, title: String) -> Result<(), String> {
    let dir = history_dir(&app)?.join(safe_id(&id));
    for file in ["meta.json", "summary.json"] {
        let path = dir.join(file);
        let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let mut value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        apply_rename(&mut value, &title);
        let out = serde_json::to_string(&value).map_err(|e| e.to_string())?;
        std::fs::write(&path, out).map_err(|e| e.to_string())?;
    }
    log::info!("history: renamed entry {id}");
    Ok(())
}

/// The JSON side of a rename. Sets `title` and, when the entry carries a pending
/// `filingSuggestion`, clears that suggestion's title: whatever the user (or an
/// MCP client) just named the recording answers the title half of the
/// suggestion, and leaving the old proposal in place is how one recording came
/// to show two titles — its name, and a stale "suggested title" beside it on
/// every device the meta syncs to. The folder half is still unanswered, so it
/// stays; with no folders left there is nothing pending and the suggestion
/// becomes null. `filingSuggested` is untouched, so the pass never re-runs.
///
/// Done here rather than by the caller so the title and the cleared suggestion
/// land in ONE write — and one cloud push — instead of two racing ones.
fn apply_rename(value: &mut serde_json::Value, title: &str) {
    let Some(obj) = value.as_object_mut() else {
        return;
    };
    obj.insert("title".into(), serde_json::Value::String(title.to_owned()));
    let Some(suggestion) = obj.get_mut("filingSuggestion") else {
        return;
    };
    let Some(pending) = suggestion.as_object_mut() else {
        return; // null (already answered) or junk — nothing pending to retire
    };
    let has_folders = pending
        .get("folders")
        .and_then(|f| f.as_array())
        .is_some_and(|f| !f.is_empty());
    if has_folders {
        pending.insert("title".into(), serde_json::Value::String(String::new()));
    } else {
        *suggestion = serde_json::Value::Null;
    }
}

/// Delete an entry's folder and everything in it.
#[tauri::command]
pub fn delete_history_entry(app: AppHandle, id: String) -> Result<(), String> {
    let dir = history_dir(&app)?.join(safe_id(&id));
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// A plain-text transcript read for import (issue #130's text-ingest path).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFile {
    pub text: String,
    /// File mtime as epoch ms — the entry's default `createdAt` when the file
    /// name carries no date. None when the filesystem can't say.
    pub modified_ms: Option<f64>,
}

/// Read a `.txt` transcript for the import dialog. Guarded to the one extension
/// the picker offers and a generous size cap, since the path arrives from the
/// webview.
#[tauri::command]
pub fn read_transcript_file(path: String) -> Result<TranscriptFile, String> {
    const MAX_BYTES: u64 = 20 * 1024 * 1024;
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext != "txt" {
        return Err("only .txt transcripts can be imported".into());
    }
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    if meta.len() > MAX_BYTES {
        return Err("transcript file is too large (max 20 MB)".into());
    }
    let text = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64);
    Ok(TranscriptFile { text, modified_ms })
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_range_read_returns_exactly_the_bytes_asked_for() {
        let dir = std::env::temp_dir().join(format!("parley-range-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("audio.ogg");
        let data: Vec<u8> = (0..=255u8).cycle().take(10_000).collect();
        std::fs::write(&path, &data).unwrap();
        assert_eq!(read_range(&path, 0, 4).unwrap(), data[..4]);
        assert_eq!(read_range(&path, 9_000, 500).unwrap(), data[9_000..9_500]);
        // The last part is shorter; past the end is empty, not an error.
        assert_eq!(read_range(&path, 9_900, 500).unwrap(), data[9_900..]);
        assert!(read_range(&path, 20_000, 10).unwrap().is_empty());
        assert!(read_range(&path, 0, MAX_AUDIO_RANGE_BYTES + 1).is_err());
        assert!(read_range(&dir.join("missing.ogg"), 0, 1).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::{apply_rename, looks_like_audio, read_range, MAX_AUDIO_RANGE_BYTES};

    #[tokio::test]
    async fn the_cloud_audio_download_is_signed_only_with_a_key() {
        use crate::app_signature::{test_override, test_signer, Signer};
        use crate::test_http::serve;
        // The mock answers as JSON, so the download itself is refused after
        // the fact; only the requests it sent matter here.
        let server = serve(vec![("GET /recordings/r1/audio", vec![(200, "OggS")])]).await;
        let url = format!("{}/recordings/r1/audio", server.base);

        let guard = test_override(test_signer(&server.base));
        let _ = super::fetch_cloud_audio(&url, "tok").await;
        drop(guard);
        let _none = test_override(Signer::new(None, &server.base));
        let _ = super::fetch_cloud_audio(&url, "tok").await;

        let requests = server.requests();
        let client = crate::transcription::parley::client_id();
        assert!(requests[0]
            .header("x-parley-signature")
            .is_some_and(|h| h.starts_with("v1;k=desktop-test;t=")));
        assert_eq!(requests[1].header("x-parley-signature"), None);
        for r in &requests {
            assert_eq!(r.header("authorization"), Some("Bearer tok"));
            assert_eq!(r.header("x-parley-client"), Some(client.as_str()));
        }
    }
    use serde_json::json;

    #[test]
    fn only_audio_bodies_are_kept_as_recordings() {
        let audio: &[&[u8]] = &[
            b"OggS\0\x02rest-of-page",
            b"RIFF\x24\0\0\0WAVEfmt ",
            b"\0\0\0\x20ftypM4A ",
            b"ID3\x04\0",
            // WMA (ASF header GUID) — an allowed upload kept as a raw copy.
            &[0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9],
            b"FORM\0\0\x10\0AIFFCOMM", // AIFF
            b"caff\0\x01\0\0desc",     // Core Audio Format
        ];
        for body in audio {
            assert!(looks_like_audio(body, None), "{body:?}");
            assert!(
                looks_like_audio(body, Some("application/octet-stream")),
                "{body:?}"
            );
            assert!(looks_like_audio(body, Some("audio/ogg")), "{body:?}");
        }
        // What a misrouted or failing download actually returns.
        assert!(!looks_like_audio(b"<!DOCTYPE html><html>", None));
        assert!(!looks_like_audio(b"{\"error\":\"not found\"}", None));
        assert!(!looks_like_audio(b"[{\"error\":1}]", None));
        assert!(!looks_like_audio(b"\xEF\xBB\xBF\r\n  <html>", None));
        assert!(!looks_like_audio(b"\n\t{\"message\":\"denied\"}", None));
        assert!(!looks_like_audio(b"", None));
        // Said outright by the server, whatever the body starts with.
        assert!(!looks_like_audio(
            b"Not Found",
            Some("text/plain; charset=utf-8")
        ));
        assert!(!looks_like_audio(b"OggS", Some("text/html")));
        assert!(!looks_like_audio(b"OggS", Some("Application/JSON")));
        assert!(!looks_like_audio(b"OggS", Some("application/problem+json")));
    }

    #[test]
    fn rename_sets_title() {
        let mut v = json!({ "title": "old", "id": "a" });
        apply_rename(&mut v, "new");
        assert_eq!(v, json!({ "title": "new", "id": "a" }));
    }

    #[test]
    fn rename_clears_pending_title_but_keeps_folders() {
        let folders = json!([{ "folderId": null, "name": "Acme", "reason": "customer" }]);
        let mut v = json!({
            "title": "會議 10/6",
            "filingSuggested": true,
            "filingSuggestion": { "title": "Acme 需求訪談", "folders": folders.clone() },
        });
        apply_rename(&mut v, "Acme kickoff");
        assert_eq!(v["title"], "Acme kickoff");
        assert_eq!(v["filingSuggestion"], json!({ "title": "", "folders": folders }));
        assert_eq!(v["filingSuggested"], true);
    }

    #[test]
    fn rename_drops_a_suggestion_left_with_nothing() {
        let mut v = json!({ "title": "x", "filingSuggestion": { "title": "y", "folders": [] } });
        apply_rename(&mut v, "z");
        assert_eq!(v["filingSuggestion"], serde_json::Value::Null);

        let mut v = json!({ "title": "x", "filingSuggestion": { "title": "y" } });
        apply_rename(&mut v, "z");
        assert_eq!(v["filingSuggestion"], serde_json::Value::Null);
    }

    #[test]
    fn rename_leaves_an_answered_or_absent_suggestion_alone() {
        let mut v = json!({ "title": "x", "filingSuggestion": null });
        apply_rename(&mut v, "z");
        assert_eq!(v, json!({ "title": "z", "filingSuggestion": null }));

        let mut v = json!({ "title": "x" });
        apply_rename(&mut v, "z");
        assert_eq!(v, json!({ "title": "z" }));
    }
}
