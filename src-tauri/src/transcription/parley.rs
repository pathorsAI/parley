//! Hosted "parley" adapter: Parley Cloud's own streaming protocol (v2).
//!
//! The wire contract lives in `docs/design/stt-protocol.md`. In short: a JSON
//! `start` frame, raw PCM as binary frames, `keepalive` / `end` text frames;
//! the server answers `ready`, then `transcript` frames (final tokens appended
//! once, non-final tokens replace the tentative tail), `endpoint` / `finalized`
//! markers, `done`, or an `error` with a stable code. Authentication is the
//! signed-in cloud session as a Bearer token on the upgrade request; a refused
//! upgrade is plain HTTP (401 / 402 / 429), which `connect_with_headers`
//! turns into a structured error (`transcription::error`) so the session's
//! failure classification still sees the status.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Message;

use super::batch::{
    group_runs, last_end, poll_job, read_json, BatchRequest, JobState, PollPolicy, ReplaySegment,
    RunToken, TranscriptionResult,
};
use super::common::urlencode;
use super::common::{
    clean_vocabulary, connect_with_headers, drive_session, note_connected, LevelMeter,
    SegmentBuilder, Timeline, TranscribeConfig, CONNECT_TIMEOUT, LEVEL_EVENT,
};
use super::error::{SttError, SttErrorKind};
use super::ws::{self, Next, OnClose, Pump, WsRead, WsWrite};
use crate::app_signature;
use crate::audio::resample::pcm_to_le_bytes;
use crate::audio::TARGET_SAMPLE_RATE;

/// Log / error prefix for this adapter.
const NAME: &str = "parley";

/// The v1 streaming path, which older frontends may still hand us.
const V1_STREAM_PATH: &str = "/stt/stream";
/// The v2 streaming path this adapter speaks.
const V2_STREAM_PATH: &str = "/stt/v2/stream";

/// How often a keepalive goes out. Sent regardless of audio, so a paused
/// meeting (no audio flowing) never trips the server's idle window.
const KEEPALIVE_EVERY: Duration = Duration::from_secs(2);

/// The header that names the calling build to Parley Cloud, which stores it
/// on the rows a request creates (`stt_session`, batch jobs) so reliability
/// can be split by platform and version. Same contract as the phone apps:
/// `<platform>/<version>`, e.g. `macos/0.34.5`.
const CLIENT_HEADER: &str = "X-Parley-Client";

/// The header that names the recording a request belongs to — the meeting's
/// id on a live relay connect, the history entry's id on a batch upload (the
/// same id: a meeting's entry is saved under its meeting id) — so the cloud
/// can tie its `stt_session` rows and batch jobs to the recording. Optional
/// on the wire: an older server ignores it.
const RECORDING_HEADER: &str = "X-Parley-Recording";

/// The header that carries a batch upload's audio length in whole
/// milliseconds, so the cloud can refuse one over its limit (413
/// `audio_too_long`) before transcribing it. Optional on the wire: sent only
/// when the length is known.
const AUDIO_DURATION_HEADER: &str = "X-Parley-Audio-Duration-Ms";

/// The longest recording one hosted batch upload may be: 2.5 h. Mirrors the
/// server's `MAX_UPLOAD_AUDIO_SECONDS` (and the import wizard's
/// `HOSTED_MAX_UPLOAD_SECONDS` in src/lib/limits.ts); exactly the limit is
/// allowed.
pub(crate) const HOSTED_MAX_UPLOAD_SECONDS: u64 = 9000;

/// Shown when a recording is longer than [`HOSTED_MAX_UPLOAD_SECONDS`], whether
/// this adapter measured it or the cloud answered 413 `audio_too_long`. The
/// frontend recognizes it by its opening words (`uploadFailureKey` in
/// src/lib/replay/ingest.ts) and shows it translated.
pub(crate) const HOSTED_TOO_LONG: &str = "This recording is longer than 2.5 hours and can't be uploaded. Trim it or split it into shorter parts, then try again.";

/// Whether a recording of `duration_ms` is past [`HOSTED_MAX_UPLOAD_SECONDS`].
/// An unknown length is let through: the cloud's 413 then explains it.
fn exceeds_upload_length(duration_ms: Option<u64>) -> bool {
    duration_ms.is_some_and(|ms| ms > HOSTED_MAX_UPLOAD_SECONDS * 1000)
}

/// `id` when it is safe to send as [`RECORDING_HEADER`]: 1–64 ASCII letters,
/// digits or dashes (`^[A-Za-z0-9-]{1,64}$`). Anything else is not sent.
pub(crate) fn recording_header(id: Option<&str>) -> Option<(&'static str, String)> {
    let id = id?;
    let valid = !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    valid.then(|| (RECORDING_HEADER, id.to_string()))
}

/// `url` with `recording=<id>` appended when `id` passes [`recording_header`]
/// — the query twin of the header, as `?client=` is of `X-Parley-Client`,
/// for a handshake whose headers a proxy may drop. Left alone otherwise, or
/// when the URL already names one.
fn with_recording(url: &str, id: Option<&str>) -> String {
    let Some((_, id)) = recording_header(id) else {
        return url.to_string();
    };
    if url.contains("?recording=") || url.contains("&recording=") {
        return url.to_string();
    }
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}recording={id}")
}

/// This build's `X-Parley-Client` value. `std::env::consts::OS` is exactly
/// the contract's platform names (`macos`, `windows`, `linux`), and the crate
/// version is the app version (the release script bumps both together).
pub(crate) fn client_id() -> String {
    format!("{}/{}", std::env::consts::OS, env!("CARGO_PKG_VERSION"))
}

/// `url` with `client=<client>` appended to its query, for a handshake the
/// cloud should attribute even if a proxy drops the header (the cloud reads
/// the header first, then this). Left alone when the URL already names one.
fn with_client(url: &str, client: &str) -> String {
    if url.contains("?client=") || url.contains("&client=") {
        return url.to_string();
    }
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}client={}", urlencode(client))
}

/// The v2 stream URL for the configured cloud endpoint. The frontend already
/// passes the v2 URL; a v1 URL (`…/stt/stream?feature=…`) is rewritten so the
/// query string (billing attribution) survives either way.
pub fn stream_url(endpoint: &str) -> String {
    if endpoint.contains(V2_STREAM_PATH) {
        return endpoint.to_string();
    }
    match endpoint.find(V1_STREAM_PATH) {
        Some(at) => {
            let rest = &endpoint[at + V1_STREAM_PATH.len()..];
            // Only a whole path segment: `/stt/streams` is not the v1 path.
            if rest.is_empty() || rest.starts_with('?') || rest.starts_with('/') {
                format!("{}{V2_STREAM_PATH}{rest}", &endpoint[..at])
            } else {
                endpoint.to_string()
            }
        }
        None => endpoint.to_string(),
    }
}

// --- Client → server -----------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
struct AudioFormat {
    encoding: &'static str,
    sample_rate: u32,
    channels: u32,
}

#[derive(Serialize, Debug, PartialEq)]
struct Hints {
    terms: Vec<String>,
}

/// The opening `start` frame.
#[derive(Serialize, Debug, PartialEq)]
struct StartFrame {
    #[serde(rename = "type")]
    kind: &'static str,
    audio: AudioFormat,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    languages: Vec<String>,
    diarization: bool,
    endpointing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    hints: Option<Hints>,
}

