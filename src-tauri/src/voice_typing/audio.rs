//! Every dictation's audio, kept on disk while it is spoken.
//!
//! A dictation streams to the recognizer as it is spoken, and that stream is
//! the only thing that ever heard it: when the connection dropped four minutes
//! into a six-minute dictation, the last two minutes were gone, and the user's
//! only way back was to say it all again. So the audio is also written here —
//! Opus in Ogg, through the same crash-safe journal a meeting records into
//! (`recording_journal`) — from the press to the cut, whatever happens to the
//! stream (`capture::meter_chunks` keeps recording after the stream dies). The
//! host transcribes the file instead when the stream failed, and a dictation
//! that could not be transcribed at all stays in the history with its audio,
//! to be retried later.
//!
//! Files live under `<app_data_dir>/voice-typing-audio/<audio id>.ogg`, named
//! by an id the host picks per dictation (a UUID, validated like a meeting
//! id). The host owns retention (see `src/lib/voiceTyping/audioStore.ts`):
//! this module only creates, lists, repairs and deletes.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager};

use crate::capture::{RecorderBuf, Recording};
use crate::recording_journal::{self, JournalMeta, RecordingJournal};

/// The directory's name under the app data dir.
const DIR_NAME: &str = "voice-typing-audio";

/// Emitted once a recorded dictation's file is complete, right before its
/// `stt://closed`: `{ session, audioId, path, durationMs }`.
pub const AUDIO_EVENT: &str = "voicetyping://audio";

fn dir_in(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(DIR_NAME)
}

