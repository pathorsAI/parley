//! The live meeting: starting its captures and transcription sessions,
//! pausing it, and stopping (recording kept) or cancelling (discarded) it.

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};

use tokio::sync::mpsc::UnboundedReceiver;

use crate::audio::microphone::Microphone;
use crate::capture::{
    run_metered_session, spawn_capture, Begin, MeteredSession, MicCoordinator, MicTap, MicUser,
    RecorderBuf, Recording,
};
use crate::recording_journal::{self, JournalMeta, RecordingJournal};
use crate::transcription::{Entry, SessionRequest, SttProvider, TranscribeConfig};

/// Meeting-specific state held in Tauri's managed state. Who owns the mic (and
/// the capture threads/gate of the live session) lives in [`MicCoordinator`];
/// only what a meeting needs beyond its capture stays here.
#[derive(Default)]
pub struct MeetingState {
    /// Live transcription session tasks (the per-source provider WebSocket
    /// loops). Held so `stop_meeting` can `abort()` them — a direct cancel that
    /// closes the socket even if the capture→channel-close cascade stalls, instead
    /// of letting the session linger and keep emitting transcript after stop.
    tasks: Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
    /// This meeting's `meeting://error` mute (fresh per start, set on stop).
    /// Session tasks outlive `stop_meeting` by the flush/abort grace; a failure
    /// in that window must not tear down whatever meeting runs NEXT — see
    /// `run_metered_session`.
    error_mute: Mutex<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>>,
    /// The in-progress live meeting's recording buffer (see RecorderBuf). A new
    /// buffer per meeting, swapped in by `arm_meeting`: a session of an earlier
    /// meeting that outlives its stop holds that meeting's (already taken)
    /// buffer, so it can never write into this one. A shared buffer let every
    /// leaked capture append another copy of the room to the next meeting's
    /// recording (pathorsAI/parley#660).
    recorder: Mutex<RecorderBuf>,
    /// Meeting pause (the titlebar ⏸): while true, captured PCM is dropped
    /// before the STT upload, the recording tee and the usage counter — nothing
    /// is transcribed, recorded or billed, but the capture + sockets stay open
    /// so resume is instant. Reset on every start.
    meeting_paused: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Microphone mute (the titlebar mic button): while true, every mic chunk
    /// is zero-filled at the head of the mic chain (see [`silence_if_muted`]),
    /// so the user's own voice is neither recorded, transcribed nor scored,
    /// while the system audio carries on and the timeline stays aligned.
    /// Reset on every start.
    meeting_mic_muted: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// The meeting being recorded: the id the frontend gave it (also the
    /// history entry's id and the journal's file name) and when it started.
    /// Every `meeting://recording-*` event carries them, so the frontend saves
    /// THAT meeting's snapshot even when another one has started meanwhile.
    current: Mutex<Option<JournalMeta>>,
    /// Meetings stopped but not yet handed to the frontend (encoding). Their
    /// journals must not be recovered as crashed meanwhile.
    stopping: Mutex<Vec<String>>,
    /// How the recording meeting's sessions are set up, kept so an
    /// extension's audio stream can join it as one more session (see
    /// [`attach_extension_audio`]). Set by a start, cleared by the teardown.
    live_template: Mutex<Option<LiveTemplate>>,
}