fn start_frame(config: &TranscribeConfig) -> StartFrame {
    let terms = clean_vocabulary(&config.vocabulary);
    StartFrame {
        kind: "start",
        audio: AudioFormat {
            encoding: "pcm_s16le",
            sample_rate: TARGET_SAMPLE_RATE,
            channels: 1,
        },
        languages: config.language_hints.clone(),
        diarization: config.diarization,
        // Off for a dictation (see `wants_endpointing`).
        endpointing: crate::transcription::common::wants_endpointing(),
        hints: if terms.is_empty() {
            None
        } else {
            Some(Hints { terms })
        },
    }
}

const KEEPALIVE_FRAME: &str = "{\"type\":\"keepalive\"}";
const FINALIZE_FRAME: &str = "{\"type\":\"finalize\"}";

// --- Dictation liveness ----------------------------------------------------------
//
// A dictation streams without endpointing (`common::wants_endpointing`), so
// nothing asks the recognizer to settle until the release. A 111 s dictation
// stalled at about the 70 s mark: no new tokens, no `error`, no close, and the
// socket kept accepting audio. The client could not tell a silent speaker from
// a stream that had stopped answering. So a dictation sends `finalize` itself
// at a natural pause (and at the latest every MAX_UNFINALIZED), which the
// protocol answers with `finalized`. That keeps the un-finalized audio bounded,
// and the answer is a heartbeat: one that does not come within
// FINALIZE_ACK_TIMEOUT fails the stream. The dictation then carries on as a
// recording, and is transcribed from the file on release (voice_typing::audio).

/// A peak below this (about -35 dBFS) counts as a pause, not speech.
const PAUSE_PEAK: i32 = 600;
/// How long a pause must last before a finalize goes out at it.
const PAUSE_FOR: Duration = Duration::from_millis(600);
/// No finalize sooner than this after the last one: a pause every couple of
/// seconds must not turn into a finalize every couple of seconds.
const MIN_UNFINALIZED: Duration = Duration::from_secs(4);
/// The longest audio runs without a finalize, pause or not.
const MAX_UNFINALIZED: Duration = Duration::from_secs(20);
/// A finalize the server has not answered by then means the stream is dead.
pub(crate) const FINALIZE_ACK_TIMEOUT: Duration = Duration::from_secs(8);

/// When a paced finalize went out that the server has not answered yet.
#[derive(Default)]
pub(crate) struct Liveness {
    pending_since: std::sync::Mutex<Option<std::time::Instant>>,
}

impl Liveness {
    fn sent(&self, at: std::time::Instant) {
        self.pending_since.lock().unwrap().get_or_insert(at);
    }
    fn answered(&self) {
        *self.pending_since.lock().unwrap() = None;
    }
    fn pending(&self) -> bool {
        self.pending_since.lock().unwrap().is_some()
    }
    /// A finalize has gone unanswered for longer than `limit`.
    fn overdue(&self, now: std::time::Instant, limit: Duration) -> bool {
        self.pending_since
            .lock()
            .unwrap()
            .is_some_and(|at| now.duration_since(at) > limit)
    }
}

/// Decides, chunk by chunk, when a dictation sends `finalize` (see above).
/// Timed by the audio itself (samples), so a burst of buffered opening audio
/// is paced as the speech it is, not as the instant it was sent in.
pub(crate) struct FinalizePacer {
    since_finalize: Duration,
    pause: Duration,
    liveness: Arc<Liveness>,
}

impl FinalizePacer {
    pub(crate) fn new(liveness: Arc<Liveness>) -> Self {
        Self {
            since_finalize: Duration::ZERO,
            pause: Duration::ZERO,
            liveness,
        }
    }

    /// Whether to send `finalize` after `chunk`, sent at `now`.
    pub(crate) fn on_chunk(&mut self, chunk: &[i16], now: std::time::Instant) -> bool {
        let dur = Duration::from_micros(chunk.len() as u64 * 1_000_000 / TARGET_SAMPLE_RATE as u64);
        self.since_finalize += dur;
        let peak = chunk.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0);
        if peak < PAUSE_PEAK {
            self.pause += dur;
        } else {
            self.pause = Duration::ZERO;
        }
        // One at a time: the answer to the last is what proves the stream lives.
        if self.liveness.pending() {
            return false;
        }
        let at_pause = self.pause >= PAUSE_FOR && self.since_finalize >= MIN_UNFINALIZED;
        if !(at_pause || self.since_finalize >= MAX_UNFINALIZED) {
            return false;
        }
        self.since_finalize = Duration::ZERO;
        self.liveness.sent(now);
        true
    }
}

/// Resolves once a paced finalize has gone unanswered for
/// FINALIZE_ACK_TIMEOUT while the dictation is still streaming. Never resolves
/// after `end` went out: the closing flush has its own bound
/// (`common::drive_session`).
async fn stalled(liveness: Arc<Liveness>, ended: Arc<AtomicBool>) -> anyhow::Error {
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if ended.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        if liveness.overdue(std::time::Instant::now(), FINALIZE_ACK_TIMEOUT) {
            return anyhow!(
                "hosted stream stopped answering: finalize unacknowledged for {}s",
                FINALIZE_ACK_TIMEOUT.as_secs()
            );
        }
    }
}
const END_FRAME: &str = "{\"type\":\"end\"}";

// --- Server → client -----------------------------------------------------------

/// One recognized token. `speaker` is present only with diarization.
#[derive(Deserialize, Debug, Default, Clone, PartialEq)]
pub struct Token {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub start_ms: u64,
    #[serde(default)]
    pub end_ms: u64,
    #[serde(default, rename = "final")]
    pub is_final: bool,
    #[serde(default)]
    pub speaker: Option<i64>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
}

/// Every frame the server sends. Unknown types are tolerated (forward
/// compatibility), as are unknown fields.
#[derive(Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerFrame {
    Ready {
        #[serde(default)]
        session_id: Option<String>,
    },
    Transcript {
        #[serde(default)]
        tokens: Vec<Token>,
    },
    Endpoint,
    Finalized,
    Done,
    Error {
        #[serde(default)]
        code: String,
        #[serde(default)]
        message: String,
    },
    #[serde(other)]
    Unknown,
}

fn parse_frame(payload: &str) -> Result<ServerFrame> {
    serde_json::from_str(payload).map_err(|e| anyhow!("unparseable frame: {e}"))
}

/// Turn an `error` frame into the session error. Quota is structured (the
/// quota UX); everything else is classified by its text (see
/// `transcription::error::session_error_code`), where nothing here carries
/// 401/402, so it is a connection failure a meeting redials through.
fn error_for(code: &str, message: &str) -> anyhow::Error {
    let detail = if message.is_empty() { code } else { message };
    match code {
        "quota_exceeded" => SttError::new(
            SttErrorKind::QuotaExceeded,
            format!("hosted transcription quota exceeded (402): {detail}"),
        )
        .into(),
        "bad_request" => anyhow!("hosted transcription rejected the session (400): {detail}"),
        "idle_timeout" => anyhow!("hosted transcription idle timeout (408): {detail}"),
        "upstream_unavailable" => {
            anyhow!("hosted transcription service unavailable: {detail}")
        }
        "internal" => anyhow!("hosted transcription server error: {detail}"),
        other => anyhow!("hosted transcription error {other}: {detail}"),
    }
}

/// Map a server close that arrived without an `error` frame onto the same
/// errors (the close code mirrors the error code, see the protocol's table).
fn error_for_close(code: u16, reason: &str) -> anyhow::Error {
    match code {
        4402 => error_for("quota_exceeded", reason),
        4400 => error_for("bad_request", reason),
        4408 => error_for("idle_timeout", reason),
        1011 => error_for("upstream_unavailable", reason),
        other => anyhow!("hosted transcription closed by server ({other}): {reason}"),
    }
}

