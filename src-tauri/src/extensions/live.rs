//! Live external sources: what an extension sends into the meeting that is
//! recording, next to the microphone ("me") and system audio ("them").
//!
//! - `kind: "transcript"` — the extension pushes finished (or tentative)
//!   transcript segments; each becomes a `transcript://segment` event with
//!   source `ext:<id>`, exactly like a provider's segment, so the live view,
//!   the saved history entry and the analysis all see it without a special
//!   path.
//! - `kind: "audio"` — the extension streams 16 kHz mono s16le PCM over a
//!   local WebSocket; Parley transcribes it with the user's own provider in an
//!   extra session of the meeting (see `commands::meeting::attach_extension_audio`).
//!
//! An extension has at most one stream of each kind per meeting. Every stream
//! ends when the meeting stops, when the extension detaches it, or when the
//! extension's process goes away.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::rpc::{code, AttachParams, PushedSegment, RpcError, StreamKind};

/// Announces a live source appearing or going away, so the meeting screen can
/// name it (`label`) and mark it as an extension source.
pub const LIVE_EVENT: &str = "extension://live";

/// A `&'static str` for a source label. Session plumbing (`MeteredSession`,
/// the segment builder) labels sources with static strings; an extension's
/// `ext:<id>` is only known at run time. Each distinct label is leaked once
/// and reused, so the total is bounded by the number of extension ids ever
/// attached in this process.
pub fn intern(label: &str) -> &'static str {
    static TABLE: Mutex<Option<HashSet<&'static str>>> = Mutex::new(None);
    let mut table = TABLE.lock().unwrap();
    let set = table.get_or_insert_with(HashSet::new);
    if let Some(existing) = set.get(label) {
        return existing;
    }
    let leaked: &'static str = Box::leak(label.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

/// One open stream.
struct Stream {
    extension_id: String,
    meeting_id: String,
    kind: StreamKind,
    label: String,
    source: String,
    /// Final segments committed so far (their ids are numbered from here).
    committed: u64,
    /// An unnamed tentative tail is on screen (cleared by the next unnamed
    /// final, the way the built-in transcription clears its tail).
    tail_open: bool,
    /// Speaker name → number within this source (1-based; 0 = no name).
    speakers: HashMap<String, i64>,
    /// The PCM inlet of an audio stream, once its socket has connected.
    audio: Option<std::sync::mpsc::Sender<Vec<i16>>>,
    /// The one-time token the audio socket must present.
    token: Option<String>,
    /// Which attach of this extension in this meeting the stream is: the leg
    /// number of its audio session, so its segment ids never repeat an
    /// earlier stream's.
    attach_no: u32,
    /// When the meeting started (its timeline's zero).
    started_at_ms: u64,
}

/// The local WebSocket server audio streams connect to.
struct AudioServer {
    port: u16,
}

#[derive(Default)]
struct Inner {
    streams: HashMap<String, Stream>,
    /// Attach count per (meeting, extension): numbers the redial-style leg of
    /// an audio stream so a re-attach never reuses an earlier one's segment ids.
    attaches: HashMap<(String, String), u32>,
    next_stream: u64,
    server: Option<AudioServer>,
}

/// The meeting a stream attaches to, as the meeting side reports it.
#[derive(Clone, Debug)]
pub struct ActiveMeeting {
    pub meeting_id: String,
    pub started_at_ms: u64,
}