/// What an extra session of the recording meeting needs: its provider and
/// config, its wiring, and the capture gate its threads follow.
struct LiveTemplate {
    provider: SttProvider,
    diarization: bool,
    config: TranscribeConfig,
    wiring: MeetingWiring,
    gate: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

/// The meeting that is recording right now, if any (id and start time).
pub fn recording_meeting(app: &AppHandle) -> Option<JournalMeta> {
    let coord = app.state::<MicCoordinator>();
    if coord.owner() != Some(MicUser::Meeting) {
        return None;
    }
    app.state::<MeetingState>().current.lock().unwrap().clone()
}

/// Join an extension's audio stream to the recording meeting as one more
/// transcription session, with the user's own provider, labelled `label`
/// (`ext:<id>`). Returns the inlet the stream's socket feeds.
///
/// The session is like the meeting's own: it redials dropped connections,
/// honours pause, and ends with the meeting (its capture thread follows the
/// meeting's gate; the teardown aborts its task after the flush grace). Two
/// differences: its audio is not recorded (the meeting's recording is this
/// computer's mic and system audio; a bot's copy of the call would double
/// it), and a failure no redial can fix raises [`crate::extensions::LIVE_ERROR_EVENT`]
/// instead of `meeting://error`, so a bad extension stream never ends the
/// meeting. `leg` numbers this stream's attaches so their segment ids stay
/// distinct; `offset_ms` puts its timestamps on the meeting's clock.
pub fn attach_extension_audio(
    app: &AppHandle,
    label: &'static str,
    leg: u32,
    offset_ms: u64,
) -> Result<std::sync::mpsc::Sender<Vec<i16>>, String> {
    let state = app.state::<MeetingState>();
    let coord = app.state::<MicCoordinator>();
    if coord.owner() != Some(MicUser::Meeting) {
        return Err("no meeting is recording".into());
    }
    let template = state.live_template.lock().unwrap();
    let t = template.as_ref().ok_or("no meeting is recording")?;
    let (inlet, source) = crate::audio::external::ExternalAudio::channel();
    let rx = spawn_capture(&coord, MicUser::Meeting, source, t.gate.clone(), label)?;
    let session = MeteredSession {
        provider: t.provider,
        config: TranscribeConfig {
            diarization: t.diarization,
            leg,
            time_offset_ms: offset_ms,
            level_events: false,
            ..t.config.clone()
        },
        label,
        recorder: None,
        error_event: crate::extensions::LIVE_ERROR_EVENT,
        error_mute: Some(t.wiring.error_mute.clone()),
        cutoff: None,
        paused: Some(t.wiring.paused.clone()),
        session: None,
        reconnect: true,
    };
    drop(template);
    let task = run_metered_session(app, rx, session);
    state.tasks.lock().unwrap().push(task);
    log::info!("meeting: extension audio session {label} joined (leg {leg}, +{offset_ms} ms)");
    Ok(inlet)
}

/// Whether a live meeting is currently recording. The Settings UI uses this to
/// disable the mic test + device picker while recording (switching the input
/// mid-meeting can disrupt the meeting's capture).
#[tauri::command]
pub fn meeting_active(coord: State<MicCoordinator>) -> bool {
    coord.owner() == Some(MicUser::Meeting)
}

/// The meeting the backend is recording, if any: its id and start time. The
/// frontend asks before a start, so a recording this window lost track of is
/// stopped and saved first instead of silently absorbing the next meeting.
#[tauri::command]
pub fn active_meeting(
    state: State<MeetingState>,
    coord: State<MicCoordinator>,
) -> Option<JournalMeta> {
    if coord.owner() != Some(MicUser::Meeting) {
        return None;
    }
    state.current.lock().unwrap().clone()
}

/// The meeting's history entry is written (or it was deliberately not kept):
/// its crash journal has done its job.
#[tauri::command]
pub fn finish_meeting_journal(app: AppHandle, meeting_id: String) {
    if let Some(dir) = journal_dir(&app) {
        recording_journal::remove(&dir, &meeting_id);
    }
}

/// Journals of meetings that never reached history — the app crashed, was
/// quit or force-quit mid-meeting — repaired into recordings for the frontend
/// to save. The meeting still recording and any being stopped are skipped.
///
/// `async` so the repair (decoding every journal) runs on a blocking worker
/// instead of the main thread, like `save_history_entry`. Which journals to
/// repair is still decided ON the main thread: `start_meeting` and
/// `stop_meeting` run there too, and between creating a journal and setting
/// `current` (start), or releasing the mic and listing the meeting as
/// `stopping` (stop), the live meeting is in neither place — read from another
/// thread, its journal could be mistaken for a crashed one and repaired, or
/// deleted as too short, while it is still being written.
#[tauri::command]
pub async fn recover_meeting_journals(app: AppHandle) -> Vec<recording_journal::Recovered> {
    let Some(dir) = journal_dir(&app) else {
        return Vec::new();
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    let listed_dir = dir.clone();
    let scheduled = app.run_on_main_thread(move || {
        let _ = tx.send(recoverable_journals(&handle, &listed_dir));
    });
    if let Err(e) = scheduled {
        log::warn!("recording journal: recovery not scheduled: {e}");
        return Vec::new();
    }
    let Ok(ids) = rx.await else {
        return Vec::new();
    };
    if ids.is_empty() {
        return Vec::new();
    }
    tauri::async_runtime::spawn_blocking(move || {
        recording_journal::recover_journals(&dir, ids, crate::replay_audio::unique_recording_path)
    })
    .await
    .unwrap_or_else(|e| {
        log::error!("recording journal: recovery task panicked: {e}");
        Vec::new()
    })
}

/// The journals in `dir` that belong to no live meeting: neither the one
/// recording nor one being stopped. Main thread only (see
/// [`recover_meeting_journals`]).
fn recoverable_journals(app: &AppHandle, dir: &std::path::Path) -> Vec<String> {
    let state = app.state::<MeetingState>();
    let coord = app.state::<MicCoordinator>();
    let mut skip = state.stopping.lock().unwrap().clone();
    if coord.owner() == Some(MicUser::Meeting) {
        if let Some(m) = state.current.lock().unwrap().as_ref() {
            skip.push(m.meeting_id.clone());
        }
    }
    recording_journal::pending_journals(dir, &skip)
}

fn journal_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    match app.path().app_data_dir() {
        Ok(d) => Some(recording_journal::journal_dir(&d)),
        Err(e) => {
            log::warn!("recording journal: no app data dir: {e}");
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

/// Pause / resume the live meeting (the titlebar ⏸/▶). While paused every
/// captured chunk is dropped before the recorder tee, the STT upload and the
/// usage counter (see `run_metered_session`), so nothing is transcribed,
/// recorded or billed — but the mic/system capture and the provider sockets
/// stay open (the adapters' keepalives carry them), making resume seamless:
/// same session, same speaker diarization, continuous timeline. Deliberately
/// does NOT emit `meeting://status` — the capture is still live, so surfaces
/// keyed on that event (the Settings mic lock) must keep treating the meeting
/// as active.
#[tauri::command]
pub fn set_meeting_paused(state: State<MeetingState>, paused: bool) {
    state
        .meeting_paused
        .store(paused, std::sync::atomic::Ordering::SeqCst);
    log::info!("meeting: paused={paused}");
}

/// Mute / unmute this computer's microphone in the live meeting. Unlike a
/// pause, only the mic side goes quiet: its chunks are replaced by silence of
/// the same length before anything downstream sees them (prosody coaching,
/// the mixer, the recording, the mic's STT session), so whispered asides never
/// reach the recording or the transcript, while the system audio keeps being
/// recorded and transcribed on the same timeline.
#[tauri::command]
pub fn set_meeting_mic_muted(state: State<MeetingState>, muted: bool) {
    state
        .meeting_mic_muted
        .store(muted, std::sync::atomic::Ordering::SeqCst);
    log::info!("meeting: mic_muted={muted}");
}

/// Refuses a meeting start that cannot work, before `start_meeting` claims
/// the mic.
fn check_meeting_start(
    app: &AppHandle,
    provider: SttProvider,
    api_key: &str,
    relay_endpoint: Option<&str>,
    model: Option<&str>,
) -> Result<(), String> {
    SessionRequest::new(Some(provider), api_key, relay_endpoint, model)
        .validate(Entry::Live, |model| {
            crate::local_stt::ensure_installed(app, model)
        })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn start_meeting(
    app: AppHandle,
    state: State<MeetingState>,
    coord: State<MicCoordinator>,
    provider: String,
    api_key: String,
    model: Option<String>,
    language_hints: Option<Vec<String>>,
    diarization: Option<bool>,
    input_device: Option<String>,
    // Hosted "parley" mode: the cloud STT relay's `wss://` URL. When set,
    // `api_key` is the cloud Bearer token (not a vendor key) and the adapter
    // relays through this URL. Absent for BYOK providers.
    relay_url: Option<String>,
    // The phrase dictionary's phrases, biased into recognition by whichever
    // provider is selected (see `TranscribeConfig::vocabulary`). Optional so a
    // caller that predates the dictionary still works — absent = no biasing.
    vocabulary: Option<Vec<String>>,
    // The frontend's id for this meeting (its history entry's id). Echoed on
    // the recording events so the save can never pick up another meeting's
    // state; one is made up for a caller that sends none.
    meeting_id: Option<String>,
    // Transcribe the mic and the system audio as two sessions (each diarized
    // when the provider can) instead of one mixed session. On by default:
    // it is the only way the transcript knows which words came from this
    // computer's microphone, which the 評分 report needs to score the user
    // alone. Costs a second STT session. `false` restores the 1x mixed mode.
    separate_tracks: Option<bool>,
    // The app the meeting runs in, when the frontend knows it (a detected
    // call). Only passed on to extensions in `meeting.started`.
    meeting_app: Option<String>,
) -> Result<(), String> {
    let provider = SttProvider::from_id(&provider).map_err(|e| e.to_string())?;
    let relay_endpoint = relay_url.filter(|u| !u.trim().is_empty());
    check_meeting_start(
        &app,
        provider,
        &api_key,
        relay_endpoint.as_deref(),
        model.as_deref(),
    )?;
    // Claim the mic. A meeting outranks the Settings mic test and voice typing,
    // so the coordinator stops either one first (device released before our
    // capture opens); a second start while a meeting runs is an idempotent no-op.
    // The gate is per-session: stop_meeting clears exactly this session's
    // threads, and a detached/wedged thread from a prior session (holding its
    // own dead gate) can never be revived by a later start.
    let gate = match coord.begin(MicUser::Meeting) {
        Begin::Started(gate) => gate,
        Begin::AlreadyActive => {
            // The frontend thought nothing was recording. Worth a line: this
            // is the trace a lost meeting leaves (the window reloaded under a
            // running capture), and the recording it started keeps growing.
            log::warn!("meeting: start ignored, a meeting is already recording");
            return Ok(());
        }
        // Unreachable today (Meeting outranks everything), kept for safety.
        Begin::Busy(owner) => return Err(format!("microphone is in use by {owner:?}")),
    };
    let model = model
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| provider.default_model().to_string());
    let wiring = arm_meeting(&app, &state, meeting_id);
    // The id the recording is saved under (the frontend's, or the one made up
    // for a caller that sent none): the hosted relay ties its sessions to it.
    let recording_id = state
        .current
        .lock()
        .unwrap()
        .as_ref()
        .map(|m| m.meeting_id.clone());
    let sessions = MeetingSessions {
        provider,
        // Honor the request only if the provider can actually diarize.
        diarization: diarization.unwrap_or(true) && provider.supports_diarization(),
        separate_tracks: separate_tracks.unwrap_or(true),
        config: TranscribeConfig {
            api_key,
            model,
            language_hints: language_hints.unwrap_or_default(),
            diarization: false,
            relay_endpoint,
            vocabulary: vocabulary.unwrap_or_default(),
            // The first leg; run_metered_session numbers and offsets the redials.
            leg: 0,
            time_offset_ms: 0,
            level_events: true,
            recording_id,
        },
        wiring,
    };
    let tasks = start_meeting_captures(&app, &coord, &gate, input_device, &sessions);
    *state.live_template.lock().unwrap() = Some(LiveTemplate {
        provider: sessions.provider,
        diarization: sessions.diarization,
        config: sessions.config.clone(),
        wiring: sessions.wiring.clone(),
        gate: gate.clone(),
    });
    if finish_meeting_start(&app, &state, &coord, tasks) {
        if let Some(meta) = state.current.lock().unwrap().clone() {
            crate::extensions::meeting_started(
                &app,
                &meta.meeting_id,
                meta.started_at_ms,
                meeting_app.filter(|a| !a.trim().is_empty()),
            );
        }
    } else {
        *state.live_template.lock().unwrap() = None;
    }
    Ok(())
}

/// What every session of one meeting shares: the provider, its config, and
/// the meeting's recording buffer, error mute and pause switch.
struct MeetingSessions {
    provider: SttProvider,
    /// Whether the provider labels speakers within a session. Each session
    /// gets it, so in separate-tracks mode both the mic side and the system
    /// side are diarized on their own.
    diarization: bool,
    /// Two sessions ("me" = mic, "them" = system audio) instead of one mixed
    /// session. Forced for providers without diarization, which have no
    /// other way to tell "me" from "them". With it off, a diarizing provider
    /// gets mic + system mixed into ONE session (1x cost) and the transcript
    /// no longer says which speaker was on the mic.
    separate_tracks: bool,
    /// The first leg's config; `diarization` is filled in per session.
    config: TranscribeConfig,
    wiring: MeetingWiring,
}

/// The per-meeting state a session is wired to (see [`arm_meeting`]).
#[derive(Clone)]
struct MeetingWiring {
    recorder: RecorderBuf,
    error_mute: std::sync::Arc<std::sync::atomic::AtomicBool>,
    paused: std::sync::Arc<std::sync::atomic::AtomicBool>,
    mic_muted: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl MeetingSessions {
    /// The session for capture `label`; `record` = it tees into the meeting's
    /// recording (only one session per meeting does).
    fn session(&self, label: &'static str, record: bool) -> MeteredSession {
        self.session_with(label, record, self.diarization)
    }

    /// [`Self::session`] with the speaker labelling decided by the caller,
    /// for a side that must never be split into several speakers.
    fn session_with(&self, label: &'static str, record: bool, diarization: bool) -> MeteredSession {
        MeteredSession {
            provider: self.provider,
            config: TranscribeConfig {
                diarization,
                ..self.config.clone()
            },
            label,
            recorder: record.then(|| self.wiring.recorder.clone()),
            error_event: "meeting://error",
            error_mute: Some(self.wiring.error_mute.clone()),
            cutoff: None,
            paused: Some(self.wiring.paused.clone()),
            session: None,
            // Redial a dropped connection; the recording never stops for it.
            reconnect: true,
        }
    }
}

/// Reset the meeting state for a new meeting: arm a fresh recording buffer
/// (the designated session tees its PCM into it; stop_meeting saves + clears
/// it), unpause, drop the (finished) session handles of a prior meeting, and
/// arm THIS meeting's error mute (unset). The previous meeting's sessions hold
/// the previous mute — already set by its stop.
fn arm_meeting(app: &AppHandle, state: &MeetingState, meeting_id: Option<String>) -> MeetingWiring {
    let meta = JournalMeta {
        meeting_id: meeting_id
            .filter(|id| recording_journal::valid_meeting_id(id))
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        started_at_ms: now_ms(),
    };
    // The recording's home on disk. Failing to open it costs only the crash
    // safety: the meeting then records into RAM (see `Recording`).
    let journal = journal_dir(app).and_then(|dir| match RecordingJournal::start(&dir, &meta) {
        Ok(j) => Some(j),
        Err(e) => {
            log::error!("recording journal: not started, this meeting is RAM-only: {e}");
            None
        }
    });
    let recorder: RecorderBuf = std::sync::Arc::new(Mutex::new(Some(Recording::new(journal))));
    *state.recorder.lock().unwrap() = recorder.clone();
    *state.current.lock().unwrap() = Some(meta);
    // A new meeting always starts unpaused and unmuted.
    state
        .meeting_paused
        .store(false, std::sync::atomic::Ordering::SeqCst);
    state
        .meeting_mic_muted
        .store(false, std::sync::atomic::Ordering::SeqCst);
    state.tasks.lock().unwrap().clear();
    let error_mute = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    *state.error_mute.lock().unwrap() = Some(error_mute.clone());
    MeetingWiring {
        recorder,
        error_mute,
        paused: state.meeting_paused.clone(),
        mic_muted: state.meeting_mic_muted.clone(),
    }
}

/// Start the meeting's captures and one transcription session per capture
/// that came up. Same shape on both desktop platforms; only the system-audio
/// source differs (macOS Core Audio process tap, Windows WASAPI loopback).
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn start_meeting_captures(
    app: &AppHandle,
    coord: &MicCoordinator,
    gate: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    input_device: Option<String>,
    sessions: &MeetingSessions,
) -> Vec<tauri::async_runtime::JoinHandle<()>> {
    let mic = Microphone {
        device_name: input_device,
        app: Some(app.clone()),
    };
    #[cfg(target_os = "macos")]
    let sys = crate::audio::system_macos::SystemAudio { app: app.clone() };
    #[cfg(target_os = "windows")]
    let sys = crate::audio::system_windows::SystemAudio { app: app.clone() };
    // Shared far-end state: the system-audio tap feeds it, the mic prosody
    // tap reads it to reject the counterpart's voice bleeding through the
    // speakers into the mic (pace/intonation must score "me" only).
    let far = std::sync::Arc::new(crate::audio::prosody::FarEndState::new());
    // The same system audio is also the echo canceller's reference: what the
    // speakers play, to subtract from the mic. Only separate tracks enable it.
    let echo = std::sync::Arc::new(crate::audio::aec::EchoReference::new());
    let captures = MeetingCaptures {
        app,
        coord,
        gate,
        far,
        echo,
    };
    if sessions.diarization && !sessions.separate_tracks {
        captures.start_mixed(mic, sys, sessions)
    } else {
        captures.start_separate(mic, sys, sessions)
    }
}

/// Any other target has no system-audio source: mic only.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn start_meeting_captures(
    app: &AppHandle,
    coord: &MicCoordinator,
    gate: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    input_device: Option<String>,
    sessions: &MeetingSessions,
) -> Vec<tauri::async_runtime::JoinHandle<()>> {
    let mic = Microphone {
        device_name: input_device,
        app: Some(app.clone()),
    };
    // The mic is the only source here, so a failure to open it is a failure
    // to record — no second stream can carry the meeting. The shared
    // no-capture tail (`finish_meeting_start`) releases the claim and raises
    // the error; `spawn_capture` has already logged the device's own reason.
    let Ok(rx) = spawn_capture(coord, MicUser::Meeting, mic, gate.clone(), "me") else {
        return Vec::new();
    };
    // No system capture on this platform → no far-end reference to gate on.
    // Nor anything to cancel an echo of.
    let rx = spawn_mic_prosody_tap(app, rx, None, None, sessions.wiring.mic_muted.clone());
    vec![run_metered_session(app, rx, sessions.session("me", true))]
}

/// The two desktop captures of one meeting.
#[cfg(any(target_os = "macos", target_os = "windows"))]
struct MeetingCaptures<'a> {
    app: &'a AppHandle,
    coord: &'a MicCoordinator,
    gate: &'a std::sync::Arc<std::sync::atomic::AtomicBool>,
    far: std::sync::Arc<crate::audio::prosody::FarEndState>,
    /// The echo canceller's far-end reference, fed by the system-audio tap.
    /// Disabled (the mic passes through untouched) unless
    /// [`start_separate`](Self::start_separate) got both captures up.
    echo: std::sync::Arc<crate::audio::aec::EchoReference>,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl MeetingCaptures<'_> {
    /// The mic capture behind its echo canceller and prosody tap (which also
    /// applies the mute), or `None` if it failed to start.
    fn mic(
        &self,
        mic: Microphone,
        muted: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Option<UnboundedReceiver<Vec<i16>>> {
        spawn_capture(self.coord, MicUser::Meeting, mic, self.gate.clone(), "me")
            .ok()
            .map(|rx| {
                let aec = crate::audio::aec::EchoCanceller::new(self.echo.clone());
                spawn_mic_prosody_tap(
                    self.app,
                    rx,
                    Some(self.far.clone()),
                    Some(aec),
                    muted.clone(),
                )
            })
    }

    /// The system-audio capture behind its far-end tap, or `None`.
    fn system<S: crate::audio::AudioSource>(&self, sys: S) -> Option<UnboundedReceiver<Vec<i16>>> {
        spawn_capture(self.coord, MicUser::Meeting, sys, self.gate.clone(), "them")
            .ok()
            .map(|rx| spawn_farend_tap(rx, self.far.clone(), self.echo.clone()))
    }

    /// Diarizing provider: mix both sides into one recorded session. The
    /// prosody analyzer taps the PRE-MIX mic for delivery coaching (issue #22):
    /// it must see raw mic, never the mixed/diarized stream. If one capture
    /// failed, transcribe + record whichever started.
    fn start_mixed<S: crate::audio::AudioSource>(
        &self,
        mic: Microphone,
        sys: S,
        sessions: &MeetingSessions,
    ) -> Vec<tauri::async_runtime::JoinHandle<()>> {
        let rx_me = self.mic(mic, &sessions.wiring.mic_muted);
        let rx_them = self.system(sys);
        log::info!(
            "meeting: capture started (mic: {}, system: {})",
            rx_me.is_some(),
            rx_them.is_some()
        );
        let (label, rx) = match (rx_me, rx_them) {
            (Some(a), Some(b)) => {
                let (tx_mix, rx_mix) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
                tauri::async_runtime::spawn(crate::audio::mixer::mix_streams(
                    self.app.clone(),
                    a,
                    b,
                    tx_mix,
                    true,
                ));
                // Record the mixed stream → the saved file holds both sides.
                ("mix", rx_mix)
            }
            (Some(a), None) => ("me", a),
            (None, Some(b)) => ("them", b),
            // No capture at all: handled by the shared no-capture tail
            // (`finish_meeting_start`), the one place that knows what a
            // source-less meeting owes the user.
            (None, None) => return Vec::new(),
        };
        vec![run_metered_session(
            self.app,
            rx,
            sessions.session(label, true),
        )]
    }

    /// Two sessions: the mic is "me", the system audio "them". The transcript
    /// then always knows which words came from this computer's microphone, so
    /// the 評分 report scores the user's own speech even with several people
    /// on the call.
    ///
    /// With both captures running (an online meeting), the mic side is NOT
    /// diarized: it is the one person at this computer. Diarizing it split
    /// that one voice into several speakers — short lines from a single
    /// laptop mic swapped between 我 1 and 我 2 (and, in the mixed mode
    /// before, 說話者 1 / 說話者 2) every utterance, live and again in the
    /// post-save pass. Undiarized, every mic line is speaker 0, so it reads as
    /// 我 and the post-save re-clustering leaves the side alone
    /// (postDiarize.ts only re-clusters a side with a speaker number on it).
    /// The far side keeps diarization: several people on the call are still
    /// told apart. A mic-only meeting (no system audio: people in one room
    /// around this mic) keeps diarization on the mic, see below.
    ///
    /// The recording still holds both sides: each capture is fanned out to its
    /// session and to the mixer, and the mix feeds a record-only sink. If one
    /// capture failed, the other is transcribed and recorded on its own.
    ///
    /// With both captures up, the mic goes through echo cancellation (see
    /// `audio/aec.rs`) with the system audio as its reference: without
    /// headphones the speakers' copy of the other side would otherwise be
    /// transcribed a second time as "me". The canceller sits before the fan
    /// out, so the "me" session and the recording both get the cleaned mic.
    /// A mic-only meeting has no reference and leaves the mic alone.
    fn start_separate<S: crate::audio::AudioSource>(
        &self,
        mic: Microphone,
        sys: S,
        sessions: &MeetingSessions,
    ) -> Vec<tauri::async_runtime::JoinHandle<()>> {
        let rx_me = self.mic(mic, &sessions.wiring.mic_muted);
        let rx_them = self.system(sys);
        log::info!(
            "meeting: capture started, separate tracks (mic: {}, system: {})",
            rx_me.is_some(),
            rx_them.is_some()
        );
        match (rx_me, rx_them) {
            (Some(a), Some(b)) => {
                self.echo.enable();
                log::info!(
                    "meeting: echo cancellation enabled on the mic (system audio as reference)"
                );
                let (a_stt, a_mix) = fan_out(a);
                let (b_stt, b_mix) = fan_out(b);
                let (tx_mix, rx_mix) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
                tauri::async_runtime::spawn(crate::audio::mixer::mix_streams(
                    self.app.clone(),
                    a_mix,
                    b_mix,
                    tx_mix,
                    false,
                ));
                vec![
                    run_metered_session(self.app, a_stt, sessions.session_with("me", false, false)),
                    run_metered_session(self.app, b_stt, sessions.session("them", false)),
                    tauri::async_runtime::spawn(record_only(
                        rx_mix,
                        sessions.wiring.recorder.clone(),
                        sessions.wiring.paused.clone(),
                    )),
                ]
            }
            (Some(a), None) => vec![run_metered_session(
                self.app,
                a,
                sessions.session("me", true),
            )],
            (None, Some(b)) => {
                vec![run_metered_session(
                    self.app,
                    b,
                    sessions.session("them", true),
                )]
            }
            (None, None) => Vec::new(),
        }
    }
}

/// Copy every chunk of `rx` into two receivers: one for a transcription
/// session, one for the recording mixer. Runs until the capture closes; a
/// consumer that went away just stops getting copies, the other keeps going.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn fan_out(
    mut rx: UnboundedReceiver<Vec<i16>>,
) -> (UnboundedReceiver<Vec<i16>>, UnboundedReceiver<Vec<i16>>) {
    let (tx_a, rx_a) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
    let (tx_b, rx_b) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
    tauri::async_runtime::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            let a = tx_a.send(chunk.clone()).is_ok();
            let b = tx_b.send(chunk).is_ok();
            if !a && !b {
                break;
            }
        }
    });
    (rx_a, rx_b)
}