/// A settled token as the segment builder takes it.
#[derive(Debug, PartialEq)]
struct FinalToken<'a> {
    text: &'a str,
    speaker: i64,
    start_ms: u64,
    end_ms: u64,
}

/// The tentative tail of one `transcript` frame. `speaker`/`start_ms` are
/// `None` when the frame carried no non-final token (the caller then labels
/// the empty tail from its open run).
#[derive(Debug, Default, PartialEq)]
struct Tail {
    text: String,
    speaker: Option<i64>,
    start_ms: Option<u64>,
}

/// Split one frame's tokens into the final ones (in order) and the tentative
/// tail. Pure, so the mapping is testable without an `AppHandle`.
fn split_tokens(tokens: &[Token]) -> (Vec<FinalToken<'_>>, Tail) {
    let mut finals = Vec::new();
    let mut tail = Tail::default();
    for tok in tokens {
        let speaker = tok.speaker.unwrap_or(0);
        if tok.is_final {
            finals.push(FinalToken {
                text: &tok.text,
                speaker,
                start_ms: tok.start_ms,
                end_ms: tok.end_ms,
            });
        } else {
            if tail.start_ms.is_none() {
                tail.speaker = Some(speaker);
                tail.start_ms = Some(tok.start_ms);
            }
            tail.text.push_str(&tok.text);
        }
    }
    (finals, tail)
}

/// Fold one `transcript` frame into the builder and emit the result.
fn apply_tokens(builder: &mut SegmentBuilder, tokens: &[Token]) {
    let (finals, tail) = split_tokens(tokens);
    for tok in finals {
        builder.push_final(tok.text, tok.speaker, tok.start_ms, tok.end_ms);
    }
    builder.emit_committed();
    builder.emit_tail(
        &tail.text,
        tail.speaker.unwrap_or_else(|| builder.current_speaker()),
        tail.start_ms.unwrap_or_else(|| builder.current_end()),
    );
}

/// What the read loop does with one parsed frame.
#[derive(Debug, PartialEq)]
enum Step {
    Tokens,
    /// Close the open utterance (an `endpoint`, or `finalized`: every token
    /// so far is final).
    Endpoint,
    /// `done`: close the open utterance and stop reading.
    Done,
    Ignore,
}

///
/// `ended`: whether `end` was already sent. The server answers a recognizer
/// that never finishes after `end` with `upstream_unavailable`; by then every
/// final token has arrived and the user asked to stop, so that ends the
/// session normally (only the tentative tail is lost) instead of surfacing a
/// failure for a stop that already happened.
fn step_for(frame: &ServerFrame, ended: bool) -> Result<Step> {
    Ok(match frame {
        ServerFrame::Transcript { .. } => Step::Tokens,
        ServerFrame::Endpoint | ServerFrame::Finalized => Step::Endpoint,
        ServerFrame::Done => Step::Done,
        ServerFrame::Error { code, .. } if ended && code == "upstream_unavailable" => Step::Done,
        ServerFrame::Error { code, message } => return Err(error_for(code, message)),
        ServerFrame::Ready { .. } | ServerFrame::Unknown => Step::Ignore,
    })
}

/// Read until the server's `ready`: the session is accepted and the
/// recognizer is open. Bounded by the connect timeout, like the dial itself.
/// An `error` frame or a close before `ready` is the handshake's failure.
async fn await_ready(read: &mut WsRead, source: &'static str) -> Result<()> {
    let wait = async {
        while let Some(msg) = read.next().await {
            let payload = match msg {
                Ok(Message::Text(t)) => t.to_string(),
                Ok(Message::Close(frame)) => {
                    return Err(match frame {
                        Some(f) if f.code != CloseCode::Normal => {
                            error_for_close(u16::from(f.code), &f.reason)
                        }
                        _ => anyhow!("hosted transcription closed before ready"),
                    });
                }
                Ok(_) => continue,
                Err(e) => return Err(anyhow!("connect failed: {e}")),
            };
            match parse_frame(&payload)? {
                ServerFrame::Ready { session_id } => {
                    eprintln!(
                        "[{NAME}:{source}] ready, session={}",
                        session_id.as_deref().unwrap_or("?")
                    );
                    return Ok(());
                }
                ServerFrame::Error { code, message } => return Err(error_for(&code, &message)),
                _ => continue,
            }
        }
        Err(anyhow!("hosted transcription closed before ready"))
    };
    match tokio::time::timeout(CONNECT_TIMEOUT, wait).await {
        Ok(result) => result,
        Err(_elapsed) => Err(anyhow!("connect timed out")),
    }
}

/// Forward captured PCM with keepalives; on a normal stop send `end` and leave
/// the socket open so the flushed tail and `done` still reach the read half.
async fn forward_audio(
    write: WsWrite,
    meter: LevelMeter,
    pcm_rx: UnboundedReceiver<Vec<i16>>,
    source: &'static str,
    ended: Arc<AtomicBool>,
    mut pacer: Option<FinalizePacer>,
) -> bool {
    let pump = Pump {
        keepalive: Some((KEEPALIVE_EVERY, KEEPALIVE_FRAME)),
        finish: Some(END_FRAME),
        close: false,
    };
    let mut total: u64 = 0;
    let mut next_log: u64 = TARGET_SAMPLE_RATE as u64;
    let drained = ws::forward_audio_with_control(
        write,
        meter,
        pcm_rx,
        pump,
        move |chunk| {
            total += chunk.len() as u64;
            if total >= next_log {
                eprintln!(
                    "[{NAME}:{source}] TX {}s audio sent",
                    total / TARGET_SAMPLE_RATE as u64
                );
                next_log += TARGET_SAMPLE_RATE as u64;
            }
            Message::Binary(pcm_to_le_bytes(chunk))
        },
        move |chunk| {
            let pacer = pacer.as_mut()?;
            pacer
                .on_chunk(chunk, std::time::Instant::now())
                .then(|| Message::Text(FINALIZE_FRAME.to_string()))
        },
    )
    .await;
    // A drained pump has sent `end` (a failed one sent nothing more).
    ended.store(drained, Ordering::SeqCst);
    drained
}

/// Read frames into speaker-runs until `done` or the server closes. An `error`
/// frame (or an abnormal close) resolves to Err so the session's error surface
/// fires.
async fn read_transcripts(
    app: AppHandle,
    source: &'static str,
    timeline: Timeline,
    read: WsRead,
    ended: Arc<AtomicBool>,
    liveness: Option<Arc<Liveness>>,
) -> Result<()> {
    let mut builder = SegmentBuilder::to_frontend(app, source, timeline);
    let result = ws::read_frames(NAME, source, read, OnClose::FailIfAbnormal, |payload| {
        let next = on_payload(&mut builder, source, payload, ended.load(Ordering::SeqCst));
        // The heartbeat's answer (see Liveness): the stream is alive.
        if let Some(l) = &liveness {
            if is_finalized(payload) {
                l.answered();
            }
        }
        next
    })
    .await;
    // `read_frames` reports an abnormal close as "closed by server: <code>
    // <reason>"; give it the same wording as the matching error frame.
    result.map_err(|e| {
        let msg = e.to_string();
        match msg.strip_prefix("closed by server: ") {
            Some(rest) => {
                let (code, reason) = rest.split_once(' ').unwrap_or((rest, ""));
                match code.parse::<u16>() {
                    Ok(code) => error_for_close(code, reason),
                    Err(_) => e,
                }
            }
            None => e,
        }
    })
}