fn dir(app: &AppHandle) -> Option<PathBuf> {
    match app.path().app_data_dir() {
        Ok(d) => Some(dir_in(&d)),
        Err(e) => {
            log::warn!("voice-typing audio: no app data dir: {e}");
            None
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Open the recording for dictation `audio_id`. `None` (logged) when it
/// cannot be: the dictation still runs, only without its safety copy.
pub(super) fn start(app: &AppHandle, audio_id: &str) -> Option<RecorderBuf> {
    if !recording_journal::valid_meeting_id(audio_id) {
        log::warn!("voice-typing audio: invalid audio id; not recording");
        return None;
    }
    let dir = dir(app)?;
    let meta = JournalMeta {
        meeting_id: audio_id.to_string(),
        started_at_ms: now_ms(),
    };
    match RecordingJournal::start(&dir, &meta) {
        // The journal is the recording: the RAM copy `Recording` also keeps is
        // only counted (for the duration), and goes with the session.
        Ok(journal) => Some(Arc::new(Mutex::new(Some(Recording::new(Some(journal)))))),
        Err(e) => {
            log::warn!("voice-typing audio: could not start recording: {e}");
            None
        }
    }
}

/// The recording session ended: close its file (every queued chunk encoded
/// and synced) and tell the host where it is. Called by the session task
/// before `stt://closed`, so a delivery waiting for the close finds the file
/// complete.
pub(crate) async fn finish(app: &AppHandle, session: Option<u64>, recorder: RecorderBuf) {
    let Some(Recording { pcm, journal }) = recorder.lock().unwrap().take() else {
        return;
    };
    let duration_ms = pcm.len() as u64 * 1000 / crate::audio::TARGET_SAMPLE_RATE as u64;
    drop(pcm);
    let Some(journal) = journal else {
        return;
    };
    let id = journal.id().to_string();
    // Joins the writer thread: blocking, so off the async workers.
    let _ = tauri::async_runtime::spawn_blocking(move || journal.close()).await;
    let Some(dir) = dir(app) else {
        return;
    };
    let path = recording_journal::audio_path(&dir, &id);
    log::info!("voice-typing audio: saved {duration_ms} ms");
    let _ = app.emit(
        AUDIO_EVENT,
        serde_json::json!({
            "session": session,
            "audioId": id,
            "path": path.to_string_lossy(),
            "durationMs": duration_ms,
        }),
    );
}

/// One kept dictation recording.
#[derive(serde::Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAudio {
    pub id: String,
    pub path: String,
    /// When the dictation started (epoch ms): its sidecar, else the file's
    /// modification time.
    pub started_at_ms: u64,
    pub bytes: u64,
}

fn sidecar(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.json"))
}

fn list_in(dir: &Path) -> Vec<VoiceAudio> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<VoiceAudio> = read
        .filter_map(|e| {
            let e = e.ok()?;
            let name = e.file_name();
            let id = name.to_str()?.strip_suffix(".ogg")?;
            if !recording_journal::valid_meeting_id(id) {
                return None;
            }
            let meta = e.metadata().ok()?;
            let started_at_ms = std::fs::read(sidecar(dir, id))
                .ok()
                .and_then(|b| serde_json::from_slice::<JournalMeta>(&b).ok())
                .map(|m| m.started_at_ms)
                .or_else(|| {
                    let t = meta.modified().ok()?;
                    Some(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
                })
                .unwrap_or(0);
            Some(VoiceAudio {
                id: id.to_string(),
                path: e.path().to_string_lossy().into_owned(),
                started_at_ms,
                bytes: meta.len(),
            })
        })
        .collect();
    out.sort_by_key(|a| a.started_at_ms);
    out
}

/// Every kept dictation recording, oldest first.
#[tauri::command]
pub fn voice_audio_list(app: AppHandle) -> Vec<VoiceAudio> {
    dir(&app).map(|d| list_in(&d)).unwrap_or_default()
}

/// Delete these recordings (and their sidecars). Unknown ids are fine.
#[tauri::command]
pub fn voice_audio_delete(app: AppHandle, ids: Vec<String>) {
    let Some(dir) = dir(&app) else {
        return;
    };
    for id in ids {
        recording_journal::remove(&dir, &id);
    }
}

/// Make a recording a crash cut off mid-page a complete file again, in place.
/// Returns its duration in ms; `0` when no audio survived (the files are then
/// deleted). A recording that is already complete comes back unchanged in
/// content.
fn repair_in(dir: &Path, id: &str) -> Result<u64, String> {
    if !recording_journal::valid_meeting_id(id) {
        return Err("invalid audio id".into());
    }
    let path = recording_journal::audio_path(dir, id);
    let tmp = dir.join(format!("{id}.repair"));
    let ms = recording_journal::repair(&path, &tmp).map_err(|e| e.to_string())?;
    if ms == 0 {
        let _ = std::fs::remove_file(&tmp);
        recording_journal::remove(dir, id);
        return Ok(0);
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(ms)
}

/// [`repair_in`] for the app's own directory: the launch-time recovery of a
/// dictation the app never finished (a crash or quit mid-dictation).
#[tauri::command]
pub async fn voice_audio_repair(app: AppHandle, id: String) -> Result<u64, String> {
    let dir = dir(&app).ok_or("no app data dir")?;
    tauri::async_runtime::spawn_blocking(move || repair_in(&dir, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("parley-vt-audio-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn record(dir: &Path, id: &str, started_at_ms: u64, samples: usize) {
        let meta = JournalMeta {
            meeting_id: id.into(),
            started_at_ms,
        };
        let j = RecordingJournal::start(dir, &meta).unwrap();
        j.push(&vec![1000i16; samples]);
        j.close();
    }

    #[test]
    fn lists_recordings_oldest_first_with_their_start_time() {
        let dir = tmp_dir("list");
        record(&dir, "bbb", 2_000, 16_000);
        record(&dir, "aaa", 1_000, 16_000);
        std::fs::write(dir.join("not-audio.txt"), b"x").unwrap();
        let list = list_in(&dir);
        let ids: Vec<_> = list.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["aaa", "bbb"]);
        assert_eq!(list[0].started_at_ms, 1_000);
        assert!(list[0].bytes > 0);
    }

    #[test]
    fn repair_keeps_a_complete_recording_and_reports_its_length() {
        let dir = tmp_dir("repair");
        record(&dir, "one", 1, 16_000 * 2);
        let ms = repair_in(&dir, "one").unwrap();
        // Two seconds of audio, give or take the zero-padded last frame.
        assert!((1_980..=2_040).contains(&ms), "{ms}");
        assert!(recording_journal::audio_path(&dir, "one").exists());
    }

    #[test]
    fn repair_recovers_a_recording_cut_off_mid_page() {
        let dir = tmp_dir("torn");
        record(&dir, "torn", 1, 16_000 * 3);
        let path = recording_journal::audio_path(&dir, "torn");
        let bytes = std::fs::read(&path).unwrap();
        std::fs::write(&path, &bytes[..bytes.len() - 40]).unwrap();
        let ms = repair_in(&dir, "torn").unwrap();
        assert!(ms >= 1_000, "{ms}");
    }

    #[test]
    fn repair_refuses_a_path_like_id() {
        let dir = tmp_dir("bad");
        assert!(repair_in(&dir, "../x").is_err());
    }
}