/// The recording side of separate-tracks mode: tee the mixed stream into the
/// meeting's recording, honouring pause exactly like a session's meter does
/// (a paused chunk is neither transcribed nor recorded), so the saved file's
/// timeline matches the two transcripts.
#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn record_only(
    mut rx: UnboundedReceiver<Vec<i16>>,
    recorder: RecorderBuf,
    paused: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    while let Some(chunk) = rx.recv().await {
        if paused.load(std::sync::atomic::Ordering::SeqCst) {
            continue;
        }
        if let Some(recording) = recorder.lock().unwrap().as_mut() {
            recording.push(&chunk);
        }
    }
}

/// Adopt the meeting's session tasks and announce the result. Every capture
/// that came up owns exactly one transcription session task, so no tasks
/// means nothing at all is recording. Announcing "recording" anyway is how a
/// Windows user with the microphone denied got a LIVE badge over a whole
/// silent meeting, and how Settings stayed mic-locked until the frontend
/// happened to react.
fn finish_meeting_start(
    app: &AppHandle,
    state: &MeetingState,
    coord: &MicCoordinator,
    tasks: Vec<tauri::async_runtime::JoinHandle<()>>,
) -> bool {
    let mut adopted = state.tasks.lock().unwrap();
    adopted.extend(tasks);
    if !adopted.is_empty() {
        drop(adopted);
        let _ = app.emit("meeting://status", "recording");
        return true;
    }
    drop(adopted);
    // Release the mic claim too: nothing is capturing, so voice typing /
    // the mic test shouldn't stay locked out until the frontend reacts to
    // the error (its stop_meeting is a no-op by then).
    coord.stop(MicUser::Meeting);
    log::error!("meeting: no audio source could be started");
    let _ = app.emit(
        "meeting://error",
        serde_json::json!({
            "source": "meeting",
            "code": "capture",
            "message": "no audio source could be started",
        }),
    );
    false
}