/// Fold one server payload into `builder`. `ended`: whether `end` was already
/// sent (see [`step_for`]). An unparseable payload is skipped.
/// Whether `payload` is the server's `finalized` (the answer to `finalize`).
fn is_finalized(payload: &str) -> bool {
    matches!(parse_frame(payload), Ok(ServerFrame::Finalized))
}

fn on_payload(
    builder: &mut SegmentBuilder,
    source: &str,
    payload: &str,
    ended: bool,
) -> Result<Next> {
    let frame = match parse_frame(payload) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("[{NAME}:{source}] RX {e} — payload: {payload}");
            return Ok(Next::Continue);
        }
    };
    match step_for(&frame, ended)? {
        // `tokens: []` is meaningful: the tentative tail is now empty, and
        // folding it emits the empty tail that clears it.
        Step::Tokens => {
            if let ServerFrame::Transcript { tokens } = &frame {
                apply_tokens(builder, tokens);
            }
            Ok(Next::Continue)
        }
        Step::Endpoint => {
            builder.endpoint();
            Ok(Next::Continue)
        }
        Step::Done => {
            builder.endpoint();
            Ok(Next::Stop)
        }
        Step::Ignore => Ok(Next::Continue),
    }
}

// --- Batch (hosted upload) ------------------------------------------------------
// Parley's own batch contract (`docs/design/stt-protocol.md`): neutral option
// names on upload, and `?format=parley` on the transcript route for Parley's
// token shape. Deliberately its own types — nothing here is shared with a BYOK
// vendor's wire format.

/// Job created by the upload route.
#[derive(Deserialize)]
struct CloudJobCreated {
    id: String,
}

/// Job status from the cloud. camelCase on the wire (the cloud is TypeScript);
/// `durationMs` is null until the job completes, `errorMessage` only ever set on
/// the "error" status.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudJobStatus {
    status: String,
    #[serde(default)]
    error_message: Option<String>,
    #[serde(default)]
    duration_ms: Option<u64>,
}

/// One token of a hosted transcript (`?format=parley`): the streaming token
/// shape minus `final`. `speaker` (≥1) is present only with diarization.
#[derive(Deserialize, Default)]
struct CloudToken {
    #[serde(default)]
    text: String,
    #[serde(default)]
    start_ms: u64,
    #[serde(default)]
    end_ms: u64,
    #[serde(default)]
    speaker: Option<i64>,
}

#[derive(Deserialize, Default)]
struct CloudTranscript {
    #[serde(default)]
    tokens: Vec<CloudToken>,
}

/// Parse a `?format=parley` transcript body into segments. Pure, for tests.
fn parse_cloud_transcript(body: &str) -> Result<Vec<ReplaySegment>, String> {
    let transcript: CloudTranscript =
        serde_json::from_str(body).map_err(|e| format!("Unreadable hosted transcript: {e}"))?;
    Ok(group_runs(transcript.tokens.iter().map(|tok| RunToken {
        text: &tok.text,
        speaker: tok.speaker,
        start_ms: tok.start_ms,
        end_ms: tok.end_ms,
    })))
}

/// The upload URL: the options ride as query params under their neutral
/// names (see the protocol doc's batch clarifications) — `languages`
/// comma-separated, one `terms` param per dictionary term, each value
/// percent-encoded and each omitted when empty so the cloud auto-detects /
/// applies no biasing. The server splits `terms` on commas too, so a comma
/// inside a term becomes a space rather than splitting it in two.
fn cloud_upload_url(
    base: &str,
    languages: &[String],
    diarization: bool,
    vocabulary: &[String],
) -> String {
    let mut url = format!("{base}?diarization={}", if diarization { "1" } else { "0" });
    if !languages.is_empty() {
        let languages: Vec<String> = languages.iter().map(|l| urlencode(l)).collect();
        url.push_str(&format!("&languages={}", languages.join(",")));
    }
    for term in clean_vocabulary(vocabulary) {
        url.push_str(&format!("&terms={}", urlencode(&term.replace(',', " "))));
    }
    url
}

/// Hosted batch transcription through Parley Cloud.
///
/// The cloud owns recognition, so uploading the file and creating the job
/// collapse into a single POST, and no model name is ever sent (picking it is
/// the cloud's business, not ours). The credential is the cloud session
/// bearer; the endpoint is `${CLOUD_URL}/stt/batch`.
pub(crate) async fn transcribe_file(req: BatchRequest<'_>) -> Result<TranscriptionResult, String> {
    let base = req
        .endpoint
        .ok_or_else(|| "hosted transcription requires the cloud batch URL".to_string())?;
    if exceeds_upload_length(req.audio_duration_ms) {
        log::warn!(
            "replay: recording over the hosted length limit, not uploading durationMs={:?}",
            req.audio_duration_ms
        );
        return Err(HOSTED_TOO_LONG.to_string());
    }
    let (client, token) = (req.client, req.credential);
    let build = client_id();
    let upload_url = with_recording(
        &with_client(
            &cloud_upload_url(base, req.language_hints, req.diarization, req.vocabulary),
            &build,
        ),
        req.recording_id,
    );

    // 1. Upload the raw (already compressed) bytes; the response is the job id.
    // A voice-typing fallback often runs seconds after a brief Wi-Fi/TCP drop
    // killed the live stream, so retry transient transport errors twice with
    // short backoff before giving up to History. HTTP status responses return
    // immediately so callers and tests see the exact server error.
    log::info!(
        "replay: uploading to parley cloud bytes={} durationMs={:?} diarization={} terms={} recording={}",
        req.audio.len(),
        req.audio_duration_ms,
        req.diarization,
        req.vocabulary.len(),
        req.recording_id.is_some()
    );
    const UPLOAD_BACKOFFS_MS: [u64; 2] = [1500, 3000];
    let mut attempt = 0usize;
    let recording = recording_header(req.recording_id);
    // Built afresh for every attempt, each signed anew by `send_signed`.
    let build_post = || {
        let mut post = client
            .post(&upload_url)
            .bearer_auth(token)
            .header(CLIENT_HEADER, &build);
        if let Some((name, value)) = &recording {
            post = post.header(*name, value);
        }
        if let Some(ms) = req.audio_duration_ms {
            post = post.header(AUDIO_DURATION_HEADER, ms.to_string());
        }
        post.header("Content-Type", "application/octet-stream")
            .body(req.audio.clone())
    };
    let create_resp = loop {
        match app_signature::send_signed("POST", &upload_url, token, &build_post).await {
            Ok(resp) => break resp,
            Err(e) => {
                let Some(&wait_ms) = UPLOAD_BACKOFFS_MS.get(attempt) else {
                    return Err(format!("Upload to Parley Cloud failed: {e}"));
                };
                attempt += 1;
                log::warn!(
                    "replay: parley batch upload transport error, retrying in {}ms (attempt {}): {}",
                    wait_ms,
                    attempt,
                    e
                );
                tokio::time::sleep(Duration::from_millis(wait_ms)).await;
            }
        }
    };
    let status = create_resp.status();
    if !status.is_success() {
        let body = create_resp.text().await.unwrap_or_default();
        log::error!("replay: parley batch create failed status={}", status);
        return Err(parley_batch_error(status, &body));
    }
    let created: CloudJobCreated = read_json(create_resp, "parley batch create").await?;
    let job_id = created.id;
    log::info!("replay: parley cloud job created jobId={}", job_id);

    // 2. Poll until the job settles. Same cadence and cap as the BYOK adapters.
    let audio_duration_ms = poll_cloud_job(client, token, base, &job_id, req.poll).await?;

    // 3. Fetch the tokens in Parley's own shape.
    let transcript_url = format!("{base}/{job_id}/transcript?format=parley");
    let transcript_resp = app_signature::send_signed("GET", &transcript_url, token, || {
        client
            .get(&transcript_url)
            .bearer_auth(token)
            .header(CLIENT_HEADER, &build)
    })
    .await
    .map_err(|e| format!("Fetch transcript failed: {e}"))?;
    let transcript_status = transcript_resp.status();
    let body = transcript_resp
        .text()
        .await
        .map_err(|e| format!("Fetch transcript failed: {e}"))?;
    if !transcript_status.is_success() {
        log::error!(
            "replay: parley batch transcript failed status={}",
            transcript_status
        );
        return Err(parley_batch_error(transcript_status, &body));
    }
    let segments = parse_cloud_transcript(&body)?;

    // 4. Best-effort cleanup so the cloud isn't left holding the audio. Bounded
    // to 1.5 s so a slow DELETE can never stall delivery after the transcript
    // is already in hand.
    let job_url = format!("{base}/{job_id}");
    let _ = tokio::time::timeout(
        Duration::from_millis(1500),
        app_signature::send_signed("DELETE", &job_url, token, || {
            client
                .delete(&job_url)
                .bearer_auth(token)
                .header(CLIENT_HEADER, &build)
        }),
    )
    .await;

    let duration_ms = last_end(&segments).max(audio_duration_ms);
    Ok(TranscriptionResult::fresh(segments, duration_ms))
}