/// Starts an extra transcription session of the meeting fed by the returned
/// sender (production: `commands::meeting::attach_extension_audio`).
pub type AudioSessionFn =
    Arc<dyn Fn(&'static str, u32, u64) -> Result<std::sync::mpsc::Sender<Vec<i16>>, String> + Send + Sync>;

#[derive(Clone, Default)]
pub struct LiveHub {
    inner: Arc<Mutex<Inner>>,
}

impl LiveHub {
    /// Open a stream for `extension_id` in `meeting`. Returns the result body
    /// of `live.attach` (for audio: the socket URL and one-time token).
    pub fn attach(
        &self,
        app: &AppHandle,
        extension_id: &str,
        meeting: Option<ActiveMeeting>,
        params: AttachParams,
        audio_session: AudioSessionFn,
    ) -> Result<Value, RpcError> {
        let meeting = meeting.ok_or_else(|| {
            RpcError::new(code::NO_ACTIVE_MEETING, "no meeting is recording")
        })?;
        if let Some(asked) = &params.meeting_id {
            if *asked != meeting.meeting_id {
                return Err(RpcError::new(
                    code::NO_ACTIVE_MEETING,
                    "meetingId is not the meeting that is recording",
                ));
            }
        }
        let source = super::manifest::source_label(extension_id);
        let mut inner = self.inner.lock().unwrap();
        if inner
            .streams
            .values()
            .any(|s| s.extension_id == extension_id && s.kind == params.kind)
        {
            return Err(RpcError::new(
                code::STREAM_EXISTS,
                "this extension already has a stream of that kind; call live.detach first",
            ));
        }
        inner.next_stream += 1;
        let stream_id = format!("s_{}", inner.next_stream);
        let attach_no = {
            let n = inner
                .attaches
                .entry((meeting.meeting_id.clone(), extension_id.to_string()))
                .or_insert(0);
            *n += 1;
            *n
        };
        let mut result = json!({ "streamId": stream_id, "source": source });
        let mut token = None;
        if params.kind == StreamKind::Audio {
            let port = ensure_server(&mut inner, self.clone(), app.clone(), audio_session)
                .map_err(|e| RpcError::new(code::INTERNAL, e))?;
            let t = uuid::Uuid::new_v4().simple().to_string();
            result["url"] = json!(format!("ws://127.0.0.1:{port}/live/{stream_id}"));
            result["token"] = json!(t);
            result["sampleRate"] = json!(crate::audio::TARGET_SAMPLE_RATE);
            result["channels"] = json!(1);
            result["encoding"] = json!("s16le");
            token = Some(t);
        }
        inner.streams.insert(
            stream_id.clone(),
            Stream {
                extension_id: extension_id.to_string(),
                meeting_id: meeting.meeting_id.clone(),
                kind: params.kind,
                label: params.label.clone(),
                source: source.clone(),
                committed: 0,
                tail_open: false,
                speakers: HashMap::new(),
                audio: None,
                token,
                attach_no,
                started_at_ms: meeting.started_at_ms,
            },
        );
        drop(inner);
        let _ = app.emit(
            LIVE_EVENT,
            json!({
                "state": "attached",
                "meetingId": meeting.meeting_id,
                "extensionId": extension_id,
                "streamId": stream_id,
                "source": source,
                "kind": kind_name(params.kind),
                "label": params.label,
            }),
        );
        log::info!(
            "extensions: {extension_id} attached a {} stream ({stream_id}) to meeting {}",
            kind_name(params.kind),
            meeting.meeting_id
        );
        Ok(result)
    }

    /// `live.push`: emit each segment as a transcript update of the stream's
    /// source. Returns how many were accepted.
    pub fn push(
        &self,
        app: &AppHandle,
        extension_id: &str,
        stream_id: &str,
        segments: Vec<PushedSegment>,
    ) -> Result<usize, RpcError> {
        let mut inner = self.inner.lock().unwrap();
        let stream = inner
            .streams
            .get_mut(stream_id)
            .filter(|s| s.extension_id == extension_id)
            .ok_or_else(|| RpcError::new(code::UNKNOWN_STREAM, "unknown streamId"))?;
        if stream.kind != StreamKind::Transcript {
            return Err(RpcError::params(
                "live.push is for transcript streams; send audio over the stream's socket",
            ));
        }
        let n = segments.len();
        let mut events: Vec<Value> = Vec::with_capacity(n);
        for seg in segments {
            let unnamed = seg.id.is_none();
            let is_final = seg.is_final;
            let end_ms = seg.end_ms;
            events.push(to_event(stream, stream_id, seg));
            if unnamed && !is_final {
                stream.tail_open = true;
            } else if unnamed && stream.tail_open {
                events.push(tail_clear(stream, stream_id, end_ms));
                stream.tail_open = false;
            }
        }
        drop(inner);
        for e in events {
            let _ = app.emit(crate::transcription::common::TRANSCRIPT_EVENT, e);
        }
        Ok(n)
    }

    /// `live.detach`, or cleanup: close one stream.
    pub fn detach(&self, app: &AppHandle, extension_id: &str, stream_id: &str) -> bool {
        let removed = {
            let mut inner = self.inner.lock().unwrap();
            match inner.streams.get(stream_id) {
                Some(s) if s.extension_id == extension_id => inner.streams.remove(stream_id),
                _ => None,
            }
        };
        match removed {
            Some(stream) => {
                self.announce_detached(app, stream_id, &stream);
                true
            }
            None => false,
        }
    }

    /// Close every stream of one extension (its process stopped).
    pub fn detach_extension(&self, app: &AppHandle, extension_id: &str) {
        self.detach_where(app, |s| s.extension_id == extension_id);
    }

    /// Close every stream (the meeting stopped). Audio inlets are dropped,
    /// which ends their sessions' input and lets them flush.
    pub fn detach_all(&self, app: &AppHandle) {
        self.detach_where(app, |_| true);
        self.inner.lock().unwrap().attaches.clear();
    }

    fn detach_where(&self, app: &AppHandle, pred: impl Fn(&Stream) -> bool) {
        let removed: Vec<(String, Stream)> = {
            let mut inner = self.inner.lock().unwrap();
            let ids: Vec<String> = inner
                .streams
                .iter()
                .filter(|(_, s)| pred(s))
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| inner.streams.remove(&id).map(|s| (id, s)))
                .collect()
        };
        for (id, stream) in removed {
            self.announce_detached(app, &id, &stream);
        }
    }

    fn announce_detached(&self, app: &AppHandle, stream_id: &str, stream: &Stream) {
        let _ = app.emit(
            LIVE_EVENT,
            json!({
                "state": "detached",
                "meetingId": stream.meeting_id,
                "extensionId": stream.extension_id,
                "streamId": stream_id,
                "source": stream.source,
                "kind": kind_name(stream.kind),
                "label": stream.label,
            }),
        );
        log::info!("extensions: stream {stream_id} of {} closed", stream.extension_id);
    }

    /// Claim an audio stream for a connecting socket: the token must match
    /// and is consumed. Returns the stream's source and its leg/clock.
    fn claim_audio(&self, stream_id: &str, token: &str) -> Option<(String, String, u32, u64)> {
        let mut inner = self.inner.lock().unwrap();
        let stream = inner.streams.get_mut(stream_id)?;
        if stream.kind != StreamKind::Audio || stream.token.as_deref() != Some(token) {
            return None;
        }
        stream.token = None;
        Some((
            stream.extension_id.clone(),
            stream.source.clone(),
            stream.attach_no,
            stream.started_at_ms,
        ))
    }

    fn set_audio_inlet(&self, stream_id: &str, tx: std::sync::mpsc::Sender<Vec<i16>>) -> bool {
        let mut inner = self.inner.lock().unwrap();
        match inner.streams.get_mut(stream_id) {
            Some(s) => {
                s.audio = Some(tx);
                true
            }
            None => false,
        }
    }

    fn audio_inlet(&self, stream_id: &str) -> Option<std::sync::mpsc::Sender<Vec<i16>>> {
        self.inner
            .lock()
            .unwrap()
            .streams
            .get(stream_id)
            .and_then(|s| s.audio.clone())
    }
}