/// Shared meeting teardown: mute this session's error surface, release the
/// transcription tasks (with the flush/abort grace) and stop the capture.
/// Returns the recording (and which meeting it is) for the caller to either
/// save (stop) or discard (cancel).
fn teardown_meeting(
    app: &AppHandle,
    state: &State<MeetingState>,
    coord: &State<MicCoordinator>,
    cancelled: bool,
) -> Option<(Recording, Option<JournalMeta>)> {
    // Direct-cancel safety net for the transcription sessions. Stopping the
    // capture below starts the graceful capture→channel-close cascade, which
    // closes the socket and emits final usage. The abort is ONLY a backstop for a
    // socket that never closes (a stalled provider/network): wait a generous grace
    // so even a slow finalize completes first — aborting an already-finished task
    // is a no-op, and after stop no new audio flows, so the extra idle wait
    // produces no new transcript. (A short grace would cut a slow finalize and
    // lose the last segment; the usage event survives an abort, see
    // capture.rs `UsageReport`.)
    // From this point the meeting is over: a failure inside the flush/abort
    // grace below belongs to THIS (ended) meeting, and raising meeting://error
    // for it would tear down whatever meeting the user starts next (or toast a
    // spurious failure). Mute FIRST — before anything below can make a session
    // fail — then release the tasks; run_metered_session logs instead.
    if let Some(mute) = state.error_mute.lock().unwrap().as_ref() {
        mute.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    let tasks: Vec<tauri::async_runtime::JoinHandle<()>> =
        state.tasks.lock().unwrap().drain(..).collect();
    if !tasks.is_empty() {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(8000)).await;
            for t in tasks {
                t.abort();
            }
        });
    }

    // NOTE: a stop/cancel while paused leaves `meeting_paused` set on purpose —
    // chunks still draining through the flush grace belong to the paused span
    // and must stay dropped. The next start re-arms the flag.
    // Clear this session's gate and join its capture threads (bounded grace) so
    // each releases its device — dropping its PCM sender, which ends the STT
    // session via channel close. See MicCoordinator for the gate/detach story.
    coord.stop(MicUser::Meeting);
    let _ = app.emit("meeting://status", "stopped");
    let had_template = state.live_template.lock().unwrap().take().is_some();
    let meta = state.current.lock().unwrap().clone();
    if had_template {
        if let Some(m) = &meta {
            crate::extensions::meeting_stopped(app, &m.meeting_id, m.started_at_ms, cancelled);
        }
    }
    let recording = state.recorder.lock().unwrap().lock().unwrap().take()?;
    Some((recording, meta))
}