/// Poll a hosted job until it completes (returns its reported duration). The
/// cloud normalizes job states into four, so a status we don't recognize is
/// treated as "still working" rather than a hard failure.
async fn poll_cloud_job(
    client: &reqwest::Client,
    token: &str,
    base: &str,
    job_id: &str,
    policy: PollPolicy,
) -> Result<u64, String> {
    let settled = poll_job(policy, move || async move {
        let job_url = format!("{base}/{job_id}");
        let status_resp = app_signature::send_signed("GET", &job_url, token, || {
            client
                .get(&job_url)
                .bearer_auth(token)
                .header(CLIENT_HEADER, client_id())
        })
        .await
        .map_err(|e| format!("Poll request failed: {e}"))?;
        let job: CloudJobStatus = read_json(status_resp, "parley batch status").await?;
        Ok(match job.status.as_str() {
            "completed" => JobState::Done(job.duration_ms.unwrap_or(0)),
            "error" => {
                let msg = job.error_message.unwrap_or_else(|| "unknown error".into());
                log::error!("replay: parley cloud job error errorMessage={}", msg);
                JobState::Failed(format!("Transcription failed: {msg}"))
            }
            // "queued" | "processing" | anything else → keep polling.
            _ => JobState::Pending,
        })
    })
    .await?;
    match settled {
        Some((duration_ms, polls)) => {
            log::info!(
                "replay: parley cloud job completed durationMs={} polls={}",
                duration_ms,
                polls
            );
            Ok(duration_ms)
        }
        None => {
            log::error!(
                "replay: parley cloud job timed out maxPolls={}",
                policy.max_polls
            );
            Err("Transcription timed out".to_string())
        }
    }
}

/// Turn a failed batch-create response into something the user can act on. These
/// strings land in a toast, so each one names the next step: the status is what
/// distinguishes "your session died" from "you're out of quota" from "this file
/// is simply too big", and those need different actions. Unrecognized statuses
/// keep the cloud's own `{"error": …}` code so a bug report still carries detail.
fn parley_batch_error(status: reqwest::StatusCode, body: &str) -> String {
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default();
    match status.as_u16() {
        401 => "Sign in to Parley Cloud to transcribe recordings.".to_string(),
        402 => {
            "Your monthly hosted transcription quota is used up — upgrade your plan or wait for it to reset."
                .to_string()
        }
        // The cloud caps how many transcriptions one account can have in flight,
        // counting live meetings too — so this usually means "you're recording
        // right now", which is a wait, not a failure.
        429 => {
            "Too many transcriptions running at once — wait for a meeting or an earlier upload to finish, then try again."
                .to_string()
        }
        // Longer than the cloud takes in one upload (the length this adapter
        // could not measure up front) — its own wording, distinct from the
        // byte cap below.
        413 if code == "audio_too_long" => HOSTED_TOO_LONG.to_string(),
        413 => {
            "This recording is too large for hosted transcription — split it into shorter files and upload them separately."
                .to_string()
        }
        502 => {
            "Parley Cloud couldn't reach the transcription service — try again in a few minutes."
                .to_string()
        }
        _ if code.is_empty() => format!("Hosted transcription failed (HTTP {status})"),
        _ => format!("Hosted transcription failed (HTTP {status}): {code}"),
    }
}