fn kind_name(kind: StreamKind) -> &'static str {
    match kind {
        StreamKind::Transcript => "transcript",
        StreamKind::Audio => "audio",
    }
}

/// One pushed segment as a `transcript://segment` payload.
///
/// Ids: a segment the extension named keeps that name (so a tentative line
/// it later finalizes is replaced in place); an unnamed final segment is
/// numbered; an unnamed tentative one is the stream's single tail. A named
/// speaker gets a stable number within the source, and its name travels as
/// `speaker_name` so the meeting screen can label it.
fn to_event(stream: &mut Stream, stream_id: &str, seg: PushedSegment) -> Value {
    let prefix = format!("{}~{}", stream.source, stream_id);
    let id = match (&seg.id, seg.is_final) {
        (Some(theirs), _) => format!("{prefix}:{theirs}"),
        (None, true) => {
            let n = stream.committed;
            stream.committed += 1;
            format!("{prefix}-{n}")
        }
        (None, false) => format!("{prefix}-tail"),
    };
    let speaker = match &seg.speaker {
        Some(name) => {
            let next = stream.speakers.len() as i64 + 1;
            *stream.speakers.entry(name.clone()).or_insert(next)
        }
        None => 0,
    };
    json!({
        "id": id,
        "source": stream.source,
        "speaker": speaker,
        "speaker_name": seg.speaker,
        "text": seg.text,
        "is_final": seg.is_final,
        "start_ms": seg.start_ms,
        "end_ms": seg.end_ms,
        "session": null,
    })
}