/// How many of a recording's `samples` (16 kHz mono) a stop keeps: its first
/// `keep_ms`. `None`, or a length past the end, keeps all of it.
fn kept_samples(samples: u64, keep_ms: Option<u64>) -> u64 {
    let rate = crate::audio::TARGET_SAMPLE_RATE as u64;
    match keep_ms {
        Some(ms) if ms * rate / 1000 < samples => {
            log::info!(
                "recording: trimming trailing silence ({} ms → {} ms)",
                samples * 1000 / rate,
                ms
            );
            ms * rate / 1000
        }
        _ => samples,
    }
}

/// End the live meeting and save its recording. `keep_ms` cuts the recording
/// to its first `keep_ms`: the silence guard passes it when a meeting is ended
/// because nobody has spoken for a long time, so the saved file stops shortly
/// after the last words instead of carrying the quiet room that followed.
#[tauri::command]
pub fn stop_meeting(
    app: AppHandle,
    state: State<MeetingState>,
    coord: State<MicCoordinator>,
    keep_ms: Option<u64>,
) -> Result<(), String> {
    let Some((recording, meta)) = teardown_meeting(&app, &state, &coord, false) else {
        // Nothing was recording (a repeated stop). Still release the spinner.
        let _ = app.emit("meeting://recording-discarded", serde_json::json!({}));
        return Ok(());
    };
    let ids = meta
        .as_ref()
        .map(|m| serde_json::json!({ "meetingId": m.meeting_id, "startedAtMs": m.started_at_ms }));
    let stopping_id = meta.as_ref().map(|m| m.meeting_id.clone());
    if let Some(id) = &stopping_id {
        state.stopping.lock().unwrap().push(id.clone());
    }
    let dir = journal_dir(&app);

    // Encode the captured audio off-thread and tell the frontend where it landed
    // (which then writes the history entry). Skip very short / empty recordings —
    // but ALWAYS emit a terminal signal (saved OR discarded), because the frontend
    // holds a "finalizing" spinner from the moment End is pressed and only clears
    // it on one of these events; a silent exit would hang that spinner forever.
    let app = app.clone();
    std::thread::spawn(move || {
        let ids = ids.unwrap_or_else(|| serde_json::json!({}));
        finish_stopped(&app, recording, keep_ms, dir.as_deref(), ids);
        if let Some(id) = &stopping_id {
            app.state::<MeetingState>()
                .stopping
                .lock()
                .unwrap()
                .retain(|s| s != id);
        }
    });
    Ok(())
}

/// The stop's off-thread half: close the journal, build the saved file from
/// it (plus whatever RAM holds that the journal does not), and send the
/// terminal event.
fn finish_stopped(
    app: &AppHandle,
    recording: Recording,
    keep_ms: Option<u64>,
    dir: Option<&std::path::Path>,
    mut payload: serde_json::Value,
) {
    // Everything captured is on disk (or in the RAM tail) before anything
    // else can go wrong.
    let closed = recording.close();
    let journal_id = closed.journal.as_ref().map(|(id, _)| id.clone());
    let journal_at = dir.zip(journal_id.as_deref());
    let outcome = save_stopped(&closed, keep_ms, || {
        journal_at.and_then(|(dir, id)| recover_from_journal(dir, id))
    });
    match outcome {
        Stopped::Saved(out, duration_ms) => {
            payload["path"] = out.to_string_lossy().into();
            payload["durationMs"] = duration_ms.into();
            // The journal stays until the frontend has written the entry
            // (`finish_meeting_journal`): a crash in between recovers it.
            let _ = app.emit("meeting://recording-saved", payload);
        }
        Stopped::TooShort => {
            if let Some((dir, id)) = journal_at {
                recording_journal::remove(dir, id);
            }
            let _ = app.emit("meeting://recording-discarded", payload);
        }
        // Kept on disk: the next launch tries to recover it.
        Stopped::Failed => {
            let _ = app.emit("meeting://recording-discarded", payload);
        }
    }
}