/// Run one hosted session: dial the cloud, send `start`, wait for `ready`,
/// then stream PCM from `pcm_rx` and emit `transcript://segment` events tagged
/// with `source`.
pub async fn run_session(
    app: AppHandle,
    config: TranscribeConfig,
    source: &'static str,
    pcm_rx: UnboundedReceiver<Vec<i16>>,
) -> Result<()> {
    let endpoint = config
        .relay_endpoint
        .as_deref()
        .ok_or_else(|| anyhow!("hosted transcription requires the cloud endpoint"))?;
    let connecting = std::time::Instant::now();
    let build = client_id();
    let mut headers = vec![
        ("Authorization", format!("Bearer {}", config.api_key)),
        (CLIENT_HEADER, build.clone()),
    ];
    headers.extend(recording_header(config.recording_id.as_deref()));
    let url = with_recording(
        &with_client(&stream_url(endpoint), &build),
        config.recording_id.as_deref(),
    );
    // Signed per attempt. A refusal for clock skew has already stored the
    // cloud's time (`connect_with_headers`), so one re-signed retry succeeds.
    let url = url.as_str();
    let connect = || {
        let mut signed = headers.clone();
        signed.extend(
            app_signature::sign("GET", url, &config.api_key).map(|s| (app_signature::HEADER, s)),
        );
        async move { connect_with_headers(url, &signed).await }
    };
    let ws = match connect().await {
        Err(e) if e.to_string().contains(app_signature::SKEW_ERROR) => connect().await?,
        other => other?,
    };
    let (mut write, mut read) = ws.split();

    write
        .send(Message::Text(serde_json::to_string(&start_frame(&config))?))
        .await?;
    await_ready(&mut read, source).await?;
    // To parley.log: the connect time (through `ready`) is the other half of a
    // short dictation's wait, and the COUNT of terms sent after cleaning (never
    // the terms themselves) checks a "my name is ignored" report.
    log::info!(
        "[{NAME}:{source}] connected in {}ms, diarization={}, vocabulary={}, leg={}",
        connecting.elapsed().as_millis(),
        config.diarization,
        clean_vocabulary(&config.vocabulary).len(),
        config.leg
    );
    // The closing `end` is answered with `done`, which ends the stream.
    note_connected(&app, source, config.leg, true);

    let meter = LevelMeter::new(app.clone(), source, LEVEL_EVENT).enabled(config.level_events);
    let ended = Arc::new(AtomicBool::new(false));
    // A dictation (no endpointing) paces its own finalizes and fails a stream
    // that stops answering them (see Liveness). A meeting keeps endpointing
    // and its reconnecting legs.
    let liveness = (!crate::transcription::common::wants_endpointing())
        .then(|| Arc::new(Liveness::default()));
    let pacer = liveness.clone().map(FinalizePacer::new);
    let transcripts = read_transcripts(
        app,
        source,
        config.timeline(),
        read,
        ended.clone(),
        liveness.clone(),
    );
    let watch_ended = ended.clone();
    let read_half = async move {
        match liveness {
            Some(l) => tokio::select! {
                r = transcripts => r,
                e = stalled(l, watch_ended) => {
                    log::warn!("[{NAME}:{source}] {e}");
                    Err(e)
                }
            },
            None => transcripts.await,
        }
    };
    drive_session(
        NAME,
        forward_audio(write, meter, pcm_rx, source, ended, pacer),
        read_half,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> TranscribeConfig {
        TranscribeConfig {
            api_key: "token".into(),
            model: String::new(),
            language_hints: vec!["zh".into(), "en".into()],
            diarization: true,
            vocabulary: vec![" Parley ".into(), "".into(), "派斯".into(), "Parley".into()],
            relay_endpoint: Some("wss://api.parley.tw/stt/v2/stream?feature=meeting".into()),
            leg: 0,
            time_offset_ms: 0,
            level_events: true,
            recording_id: None,
        }
    }

    /// 100 ms of audio at `peak`.
    fn chunk(peak: i16) -> Vec<i16> {
        vec![peak; TARGET_SAMPLE_RATE as usize / 10]
    }

    #[test]
    fn the_pacer_finalizes_at_a_pause_after_some_speech() {
        let l = Arc::new(Liveness::default());
        let mut p = FinalizePacer::new(l.clone());
        let now = std::time::Instant::now();
        // 3 s of speech, then a pause: too soon (MIN_UNFINALIZED is 4 s).
        for _ in 0..30 {
            assert!(!p.on_chunk(&chunk(5000), now));
        }
        for _ in 0..7 {
            assert!(!p.on_chunk(&chunk(10), now));
        }
        // More speech, then a 600 ms pause: one finalize.
        for _ in 0..10 {
            assert!(!p.on_chunk(&chunk(5000), now));
        }
        let sent: usize = (0..7).filter(|_| p.on_chunk(&chunk(10), now)).count();
        assert_eq!(sent, 1);
        assert!(l.pending());
    }

    #[test]
    fn the_pacer_finalizes_unbroken_speech_at_the_latest_every_max() {
        let l = Arc::new(Liveness::default());
        let mut p = FinalizePacer::new(l.clone());
        let now = std::time::Instant::now();
        let first = (1..=250).find(|_| p.on_chunk(&chunk(5000), now));
        assert_eq!(first, Some(200), "20 s of 100 ms chunks");
    }

    #[test]
    fn the_pacer_waits_for_the_last_answer_before_the_next_finalize() {
        let l = Arc::new(Liveness::default());
        let mut p = FinalizePacer::new(l.clone());
        let now = std::time::Instant::now();
        assert!((0..200).any(|_| p.on_chunk(&chunk(5000), now)));
        // Unanswered: never a second one, however long it runs.
        assert!(!(0..400).any(|_| p.on_chunk(&chunk(5000), now)));
        l.answered();
        assert!((0..200).any(|_| p.on_chunk(&chunk(5000), now)));
    }

    #[test]
    fn an_unanswered_finalize_becomes_overdue() {
        let l = Liveness::default();
        let t0 = std::time::Instant::now();
        l.sent(t0);
        assert!(!l.overdue(t0 + FINALIZE_ACK_TIMEOUT, FINALIZE_ACK_TIMEOUT));
        assert!(l.overdue(t0 + FINALIZE_ACK_TIMEOUT + Duration::from_millis(1), FINALIZE_ACK_TIMEOUT));
        l.answered();
        assert!(!l.overdue(t0 + Duration::from_secs(60), FINALIZE_ACK_TIMEOUT));
    }

    #[tokio::test]
    async fn a_stream_that_stops_answering_is_reported_stalled() {
        let l = Arc::new(Liveness::default());
        let ended = Arc::new(AtomicBool::new(false));
        l.sent(std::time::Instant::now() - FINALIZE_ACK_TIMEOUT - Duration::from_secs(1));
        let err = tokio::time::timeout(Duration::from_secs(2), stalled(l.clone(), ended.clone()))
            .await
            .expect("overdue finalize should resolve promptly");
        assert!(err.to_string().contains("stopped answering"));
        ended.store(true, Ordering::SeqCst);
        let after_end =
            tokio::time::timeout(Duration::from_millis(650), stalled(l, ended)).await;
        assert!(after_end.is_err(), "no stall is reported once `end` went out");
    }

    #[test]
    fn only_a_well_formed_recording_id_is_sent() {
        assert_eq!(
            recording_header(Some("8d1c0b7e-5a4f-4e2b-9c3d-7f6e5d4c3b2a")),
            Some((
                "X-Parley-Recording",
                "8d1c0b7e-5a4f-4e2b-9c3d-7f6e5d4c3b2a".to_string()
            ))
        );
        assert_eq!(
            recording_header(Some(&"a".repeat(64))).map(|h| h.1.len()),
            Some(64)
        );
        assert_eq!(recording_header(Some(&"a".repeat(65))), None);
        assert_eq!(recording_header(Some("")), None);
        assert_eq!(recording_header(Some("id with space")), None);
        assert_eq!(recording_header(Some("id\r\nX-Evil: 1")), None);
        assert_eq!(recording_header(None), None);
    }

    #[test]
    fn the_recording_id_rides_the_query_too_when_valid() {
        assert_eq!(
            with_recording("wss://c/stt/v2/stream?client=macos%2F1", Some("abc-1")),
            "wss://c/stt/v2/stream?client=macos%2F1&recording=abc-1"
        );
        assert_eq!(
            with_recording("https://c/stt/batch", Some("abc-1")),
            "https://c/stt/batch?recording=abc-1"
        );
        assert_eq!(
            with_recording("https://c/x?recording=z", Some("abc-1")),
            "https://c/x?recording=z"
        );
        assert_eq!(with_recording("https://c/x", Some("a b")), "https://c/x");
        assert_eq!(with_recording("https://c/x", None), "https://c/x");
    }

    #[test]
    fn recognises_finalized_and_nothing_else() {
        assert!(is_finalized(r#"{"type":"finalized"}"#));
        assert!(!is_finalized(r#"{"type":"endpoint"}"#));
        assert!(!is_finalized("not json"));
    }

    #[test]
    fn stream_url_upgrades_a_v1_endpoint_and_keeps_the_query() {
        assert_eq!(
            stream_url("wss://api.parley.tw/stt/stream?feature=meeting"),
            "wss://api.parley.tw/stt/v2/stream?feature=meeting"
        );
        assert_eq!(
            stream_url("wss://api.parley.tw/stt/stream"),
            "wss://api.parley.tw/stt/v2/stream"
        );
        assert_eq!(
            stream_url("wss://api.parley.tw/stt/v2/stream?feature=voice_typing"),
            "wss://api.parley.tw/stt/v2/stream?feature=voice_typing"
        );
        // Not the v1 path segment: left alone.
        assert_eq!(
            stream_url("ws://localhost:8787/stt/streams"),
            "ws://localhost:8787/stt/streams"
        );
    }

    #[test]
    fn the_start_frame_carries_languages_diarization_and_cleaned_terms() {
        let json = serde_json::to_value(start_frame(&config())).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "type": "start",
                "audio": {"encoding": "pcm_s16le", "sample_rate": 16000, "channels": 1},
                "languages": ["zh", "en"],
                "diarization": true,
                "endpointing": true,
                "hints": {"terms": ["Parley", "派斯"]},
            })
        );
    }

    /// A dictation asks for no endpointing: its thinking pauses must not
    /// close utterances (and end them with 。).
    #[tokio::test]
    async fn a_dictation_asks_for_no_endpointing() {
        let json = crate::transcription::common::SESSION
            .scope(Some(7), async { serde_json::to_value(start_frame(&config())).unwrap() })
            .await;
        assert_eq!(json["endpointing"], serde_json::json!(false));
        // A meeting (no session scope) keeps it.
        assert_eq!(
            serde_json::to_value(start_frame(&config())).unwrap()["endpointing"],
            serde_json::json!(true)
        );
    }

    #[test]
    fn the_start_frame_omits_empty_languages_and_hints() {
        let mut c = config();
        c.language_hints.clear();
        c.vocabulary = vec!["  ".into()];
        c.diarization = false;
        let json = serde_json::to_value(start_frame(&c)).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "type": "start",
                "audio": {"encoding": "pcm_s16le", "sample_rate": 16000, "channels": 1},
                "diarization": false,
                "endpointing": true,
            })
        );
    }

    #[test]
    fn parses_every_server_frame() {
        assert_eq!(
            parse_frame(r#"{"type":"ready","session_id":"s1"}"#).unwrap(),
            ServerFrame::Ready {
                session_id: Some("s1".into())
            }
        );
        assert_eq!(
            parse_frame(r#"{"type":"endpoint"}"#).unwrap(),
            ServerFrame::Endpoint
        );
        assert_eq!(
            parse_frame(r#"{"type":"finalized"}"#).unwrap(),
            ServerFrame::Finalized
        );
        assert_eq!(
            parse_frame(r#"{"type":"done"}"#).unwrap(),
            ServerFrame::Done
        );
        assert_eq!(
            parse_frame(r#"{"type":"error","code":"quota_exceeded","message":"cap"}"#).unwrap(),
            ServerFrame::Error {
                code: "quota_exceeded".into(),
                message: "cap".into()
            }
        );
        // Forward compatible: a new frame type, or extra fields, still parse.
        assert_eq!(
            parse_frame(r#"{"type":"something_new","x":1}"#).unwrap(),
            ServerFrame::Unknown
        );
        assert!(parse_frame("not json").is_err());
    }

    #[test]
    fn parses_a_transcript_frame_with_optional_token_fields() {
        let frame = parse_frame(
            r#"{"type":"transcript","final_audio_ms":320,"total_audio_ms":500,"tokens":[
                {"text":"你好","start_ms":0,"end_ms":320,"final":true,"speaker":1,"language":"zh","confidence":0.97},
                {"text":" there","start_ms":330,"end_ms":500,"final":false}
            ]}"#,
        )
        .unwrap();
        let ServerFrame::Transcript { tokens } = frame else {
            panic!("expected a transcript frame");
        };
        assert_eq!(tokens.len(), 2);
        assert_eq!(tokens[0].text, "你好");
        assert!(tokens[0].is_final);
        assert_eq!(tokens[0].speaker, Some(1));
        assert_eq!(tokens[0].language.as_deref(), Some("zh"));
        assert_eq!(tokens[1].speaker, None);
        assert!(!tokens[1].is_final);
    }

    fn tok(text: &str, start: u64, end: u64, fin: bool, speaker: Option<i64>) -> Token {
        Token {
            text: text.into(),
            start_ms: start,
            end_ms: end,
            is_final: fin,
            speaker,
            ..Token::default()
        }
    }

    #[test]
    fn splits_final_tokens_from_the_tentative_tail() {
        let tokens = vec![
            tok("Hello", 0, 300, true, Some(1)),
            tok(" world", 300, 600, true, Some(2)),
            tok(" how", 650, 800, false, Some(2)),
            tok(" are", 800, 900, false, Some(2)),
        ];
        let (finals, tail) = split_tokens(&tokens);
        assert_eq!(
            finals,
            vec![
                FinalToken {
                    text: "Hello",
                    speaker: 1,
                    start_ms: 0,
                    end_ms: 300
                },
                FinalToken {
                    text: " world",
                    speaker: 2,
                    start_ms: 300,
                    end_ms: 600
                },
            ]
        );
        assert_eq!(
            tail,
            Tail {
                text: " how are".into(),
                speaker: Some(2),
                start_ms: Some(650)
            }
        );
    }

    #[test]
    fn tokens_without_a_speaker_are_speaker_zero_and_an_all_final_frame_clears_the_tail() {
        let tokens = vec![tok("hi", 0, 100, true, None)];
        let (finals, tail) = split_tokens(&tokens);
        assert_eq!(finals[0].speaker, 0);
        assert_eq!(tail, Tail::default());
    }

    #[test]
    fn markers_map_to_endpoints_and_done_stops() {
        assert_eq!(
            step_for(&ServerFrame::Endpoint, false).unwrap(),
            Step::Endpoint
        );
        assert_eq!(
            step_for(&ServerFrame::Finalized, false).unwrap(),
            Step::Endpoint
        );
        assert_eq!(step_for(&ServerFrame::Done, false).unwrap(), Step::Done);
        assert_eq!(
            step_for(&ServerFrame::Transcript { tokens: vec![] }, false).unwrap(),
            Step::Tokens
        );
        assert_eq!(
            step_for(&ServerFrame::Ready { session_id: None }, false).unwrap(),
            Step::Ignore
        );
        assert_eq!(
            step_for(&ServerFrame::Unknown, false).unwrap(),
            Step::Ignore
        );
    }

    #[test]
    fn error_codes_map_onto_the_session_error_kinds() {
        // The session's classifier (`transcription::error`) keys unstructured
        // hosted failures on these numbers: "402" is the quota UX; anything
        // without 401/402 is a retryable connection failure.
        let quota = step_for(
            &ServerFrame::Error {
                code: "quota_exceeded".into(),
                message: "Monthly quota used up".into(),
            },
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(quota.contains("402"), "{quota}");
        assert!(quota.contains("Monthly quota used up"));

        for code in [
            "bad_request",
            "idle_timeout",
            "upstream_unavailable",
            "internal",
            "new_code",
        ] {
            let msg = error_for(code, "").to_string();
            assert!(
                !msg.contains("401") && !msg.contains("402"),
                "{code}: {msg}"
            );
            // An empty message still says which code it was.
            assert!(msg.contains(code) || msg.contains("(4"), "{code}: {msg}");
        }
    }

    #[test]
    fn quota_is_a_structured_error() {
        for err in [
            error_for("quota_exceeded", "cap"),
            error_for_close(4402, "cap"),
        ] {
            assert_eq!(
                err.downcast_ref::<SttError>().map(|e| e.kind),
                Some(SttErrorKind::QuotaExceeded)
            );
            assert_eq!(
                crate::transcription::error::session_error_code(&err, true),
                "quota"
            );
        }
    }

    #[test]
    fn a_recognizer_that_never_finishes_after_end_ends_the_session_normally() {
        let late = ServerFrame::Error {
            code: "upstream_unavailable".into(),
            message: "The recognizer did not finish".into(),
        };
        assert_eq!(step_for(&late, true).unwrap(), Step::Done);
        // Mid-session it is a failure (a meeting redials through it).
        assert!(step_for(&late, false).is_err());
        // Other errors stay errors even after `end`.
        let quota = ServerFrame::Error {
            code: "quota_exceeded".into(),
            message: String::new(),
        };
        assert!(step_for(&quota, true).is_err());
    }

    #[test]
    fn an_empty_transcript_frame_clears_the_tail() {
        let frame = parse_frame(r#"{"type":"transcript","tokens":[]}"#).unwrap();
        assert_eq!(step_for(&frame, false).unwrap(), Step::Tokens);
        let ServerFrame::Transcript { tokens } = frame else {
            panic!("expected a transcript frame");
        };
        let (finals, tail) = split_tokens(&tokens);
        assert!(finals.is_empty());
        assert_eq!(tail.text, "");
    }

    #[test]
    fn frames_fold_into_runs_and_done_stops() {
        use crate::transcription::common::testing::{builder, rows, seg};
        let (mut b, out) = builder("mix");
        let mut stops = Vec::new();
        for payload in [
            r#"{"type":"ready","session_id":"s1"}"#,
            r#"{"type":"transcript","tokens":[
                {"text":"Hello","start_ms":0,"end_ms":300,"final":true,"speaker":1},
                {"text":" wor","start_ms":300,"end_ms":400,"final":false,"speaker":1}
            ]}"#,
            r#"{"type":"transcript","tokens":[]}"#,
            r#"{"type":"endpoint"}"#,
            "not json",
            r#"{"type":"transcript","tokens":[{"text":"你好","start_ms":500,"end_ms":800,"final":true,"speaker":2}]}"#,
            r#"{"type":"done"}"#,
        ] {
            let next = on_payload(&mut b, "mix", payload, false).unwrap();
            stops.push(matches!(next, Next::Stop));
        }
        assert_eq!(stops, vec![false, false, false, false, false, false, true]);
        assert_eq!(
            rows(&out),
            vec![
                seg("mix-0", 1, "Hello", true, 0, 300),
                seg("mix-tail", 1, " wor", false, 300, 300),
                // The empty frame settles nothing new, so the unchanged run is
                // not re-sent; only the tail clears.
                seg("mix-tail", 1, "", false, 300, 300),
                seg("mix-0", 1, "Hello", true, 0, 300),
                seg("mix-1", 2, "你好", true, 500, 800),
                // The empty tail is labelled from the run as it stands now.
                seg("mix-tail", 2, "", false, 800, 800),
                seg("mix-1", 2, "你好", true, 500, 800),
            ]
        );
    }

    #[test]
    fn an_error_frame_fails_unless_it_is_the_late_upstream_one() {
        use crate::transcription::common::testing::builder;
        let (mut b, _) = builder("me");
        let quota = r#"{"type":"error","code":"quota_exceeded","message":"cap"}"#;
        assert_eq!(
            on_payload(&mut b, "me", quota, false)
                .unwrap_err()
                .to_string(),
            "hosted transcription quota exceeded (402): cap"
        );
        let late = r#"{"type":"error","code":"upstream_unavailable","message":"x"}"#;
        assert!(matches!(
            on_payload(&mut b, "me", late, true).unwrap(),
            Next::Stop
        ));
    }

    #[test]
    fn the_client_id_follows_the_cloud_contract() {
        // apps/cloud/src/client.ts: ^(ios|android|macos|windows|linux)/([^\s()]{1,32})…$
        let id = client_id();
        let (platform, version) = id.split_once('/').unwrap();
        assert!(["macos", "windows", "linux"].contains(&platform), "{id}");
        assert_eq!(version, env!("CARGO_PKG_VERSION"));
        assert!(!version.is_empty() && version.len() <= 32);
        assert!(!version.contains(|c: char| c.is_whitespace() || c == '(' || c == ')'));
    }

    #[test]
    fn the_client_rides_on_the_relay_url_query() {
        assert_eq!(
            with_client(
                "wss://api.parley.tw/stt/v2/stream?feature=meeting",
                "macos/0.34.5"
            ),
            "wss://api.parley.tw/stt/v2/stream?feature=meeting&client=macos%2F0.34.5"
        );
        assert_eq!(
            with_client("https://x/stt/batch", "windows/1.2.3"),
            "https://x/stt/batch?client=windows%2F1.2.3"
        );
        // Never twice.
        let once = with_client("wss://x/stt/v2/stream?feature=meeting", "macos/1.0.0");
        assert_eq!(with_client(&once, "macos/1.0.0"), once);
    }

    #[test]
    fn hosted_upload_url_uses_neutral_option_names() {
        let languages = vec!["zh".to_string(), "en".to_string()];
        let vocabulary = vec![" Parley ".to_string(), "派斯".to_string(), "".to_string()];
        let url = cloud_upload_url(
            "https://api.parley.tw/stt/batch",
            &languages,
            true,
            &vocabulary,
        );
        assert_eq!(
            url,
            "https://api.parley.tw/stt/batch?diarization=1&languages=zh,en&terms=Parley&terms=%E6%B4%BE%E6%96%AF"
        );
    }

    #[test]
    fn a_comma_never_splits_a_hosted_term() {
        let url = cloud_upload_url(
            "https://x/stt/batch",
            &[],
            true,
            &["Smith, John".to_string()],
        );
        assert_eq!(
            url,
            "https://x/stt/batch?diarization=1&terms=Smith%20%20John"
        );
    }

    #[test]
    fn hosted_upload_url_omits_empty_options() {
        let url = cloud_upload_url(
            "https://api.parley.tw/stt/batch",
            &[],
            false,
            &["  ".to_string()],
        );
        assert_eq!(url, "https://api.parley.tw/stt/batch?diarization=0");
    }

    #[test]
    fn parses_the_hosted_token_shape_into_speaker_runs() {
        let body = r#"{"tokens":[
            {"text":"Hello","start_ms":0,"end_ms":300,"speaker":1,"language":"en","confidence":0.9},
            {"text":" there","start_ms":300,"end_ms":600,"speaker":1},
            {"text":",","start_ms":600,"end_ms":610},
            {"text":"你好","start_ms":700,"end_ms":1000,"speaker":2}
        ]}"#;
        let segments = parse_cloud_transcript(body).unwrap();
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].id, "them-0");
        assert_eq!(segments[0].speaker, 1);
        // A speakerless token stays in the current run.
        assert_eq!(segments[0].text, "Hello there,");
        assert_eq!((segments[0].start_ms, segments[0].end_ms), (0, 610));
        assert_eq!(segments[1].id, "them-1");
        assert_eq!(segments[1].speaker, 2);
        assert_eq!(segments[1].text, "你好");
    }

    #[test]
    fn a_hosted_transcript_without_diarization_is_one_speaker_zero_run() {
        let body = r#"{"tokens":[{"text":"a","start_ms":0,"end_ms":1},{"text":" b","start_ms":1,"end_ms":2}]}"#;
        let segments = parse_cloud_transcript(body).unwrap();
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].speaker, 0);
        assert_eq!(segments[0].text, "a b");
    }

    #[test]
    fn an_empty_or_unreadable_hosted_transcript() {
        assert!(parse_cloud_transcript(r#"{"tokens":[]}"#)
            .unwrap()
            .is_empty());
        assert!(parse_cloud_transcript("{}").unwrap().is_empty());
        assert!(parse_cloud_transcript("nope").is_err());
    }

    #[test]
    fn close_codes_without_an_error_frame_map_like_the_error_codes() {
        assert!(error_for_close(4402, "cap").to_string().contains("402"));
        assert!(error_for_close(4408, "").to_string().contains("idle"));
        assert!(error_for_close(1011, "")
            .to_string()
            .contains("unavailable"));
        assert!(error_for_close(4999, "x").to_string().contains("4999"));
    }
}