/// An empty tentative line under the stream's tail id: removes the tail a
/// final line just replaced.
fn tail_clear(stream: &Stream, stream_id: &str, at_ms: u64) -> Value {
    json!({
        "id": format!("{}~{}-tail", stream.source, stream_id),
        "source": stream.source,
        "speaker": 0,
        "speaker_name": null,
        "text": "",
        "is_final": false,
        "start_ms": at_ms,
        "end_ms": at_ms,
        "session": null,
    })
}

/// Bind the audio server on first use; returns its port.
fn ensure_server(
    inner: &mut Inner,
    hub: LiveHub,
    app: AppHandle,
    audio_session: AudioSessionFn,
) -> Result<u16, String> {
    if let Some(s) = &inner.server {
        return Ok(s.port);
    }
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    std_listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = std_listener.local_addr().map_err(|e| e.to_string())?.port();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(e) => {
                log::error!("extensions: audio server failed: {e}");
                return;
            }
        };
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                continue;
            };
            let hub = hub.clone();
            let app = app.clone();
            let audio_session = audio_session.clone();
            tauri::async_runtime::spawn(async move {
                serve_audio(tcp, hub, app, audio_session).await;
            });
        }
    });
    log::info!("extensions: live audio server on 127.0.0.1:{port}");
    inner.server = Some(AudioServer { port });
    Ok(port)
}

/// `/live/<streamId>?token=<t>` → (stream id, token).
pub fn parse_audio_path(path_and_query: &str) -> Option<(String, String)> {
    let (path, query) = path_and_query.split_once('?')?;
    let stream = path.strip_prefix("/live/")?;
    if stream.is_empty() || stream.contains('/') {
        return None;
    }
    let token = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("token="))?;
    Some((stream.to_string(), token.to_string()))
}

/// Little-endian s16 PCM from a binary frame, carrying an odd trailing byte
/// over to the next frame.
pub fn pcm_from_bytes(carry: &mut Option<u8>, bytes: &[u8]) -> Vec<i16> {
    let mut data: Vec<u8> = Vec::with_capacity(bytes.len() + 1);
    if let Some(b) = carry.take() {
        data.push(b);
    }
    data.extend_from_slice(bytes);
    if data.len() % 2 == 1 {
        *carry = data.pop();
    }
    data.as_chunks::<2>()
        .0
        .iter()
        .map(|c| i16::from_le_bytes(*c))
        .collect()
}

/// What the handshake learned: stream id, extension id, source label, attach
/// number and when the stream was attached.
type ClaimedStream = Option<(String, String, String, u32, u64)>;