/// Building the file failed: the journal alone may still be saved.
fn recover_from_journal(dir: &std::path::Path, id: &str) -> Option<(std::path::PathBuf, u64)> {
    let out = crate::replay_audio::unique_recording_path();
    match recording_journal::repair(&recording_journal::audio_path(dir, id), &out) {
        Ok(ms) if ms > 0 => {
            log::warn!("recording: saved from the journal alone instead ({ms} ms)");
            Some((out, ms))
        }
        _ => None,
    }
}

/// What became of a stopped meeting's audio.
enum Stopped {
    Saved(std::path::PathBuf, u64),
    TooShort,
    Failed,
}

/// Write a stopped meeting's recording — its first `keep_ms`, if given — to a
/// fresh temp file: the journal's packets as they are, then the RAM tail
/// encoded after them (`recording_journal::assemble`). Nothing the journal
/// holds is encoded a second time. `fallback` is tried when that fails.
///
/// The duration reported is that of the samples kept, exactly as the RAM
/// encode reported it; the file holds them rounded up to a 20 ms frame.
fn save_stopped(
    closed: &crate::capture::ClosedRecording,
    keep_ms: Option<u64>,
    fallback: impl FnOnce() -> Option<(std::path::PathBuf, u64)>,
) -> Stopped {
    let rate = crate::audio::TARGET_SAMPLE_RATE as u64;
    let kept = kept_samples(closed.samples, keep_ms);
    if kept < rate * 2 {
        log::info!("recording: too short to save ({kept} samples)");
        return Stopped::TooShort;
    }
    let duration_ms = kept * 1000 / rate;
    let out = crate::replay_audio::unique_recording_path();
    let journal = closed.journal.as_ref().map(|(_, path)| path.as_path());
    match recording_journal::assemble(journal, closed.journal_frames, &closed.tail, kept, &out) {
        Ok(_) => {
            log::info!(
                "recording: saved {} ({} ms)",
                out.to_string_lossy(),
                duration_ms
            );
            Stopped::Saved(out, duration_ms)
        }
        Err(e) => {
            log::error!("recording: could not build the recording: {e}");
            let _ = std::fs::remove_file(&out);
            match fallback() {
                Some((out, ms)) => Stopped::Saved(out, ms),
                None => Stopped::Failed,
            }
        }
    }
}

/// Cancel the live meeting: identical teardown to [`stop_meeting`], but the
/// captured audio is DISCARDED instead of encoded — no `meeting://recording-saved`
/// follows, so nothing is saved to history and no analysis runs. The frontend
/// resets its own transcript/session state alongside this call.
#[tauri::command]
pub fn cancel_meeting(
    app: AppHandle,
    state: State<MeetingState>,
    coord: State<MicCoordinator>,
) -> Result<(), String> {
    match teardown_meeting(&app, &state, &coord, true) {
        Some((Recording { samples, journal, .. }, _)) => {
            log::info!("meeting: cancelled, discarding {samples} samples");
            if let Some(j) = journal {
                let id = j.id().to_string();
                j.close();
                if let Some(dir) = journal_dir(&app) {
                    recording_journal::remove(&dir, &id);
                }
            }
        }
        None => log::info!("meeting: cancelled (no recording buffered)"),
    }
    Ok(())
}

/// The mic chain's mute, applied to each chunk at the head of the chain (see
/// [`spawn_mic_prosody_tap`]): while `muted` is set the chunk becomes zeros of
/// the SAME length. Chunks are never dropped, so the mic stream stays
/// sample-aligned with the system audio for the mixer, the recording and the
/// per-side transcript timelines.
fn silence_if_muted(chunk: &mut [i16], muted: &std::sync::atomic::AtomicBool) {
    if muted.load(std::sync::atomic::Ordering::SeqCst) {
        chunk.fill(0);
    }
}

/// Tee the mic ("me") PCM through a [`ProsodyAnalyzer`](crate::audio::prosody::ProsodyAnalyzer)
/// for live delivery coaching, forwarding every chunk untouched downstream.
/// Mirrors the sample `counter` in [`run_metered_session`]: one extra `Vec` move
/// per chunk, no measurable STT impact.
///
/// This is the single mic tap point and it sits BEFORE the mixer, so with
/// diarization on we analyze raw mic — never the mixed/diarized stream (the
/// issue #22 hard constraint: delivery is scored on "me" only). `far` is the
/// counterpart's shared acoustic state (from [`spawn_farend_tap`]) used to
/// reject the far voice leaking through the SPEAKERS into the mic — without it,
/// a speakers-only setup scores the other side's pace/intonation as the user's.
///
/// `aec` is the mic's echo canceller (separate-tracks meetings on desktop; a
/// pass-through until its reference is enabled). Order of the chain:
///
/// 1. the voice-typing tee gets the RAW mic — dictation is not part of the
///    meeting and must not depend on its system audio;
/// 2. echo cancellation;
/// 3. the mute (after AEC, so a muted chunk is exact zeros rather than AEC3's
///    comfort noise, while AEC keeps adapting on the real mic meanwhile);
/// 4. prosody, then everything downstream (mixer, recording, STT).
///
/// Prosody reads the cancelled mic on purpose: delivery coaching must score
/// the user only, and the AEC output is the mic with the other side taken
/// out. The pitch-matched bleed rejection stays on as a second line for what
/// residual echo AEC3 leaves (and for the first seconds, before it converges).
fn spawn_mic_prosody_tap(
    app: &AppHandle,
    mut rx: UnboundedReceiver<Vec<i16>>,
    far: Option<std::sync::Arc<crate::audio::prosody::FarEndState>>,
    mut aec: Option<crate::audio::aec::EchoCanceller>,
    muted: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> UnboundedReceiver<Vec<i16>> {
    let (tx, out_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
    let app = app.clone();
    // Also the feed point for the voice-typing mic tee (see MicTap): while a
    // dictation session is subscribed, every raw-mic chunk is cloned to it.
    let tap = app.state::<MicTap>().inner().clone();
    tap.source_started();
    tauri::async_runtime::spawn(async move {
        let mut analyzer = crate::audio::prosody::ProsodyAnalyzer::new(app, "me", far);
        let mut forward = |mut chunk: Vec<i16>| -> bool {
            if chunk.is_empty() {
                return true;
            }
            silence_if_muted(&mut chunk, &muted);
            analyzer.push(&chunk);
            tx.send(chunk).is_ok()
        };
        while let Some(chunk) = rx.recv().await {
            // Dictation gets the raw mic: muting the meeting must not mute a
            // voice-typing session the user starts meanwhile, and the
            // meeting's echo canceller is no business of dictation's.
            // Everything of the meeting's own (coaching, mixer, recording,
            // STT) sits after the canceller and the mute.
            tap.forward(&chunk);
            let chunk = match aec.as_mut() {
                Some(aec) => aec.process(chunk),
                None => chunk,
            };
            if !forward(chunk) {
                break;
            }
        }
        // The capture ended: release the few ms the canceller still holds.
        if let Some(aec) = aec.as_mut() {
            let rest = aec.flush();
            forward(rest);
            let stats = aec.stats();
            if stats.capture_frames > 0 {
                log::info!(
                    "[aec] meeting mic done: {} frames cancelled, {} reference frames",
                    stats.capture_frames,
                    stats.render_frames
                );
            }
        }
        tap.source_ended();
    });
    out_rx
}

/// Tee the system-audio ("them") PCM through a
/// [`FarEndAnalyzer`](crate::audio::prosody::FarEndAnalyzer) that feeds the
/// shared far-end state for speaker-bleed rejection, and the mic echo
/// canceller's reference queue, forwarding every chunk untouched downstream.
/// Counterpart of [`spawn_mic_prosody_tap`].
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn spawn_farend_tap(
    mut rx: UnboundedReceiver<Vec<i16>>,
    far: std::sync::Arc<crate::audio::prosody::FarEndState>,
    echo: std::sync::Arc<crate::audio::aec::EchoReference>,
) -> UnboundedReceiver<Vec<i16>> {
    let (tx, out_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
    tauri::async_runtime::spawn(async move {
        let mut analyzer = crate::audio::prosody::FarEndAnalyzer::new(far);
        while let Some(chunk) = rx.recv().await {
            analyzer.push(&chunk);
            // A no-op unless the meeting enabled echo cancellation.
            echo.push(&chunk);
            if tx.send(chunk).is_err() {
                break;
            }
        }
    });
    out_rx
}

#[cfg(test)]
mod tests {

    use super::{MeetingSessions, MeetingWiring};
    use crate::transcription::{SttProvider, TranscribeConfig};

    fn diarizing_sessions() -> MeetingSessions {
        MeetingSessions {
            provider: SttProvider::from_id("soniox").unwrap(),
            diarization: true,
            separate_tracks: true,
            config: TranscribeConfig {
                api_key: String::new(),
                model: String::new(),
                language_hints: Vec::new(),
                diarization: true,
                vocabulary: Vec::new(),
                relay_endpoint: None,
                leg: 0,
                time_offset_ms: 0,
                level_events: true,
                recording_id: None,
            },
            wiring: MeetingWiring {
                recorder: Default::default(),
                error_mute: Default::default(),
                paused: Default::default(),
                mic_muted: Default::default(),
            },
        }
    }

    #[test]
    fn sessions_follow_the_meeting_diarization_by_default() {
        let sessions = diarizing_sessions();
        assert!(sessions.session("them", false).config.diarization);
        assert!(sessions.session("me", true).config.diarization);
    }

    #[test]
    fn a_side_can_be_kept_to_one_speaker() {
        // The online meeting's mic side: one person, never split.
        let me = diarizing_sessions().session_with("me", false, false);
        assert!(!me.config.diarization);
        assert_eq!(me.label, "me");
        assert!(me.recorder.is_none());
    }
    use super::{kept_samples, save_stopped, silence_if_muted, Stopped};

    #[test]
    fn mute_zero_fills_mic_chunks_without_shortening_them() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let muted = AtomicBool::new(false);

        // Unmuted: untouched.
        let mut chunk = vec![1, -2, 3];
        silence_if_muted(&mut chunk, &muted);
        assert_eq!(chunk, vec![1, -2, 3]);

        // Muted: same length, all silence.
        muted.store(true, Ordering::SeqCst);
        let mut chunk = vec![7, 8, 9, 10];
        silence_if_muted(&mut chunk, &muted);
        assert_eq!(chunk, vec![0, 0, 0, 0]);

        // Unmuted again: passthrough restored.
        muted.store(false, Ordering::SeqCst);
        let mut chunk = vec![5, 6];
        silence_if_muted(&mut chunk, &muted);
        assert_eq!(chunk, vec![5, 6]);
    }

    use crate::capture::{ClosedRecording, Recording};
    use crate::recording_journal::{JournalMeta, RecordingJournal};
    use crate::replay_audio::{decode_to_16k_mono, encode_opus_ogg, FRAME_SAMPLES};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("parley-stop-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn meta(id: &str) -> JournalMeta {
        JournalMeta {
            meeting_id: id.into(),
            started_at_ms: 0,
        }
    }

    /// Speech-band test audio, loud enough that a lost stretch is obvious.
    fn tone(samples: usize) -> Vec<i16> {
        (0..samples)
            .map(|i| {
                let t = i as f32 / 16_000.0;
                ((t * 330.0 * std::f32::consts::TAU).sin() * 6_000.0
                    + (t * 1_210.0 * std::f32::consts::TAU).sin() * 3_000.0) as i16
            })
            .collect()
    }

    /// Feed `pcm` in the uneven chunk sizes capture delivers.
    fn push_all(rec: &mut Recording, pcm: &[i16]) {
        let mut rest = pcm;
        for size in [1_234usize, 160, 3_200, 77, 1_600].iter().cycle() {
            if rest.is_empty() {
                break;
            }
            let take = (*size).min(rest.len());
            rec.push(&rest[..take]);
            rest = &rest[take..];
        }
    }

    fn saved(closed: &ClosedRecording, keep_ms: Option<u64>) -> (PathBuf, u64) {
        match save_stopped(closed, keep_ms, || panic!("the recording should build")) {
            Stopped::Saved(path, ms) => (path, ms),
            Stopped::TooShort => panic!("too short"),
            Stopped::Failed => panic!("failed"),
        }
    }

    /// What encoding `pcm` in one go — the old stop path — decodes to.
    fn reference(pcm: &[i16], dir: &Path) -> Vec<f32> {
        let path = dir.join(format!("ref-{}.ogg", uuid::Uuid::new_v4()));
        encode_opus_ogg(pcm, &path).unwrap();
        decode_to_16k_mono(&path).unwrap()
    }

    /// No 100 ms stretch of the decoded file is silent: nothing was dropped
    /// or zero-filled.
    fn assert_no_hole(decoded: &[f32], upto: usize) {
        for (i, w) in decoded[..upto].chunks(1_600).enumerate() {
            let rms = (w.iter().map(|x| x * x).sum::<f32>() / w.len() as f32).sqrt();
            assert!(rms > 0.05, "window {i} is silent (rms {rms})");
        }
    }

    #[test]
    fn a_stop_too_short_to_keep_is_not_saved() {
        let closed = ClosedRecording {
            journal: None,
            samples: 16_000,
            journal_frames: 0,
            tail: vec![0; 16_000],
        };
        let out = save_stopped(&closed, None, || panic!("no fallback for a blip"));
        assert!(matches!(out, Stopped::TooShort));
        // A trim below the floor is too short as well.
        let closed = ClosedRecording {
            samples: 80_000,
            tail: vec![0; 80_000],
            ..closed
        };
        let out = save_stopped(&closed, Some(1_500), || panic!("no fallback for a blip"));
        assert!(matches!(out, Stopped::TooShort));
    }

    /// The normal stop: the journal is the recording. RAM holds none of it at
    /// the end, and the saved file decodes to exactly what encoding the
    /// captured PCM in one go did (same encoder, same frames, same packets).
    #[test]
    fn a_normal_stop_builds_the_file_from_the_journal() {
        let dir = tmp_dir("journal");
        let journal = RecordingJournal::start(&dir, &meta("m")).unwrap();
        let mut rec = Recording::new(Some(journal));
        // 7.31 s: not a whole number of 20 ms frames.
        let pcm = tone(116_960);
        push_all(&mut rec, &pcm);
        let closed = rec.close();
        assert!(closed.tail.is_empty(), "nothing comes from RAM");
        assert_eq!(closed.samples, 116_960);
        let (path, ms) = saved(&closed, None);
        assert_eq!(ms, 7_310);
        let got = decode_to_16k_mono(&path).unwrap();
        // 365.5 frames → 366 packets, as the one-go encode wrote.
        assert_eq!(got.len(), 366 * FRAME_SAMPLES);
        assert_eq!(got, reference(&pcm, &dir));
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A multiple of the frame size: the journal's own end-of-stream frame
    /// (always one more) is not carried into the saved file.
    #[test]
    fn the_saved_file_has_no_extra_frame_on_a_whole_frame_length() {
        let dir = tmp_dir("whole");
        let journal = RecordingJournal::start(&dir, &meta("m")).unwrap();
        let mut rec = Recording::new(Some(journal));
        let pcm = tone(48_000);
        push_all(&mut rec, &pcm);
        let (path, ms) = saved(&rec.close(), None);
        assert_eq!(ms, 3_000);
        let got = decode_to_16k_mono(&path).unwrap();
        assert_eq!(got.len(), 48_000);
        assert_eq!(got, reference(&pcm, &dir));
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The silence guard's trim: the file stops at the packet the cut falls
    /// in — the same packet count the RAM path wrote for the cut PCM — and
    /// everything before that packet is the same audio.
    #[test]
    fn a_trim_keeps_the_packets_up_to_the_cut() {
        let dir = tmp_dir("trim");
        let journal = RecordingJournal::start(&dir, &meta("m")).unwrap();
        let mut rec = Recording::new(Some(journal));
        let pcm = tone(16_000 * 5);
        push_all(&mut rec, &pcm);
        let closed = rec.close();
        let (path, ms) = saved(&closed, Some(2_510));
        // Reported as before: the samples kept.
        assert_eq!(ms, 2_510);
        let got = decode_to_16k_mono(&path).unwrap();
        // 40 160 samples kept → 125.5 frames → 126 packets.
        let want = reference(&pcm[..40_160], &dir);
        assert_eq!(got.len(), 126 * FRAME_SAMPLES);
        assert_eq!(got.len(), want.len());
        // The last packet holds real audio up to its end where the RAM path
        // zero-padded it; every packet before it is identical.
        assert_eq!(got[..125 * FRAME_SAMPLES], want[..125 * FRAME_SAMPLES]);
        // A trim past the end keeps everything.
        let (all, ms) = saved(&closed, Some(60_000));
        assert_eq!(ms, 5_000);
        assert_eq!(decode_to_16k_mono(&all).unwrap().len(), 80_000);
        for p in [path, all] {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A journal that could not be opened: the meeting is recorded in RAM
    /// and saved from there, exactly as the one-go encode did.
    #[test]
    fn a_meeting_without_a_journal_is_saved_from_ram() {
        let dir = tmp_dir("ram");
        let mut rec = Recording::new(None);
        let pcm = tone(50_000);
        push_all(&mut rec, &pcm);
        assert_eq!(rec.buffered().len(), 50_000);
        let closed = rec.close();
        let (path, ms) = saved(&closed, None);
        assert_eq!(ms, 3_125);
        assert_eq!(decode_to_16k_mono(&path).unwrap(), reference(&pcm, &dir));
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A write fails mid-meeting (a full disk): the journal stops at its last
    /// flushed page, RAM keeps everything from there, and the saved file is
    /// the journal's part followed by RAM's — every sample, no hole.
    #[test]
    fn a_journal_failing_mid_meeting_loses_nothing() {
        let dir = tmp_dir("fail");
        let fail = Arc::new(AtomicBool::new(false));
        let journal = RecordingJournal::start_failing(&dir, &meta("m"), fail.clone()).unwrap();
        let mut rec = Recording::new(Some(journal));
        let pcm = tone(16_000 * 7 + 123);
        // 3 s reach the disk on three full pages...
        push_all(&mut rec, &pcm[..48_000]);
        rec.journal.as_ref().unwrap().wait_durable(150);
        // ...then the disk fills up.
        fail.store(true, Ordering::SeqCst);
        push_all(&mut rec, &pcm[48_000..]);
        let closed = rec.close();
        assert_eq!(closed.journal_frames, 150, "the journal has its 3 s");
        assert_eq!(closed.tail[..], pcm[48_000..], "RAM has the rest");
        let (path, ms) = saved(&closed, None);
        assert_eq!(ms, 7_007);
        let got = decode_to_16k_mono(&path).unwrap();
        assert_eq!(got.len(), pcm.len().div_ceil(FRAME_SAMPLES) * FRAME_SAMPLES);
        let want = reference(&pcm, &dir);
        // The journal's part is the same packets as before.
        assert_eq!(got[..48_000], want[..48_000]);
        assert_no_hole(&got, pcm.len() / 1_600 * 1_600);
        // A trim inside the RAM part cuts the RAM part.
        let (cut, ms) = saved(&closed, Some(5_000));
        assert_eq!(ms, 5_000);
        let cut_pcm = decode_to_16k_mono(&cut).unwrap();
        assert_eq!(cut_pcm.len(), 80_000);
        assert_no_hole(&cut_pcm, 80_000);
        for p in [path, cut] {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The journal fails before its first page is flushed: RAM never let go
    /// of anything, and the whole meeting is saved from it.
    #[test]
    fn a_journal_failing_before_its_first_page_falls_back_to_ram() {
        let dir = tmp_dir("early");
        let fail = Arc::new(AtomicBool::new(false));
        let journal = RecordingJournal::start_failing(&dir, &meta("m"), fail.clone()).unwrap();
        fail.store(true, Ordering::SeqCst);
        let mut rec = Recording::new(Some(journal));
        let pcm = tone(16_000 * 4);
        push_all(&mut rec, &pcm);
        let closed = rec.close();
        assert_eq!(closed.journal_frames, 0);
        assert_eq!(closed.tail, pcm);
        let (path, ms) = saved(&closed, None);
        assert_eq!(ms, 4_000);
        assert_eq!(decode_to_16k_mono(&path).unwrap(), reference(&pcm, &dir));
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only ending the stream fails (every page but the last made it): the
    /// last partial page comes from RAM.
    #[test]
    fn a_journal_failing_to_finish_loses_nothing() {
        let dir = tmp_dir("finish");
        let fail = Arc::new(AtomicBool::new(false));
        let journal = RecordingJournal::start_failing(&dir, &meta("m"), fail.clone()).unwrap();
        let mut rec = Recording::new(Some(journal));
        let pcm = tone(16_000 * 3 + 5_000);
        push_all(&mut rec, &pcm);
        rec.journal.as_ref().unwrap().wait_durable(150);
        fail.store(true, Ordering::SeqCst);
        let closed = rec.close();
        assert_eq!(closed.journal_frames, 150);
        assert_eq!(closed.tail[..], pcm[48_000..]);
        let (path, _) = saved(&closed, None);
        let got = decode_to_16k_mono(&path).unwrap();
        assert_eq!(got.len(), pcm.len().div_ceil(FRAME_SAMPLES) * FRAME_SAMPLES);
        assert_eq!(got[..48_000], reference(&pcm, &dir)[..48_000]);
        assert_no_hole(&got, pcm.len() / 1_600 * 1_600);
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Building the file fails (the journal lost packets it had vouched for):
    /// the fallback runs instead of saving a recording with a hole.
    #[test]
    fn a_journal_missing_promised_packets_is_not_saved_with_a_hole() {
        let dir = tmp_dir("hole");
        let journal = RecordingJournal::start(&dir, &meta("m")).unwrap();
        let path = journal.path().to_path_buf();
        let mut rec = Recording::new(Some(journal));
        push_all(&mut rec, &tone(48_000));
        let closed = rec.close();
        std::fs::write(&path, b"").unwrap();
        let mut fell_back = false;
        let out = save_stopped(&closed, None, || {
            fell_back = true;
            None
        });
        assert!(fell_back);
        assert!(matches!(out, Stopped::Failed));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn kept_samples_cuts_at_the_requested_length_or_keeps_everything() {
        assert_eq!(kept_samples(48_000, Some(1_500)), 24_000);
        assert_eq!(kept_samples(48_000, None), 48_000);
        assert_eq!(kept_samples(16_000, Some(5_000)), 16_000);
    }
}