// The handshake callback's error type is tungstenite's own `ErrorResponse`.
#[allow(clippy::result_large_err)]
async fn serve_audio(
    tcp: tokio::net::TcpStream,
    hub: LiveHub,
    app: AppHandle,
    audio_session: AudioSessionFn,
) {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
    use tokio_tungstenite::tungstenite::http::StatusCode;
    use tokio_tungstenite::tungstenite::Message;

    let claimed: Arc<Mutex<ClaimedStream>> = Arc::default();
    let slot = claimed.clone();
    let hub_cb = hub.clone();
    let callback = move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
        let pq = req
            .uri()
            .path_and_query()
            .map(|p| p.as_str().to_string())
            .unwrap_or_default();
        let refuse = || {
            let mut r = ErrorResponse::new(Some("invalid stream or token".into()));
            *r.status_mut() = StatusCode::FORBIDDEN;
            r
        };
        let (stream_id, token) = parse_audio_path(&pq).ok_or_else(refuse)?;
        let (ext, source, attach_no, started_at) =
            hub_cb.claim_audio(&stream_id, &token).ok_or_else(refuse)?;
        *slot.lock().unwrap() = Some((stream_id, ext, source, attach_no, started_at));
        Ok(resp)
    };
    let mut ws = match tokio_tungstenite::accept_hdr_async(tcp, callback).await {
        Ok(ws) => ws,
        Err(e) => {
            log::warn!("extensions: refused an audio socket: {e}");
            return;
        }
    };
    let Some((stream_id, ext, source, attach_no, started_at)) = claimed.lock().unwrap().take()
    else {
        return;
    };
    // Where this stream sits on the meeting's timeline: the provider's
    // timestamps count from the socket's first audio, the meeting's from its
    // start.
    let offset_ms = now_ms().saturating_sub(started_at);
    match audio_session(intern(&source), attach_no, offset_ms) {
        Ok(tx) => {
            if !hub.set_audio_inlet(&stream_id, tx) {
                return;
            }
        }
        Err(e) => {
            log::error!("extensions: {ext} audio stream {stream_id} could not start: {e}");
            let _ = ws.close(None).await;
            hub.detach(&app, &ext, &stream_id);
            return;
        }
    }
    log::info!("extensions: {ext} audio stream {stream_id} connected");
    let mut carry = None;
    while let Some(msg) = ws.next().await {
        let Ok(msg) = msg else { break };
        match msg {
            Message::Binary(bytes) => {
                let pcm = pcm_from_bytes(&mut carry, &bytes);
                // The stream was detached (meeting stopped): close the socket.
                let Some(tx) = hub.audio_inlet(&stream_id) else {
                    break;
                };
                if !pcm.is_empty() && tx.send(pcm).is_err() {
                    break;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    let _ = ws.close(None).await;
    // The socket closing ends the stream (dropping the inlet ends the session).
    hub.detach(&app, &ext, &stream_id);
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream() -> Stream {
        Stream {
            extension_id: "recall-meet".into(),
            meeting_id: "m".into(),
            kind: StreamKind::Transcript,
            label: "Meet".into(),
            source: "ext:recall-meet".into(),
            committed: 0,
            tail_open: false,
            speakers: HashMap::new(),
            audio: None,
            token: None,
            attach_no: 1,
            started_at_ms: 0,
        }
    }

    fn seg(id: Option<&str>, speaker: Option<&str>, is_final: bool) -> PushedSegment {
        PushedSegment {
            id: id.map(str::to_string),
            start_ms: 61_200,
            end_ms: 64_900,
            speaker: speaker.map(str::to_string),
            text: "hello".into(),
            is_final,
        }
    }

    #[test]
    fn pushed_segments_become_transcript_events_of_the_extension_source() {
        let mut s = stream();
        let a = to_event(&mut s, "s_1", seg(None, Some("Alex Chen"), true));
        assert_eq!(a["source"], "ext:recall-meet");
        assert_eq!(a["id"], "ext:recall-meet~s_1-0");
        assert_eq!(a["speaker"], 1);
        assert_eq!(a["speaker_name"], "Alex Chen");
        assert_eq!(a["start_ms"], 61_200);

        let b = to_event(&mut s, "s_1", seg(None, Some("Jack"), true));
        assert_eq!(b["id"], "ext:recall-meet~s_1-1");
        assert_eq!(b["speaker"], 2);
        // The same name keeps its number.
        let c = to_event(&mut s, "s_1", seg(None, Some("Alex Chen"), true));
        assert_eq!(c["speaker"], 1);

        // Unnamed tentative text is the stream's tail; no speaker is 0.
        let t = to_event(&mut s, "s_1", seg(None, None, false));
        assert_eq!(t["id"], "ext:recall-meet~s_1-tail");
        assert_eq!(t["speaker"], 0);
        assert_eq!(t["is_final"], false);

        // A named segment keeps its name through finalization.
        let p = to_event(&mut s, "s_1", seg(Some("u7"), None, false));
        let f = to_event(&mut s, "s_1", seg(Some("u7"), None, true));
        assert_eq!(p["id"], f["id"]);
        assert_eq!(s.committed, 3, "named segments do not consume numbers");
    }

    #[test]
    fn interned_labels_are_shared() {
        let a = intern("ext:demo");
        let b = intern(&format!("ext:{}", "demo"));
        assert!(std::ptr::eq(a, b));
        assert_eq!(a, "ext:demo");
    }

    #[test]
    fn audio_paths_and_pcm() {
        assert_eq!(
            parse_audio_path("/live/s_3?token=abc"),
            Some(("s_3".into(), "abc".into()))
        );
        assert_eq!(parse_audio_path("/live/s_3"), None);
        assert_eq!(parse_audio_path("/other/s_3?token=a"), None);
        assert_eq!(parse_audio_path("/live/a/b?token=a"), None);

        let mut carry = None;
        // 1, -2 and the first byte of 3.
        let pcm = pcm_from_bytes(&mut carry, &[1, 0, 0xFE, 0xFF, 3]);
        assert_eq!(pcm, vec![1, -2]);
        assert_eq!(carry, Some(3));
        let pcm = pcm_from_bytes(&mut carry, &[0]);
        assert_eq!(pcm, vec![3]);
        assert_eq!(carry, None);
    }
}
