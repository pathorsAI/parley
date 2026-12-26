//! Gemini Live adapter. Opens a BidiGenerateContent session with input-audio
//! transcription enabled, streams base64 pcm16 audio, and surfaces the
//! `serverContent` transcription text as segments.
//!
//! The default model is Google's streaming speech-to-text model
//! (`gemini-transcribe-live-1`). It sends speculative partials as
//! `interimInputTranscription` and one finalized `inputTranscription` per
//! speech segment. The conversational Live models, which a user can still name
//! in Settings, send `inputTranscription` deltas and close them with
//! `turnComplete` instead; [`Finals`] says which of the two a session speaks.
//!
//! A transcribe session lasts at most ten minutes. The server then closes the
//! socket and the meeting's ordinary redial (see `reconnect`) opens the next.
//!
//! Note: Gemini Live does not diarize input audio and gives no per-word
//! timestamps, so segments are emitted under speaker 0 with zeroed timings.

use anyhow::Result;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use tauri::AppHandle;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_tungstenite::tungstenite::Message;

use super::batch::{guess_audio_mime, read_json, BatchRequest, ReplaySegment, TranscriptionResult};
use super::common::{
    clean_vocabulary, connect_with_headers, drive_session, note_connected, LevelMeter,
    SegmentBuilder, Timeline, TranscribeConfig, LEVEL_EVENT,
};
use super::ws::{self, Next, OnClose, Pump, WsRead, WsWrite};
use crate::audio::resample::pcm_to_le_bytes;
use crate::audio::TARGET_SAMPLE_RATE;

const GEMINI_BASE: &str =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/// Live transcription's model when Settings names none. Google retires Live
/// model ids on a schedule (`gemini-2.0-flash-live-001`, the previous default,
/// was shut down), so this is only a default: the user's own id always wins.
const DEFAULT_MODEL: &str = "gemini-transcribe-live-1";

/// How a session delimits finished speech.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Finals {
    /// Transcribe models: every `inputTranscription` is one finished segment.
    PerSegment,
    /// Conversational Live models: `inputTranscription` carries deltas that
    /// `turnComplete` closes.
    OnTurnComplete,
}

/// Google names its streaming speech-to-text models `gemini-…-transcribe-…`;
/// every other Live model is a conversational one.
fn finals_for(model: &str) -> Finals {
    if model.contains("transcribe") {
        Finals::PerSegment
    } else {
        Finals::OnTurnComplete
    }
}

#[derive(Deserialize, Default)]
struct GeminiTranscription {
    #[serde(default)]
    text: String,
}

#[derive(Deserialize, Default)]
struct GeminiServerContent {
    #[serde(rename = "inputTranscription", default)]
    input_transcription: Option<GeminiTranscription>,
    #[serde(rename = "interimInputTranscription", default)]
    interim_input_transcription: Option<GeminiTranscription>,
    #[serde(rename = "turnComplete", default)]
    turn_complete: bool,
}

#[derive(Deserialize, Default)]
struct GeminiMessage {
    #[serde(rename = "serverContent", default)]
    server_content: Option<GeminiServerContent>,
}

/// Build the BidiGenerateContent `setup` frame for `model_path`.
///
/// The phrase dictionary goes where the model takes it. A transcribe model has
/// a `customVocabulary` list (documented up to 1,000 terms) on its
/// transcription config. A conversational model has no such field, but its
/// setup frame carries a `systemInstruction`, so there the dictionary becomes
/// a spelling instruction. Neither is added when the dictionary is empty.
fn setup_frame(model_path: &str, terms: &[String]) -> serde_json::Value {
    let mut setup = json!({
        "setup": {
            "model": model_path,
            "generationConfig": { "responseModalities": ["TEXT"] },
            "inputAudioTranscription": {}
        }
    });
    if terms.is_empty() {
        return setup;
    }
    match finals_for(model_path) {
        Finals::PerSegment => {
            let terms: Vec<&String> = terms.iter().take(MAX_CUSTOM_VOCABULARY).collect();
            setup["setup"]["inputAudioTranscription"]["customVocabulary"] = json!(terms);
        }
        Finals::OnTurnComplete => {
            setup["setup"]["systemInstruction"] = json!({
                "parts": [{
                    "text": format!(
                        "Transcribe the input audio faithfully and verbatim. These domain terms may \
                         occur; when they do, spell them exactly as written here: {}.",
                        terms.join(", ")
                    )
                }]
            });
        }
    }
    setup
}

/// The most terms a transcribe model's `customVocabulary` takes.
const MAX_CUSTOM_VOCABULARY: usize = 1000;

/// Stream PCM as base64 `realtimeInput.audio` blobs (`mediaChunks`, which this
/// used to send, is deprecated). Gemini Live has no keepalive or goodbye frame
/// — closing the write half is the whole shutdown.
async fn forward_audio(
    write: WsWrite,
    meter: LevelMeter,
    mime: String,
    pcm_rx: UnboundedReceiver<Vec<i16>>,
) -> bool {
    let b64 = base64::engine::general_purpose::STANDARD;
    ws::forward_audio(write, meter, pcm_rx, Pump::default(), move |chunk| {
        Message::Text(audio_frame(&mime, &b64.encode(pcm_to_le_bytes(chunk))).to_string())
    })
    .await
}

fn audio_frame(mime: &str, data: &str) -> serde_json::Value {
    json!({ "realtimeInput": { "audio": { "mimeType": mime, "data": data } } })
}

/// Commit `text` as a finished segment and clear the live tail.
fn commit(builder: &mut SegmentBuilder, text: &str) {
    if !text.trim().is_empty() {
        builder.push_final(text.trim(), 0, 0, 0);
        builder.emit_committed();
        builder.endpoint();
    }
    builder.emit_tail("", 0, 0); // clear the tail
}

/// Fold one parsed server message into the segment builder.
///
/// A transcribe session shows each `interimInputTranscription` as the live
/// tail (a newer hypothesis replaces the older one) and commits every
/// `inputTranscription`. A conversational session grows `interim` with the
/// `inputTranscription` deltas and commits it on `turnComplete`.
fn apply_message(
    builder: &mut SegmentBuilder,
    interim: &mut String,
    finals: Finals,
    m: GeminiMessage,
) {
    let Some(sc) = m.server_content else { return };
    if let Some(tr) = sc.interim_input_transcription {
        if finals == Finals::PerSegment && !tr.text.is_empty() {
            builder.emit_tail(&tr.text, 0, 0);
        }
    }
    if let Some(tr) = sc.input_transcription {
        if !tr.text.is_empty() {
            match finals {
                Finals::PerSegment => commit(builder, &tr.text),
                Finals::OnTurnComplete => {
                    interim.push_str(&tr.text);
                    builder.emit_tail(interim, 0, 0);
                }
            }
        }
    }
    if sc.turn_complete && !interim.trim().is_empty() {
        commit(builder, interim);
        interim.clear();
    }
}

/// Parse server frames into transcript segments until the socket ends.
///
/// Gemini Live signals terminal errors (bad key, quota, invalid setup) by
/// closing with an abnormal code + reason rather than an in-band message, so an
/// abnormal close is the failure — a normal close (1000) follows our own.
async fn read_transcripts(
    app: AppHandle,
    source: &'static str,
    timeline: Timeline,
    finals: Finals,
    read: WsRead,
) -> Result<()> {
    let mut builder = SegmentBuilder::to_frontend(app, source, timeline);
    let mut interim = String::new();
    ws::read_frames("gemini", source, read, OnClose::FailIfAbnormal, |payload| {
        on_payload(&mut builder, &mut interim, finals, payload)
    })
    .await
}

/// Fold one server payload into `builder`. Gemini reports failures by
/// closing the socket, so every payload continues the stream.
fn on_payload(
    builder: &mut SegmentBuilder,
    interim: &mut String,
    finals: Finals,
    payload: &str,
) -> Result<Next> {
    if let Ok(m) = serde_json::from_str::<GeminiMessage>(payload) {
        apply_message(builder, interim, finals, m);
    }
    Ok(Next::Continue)
}

// --- Batch (generateContent with inline audio) ---------------------------------

const GEMINI_BATCH_BASE: &str = "https://generativelanguage.googleapis.com";
/// File transcription's model when the user has not typed a Model ID in
/// Settings. Google retires model ids on a schedule (gemini-2.5-flash, the
/// previous default, started answering 404 to new keys), so this is only a
/// default: the user's own id always wins (see [`batch_model`]).
const DEFAULT_BATCH_MODEL: &str = "gemini-3.5-flash-lite";

/// The model id to address: the caller's, without a pasted `models/` prefix,
/// or the default when it is absent or blank. The id is spliced into the
/// request URL path and the upload cache file name, so anything beyond
/// `[A-Za-z0-9._-]` (or a `..`) is refused rather than escaped.
pub(crate) fn batch_model(requested: Option<&str>) -> Result<&str, String> {
    let id = requested.unwrap_or_default().trim();
    let id = id.strip_prefix("models/").unwrap_or(id);
    if id.is_empty() {
        return Ok(DEFAULT_BATCH_MODEL);
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    if id.chars().all(allowed) && !id.contains("..") {
        Ok(id)
    } else {
        Err(format!(
            "Gemini Model ID \"{id}\" contains invalid characters (only letters, digits, '.', '_' and '-' are allowed). Fix it in Settings > Transcription."
        ))
    }
}

/// A model Google no longer serves (or never had) answers 404 with a long JSON
/// body; say which model it was and where to change it, ahead of that body.
fn explain_batch_error(model: &str, error: String) -> String {
    if error.contains("HTTP 404") {
        format!("Gemini model \"{model}\" is not available for this API key. Set another Model ID in Settings > Transcription. ({error})")
    } else {
        error
    }
}

#[derive(Deserialize, Default)]
struct GemResponse {
    #[serde(default)]
    candidates: Vec<GemCandidate>,
}
#[derive(Deserialize, Default)]
struct GemCandidate {
    #[serde(default)]
    content: GemContent,
}
#[derive(Deserialize, Default)]
struct GemContent {
    #[serde(default)]
    parts: Vec<GemPart>,
}
#[derive(Deserialize, Default)]
struct GemPart {
    #[serde(default)]
    text: String,
}

/// The transcription prompt. Gemini has no custom-vocabulary field; the
/// transcription is driven by a prompt, so the phrase dictionary becomes one
/// more line of that prompt.
fn batch_prompt(vocabulary: &[String]) -> String {
    let mut prompt = "Transcribe this audio verbatim. Output only the transcript text, with no commentary, labels, or timestamps.".to_string();
    let terms = clean_vocabulary(vocabulary);
    if !terms.is_empty() {
        prompt.push_str(&format!(
            "\nDomain terms that may occur — spell them exactly as written: {}.",
            terms.join(", ")
        ));
    }
    prompt
}

/// Gemini transcription via generateContent with inline audio. No timestamps or
/// diarization, so the whole transcript is a single segment spanning the file
/// (its length is measured by decoding). NEEDS LIVE SMOKE TEST.
pub(crate) async fn transcribe_file(req: BatchRequest<'_>) -> Result<TranscriptionResult, String> {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&req.audio);
    let model = batch_model(req.model)?;
    let base = req.base_or(GEMINI_BATCH_BASE);
    let url = format!(
        "{base}/v1beta/models/{model}:generateContent?key={}",
        req.credential
    );
    let body = serde_json::json!({
        "contents": [{
            "parts": [
                { "inline_data": { "mime_type": guess_audio_mime(req.upload_path), "data": b64 } },
                { "text": batch_prompt(req.vocabulary) }
            ]
        }]
    });
    let resp = req
        .client
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Gemini request failed: {e}"))?;
    let g: GemResponse = read_json(resp, "gemini transcribe")
        .await
        .map_err(|e| explain_batch_error(model, e))?;
    let text = g
        .candidates
        .first()
        .and_then(|c| c.content.parts.first())
        .map(|p| p.text.trim().to_string())
        .unwrap_or_default();
    // Gemini returns no duration; decode the file to length the single segment so
    // the replay scrubber has a range (best-effort — 0 if the decode fails).
    let path = req.upload_path.to_string();
    let duration_ms = tokio::task::spawn_blocking(move || {
        crate::replay_audio::decode_to_16k_mono(std::path::Path::new(&path))
            .map(|pcm| (pcm.len() as u64) * 1000 / 16_000)
            .unwrap_or(0)
    })
    .await
    .unwrap_or(0);
    let segments = if text.is_empty() {
        Vec::new()
    } else {
        vec![ReplaySegment {
            id: "them-0".to_string(),
            speaker: 0,
            text,
            start_ms: 0,
            end_ms: duration_ms,
        }]
    };
    Ok(TranscriptionResult::fresh(segments, duration_ms))
}

pub async fn run_session(
    app: AppHandle,
    config: TranscribeConfig,
    source: &'static str,
    pcm_rx: UnboundedReceiver<Vec<i16>>,
) -> Result<()> {
    let url = format!("{GEMINI_BASE}?key={}", config.api_key);
    let ws = connect_with_headers(&url, &[]).await?;
    let (mut write, read) = ws.split();

    let model = if config.model.trim().is_empty() {
        DEFAULT_MODEL
    } else {
        config.model.as_str()
    };
    let model_path = if model.starts_with("models/") {
        model.to_string()
    } else {
        format!("models/{model}")
    };
    let finals = finals_for(model);
    let setup = setup_frame(&model_path, &clean_vocabulary(&config.vocabulary));
    write.send(Message::Text(setup.to_string())).await?;
    eprintln!(
        "[gemini:{source}] connected, model={model} (diarization unsupported → speaker 0), leg={}",
        config.leg
    );
    note_connected(&app, source, config.leg, false);

    let mime = format!("audio/pcm;rate={}", TARGET_SAMPLE_RATE);
    let meter = LevelMeter::new(app.clone(), source, LEVEL_EVENT).enabled(config.level_events);

    drive_session(
        "gemini",
        forward_audio(write, meter, mime, pcm_rx),
        read_transcripts(app, source, config.timeline(), finals, read),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcription::common::testing::{builder, rows, seg};

    #[test]
    fn the_batch_model_is_the_users_id_or_the_default() {
        assert_eq!(batch_model(None), Ok(DEFAULT_BATCH_MODEL));
        assert_eq!(batch_model(Some("  ")), Ok(DEFAULT_BATCH_MODEL));
        assert_eq!(batch_model(Some("models/")), Ok(DEFAULT_BATCH_MODEL));
        assert_eq!(batch_model(Some(" gemini-x ")), Ok("gemini-x"));
        assert_eq!(batch_model(Some("models/gemini-x")), Ok("gemini-x"));
        assert_eq!(
            batch_model(Some("gemini-2.5-flash_preview-05-20")),
            Ok("gemini-2.5-flash_preview-05-20")
        );
    }

    #[test]
    fn a_model_id_that_could_reshape_the_url_is_refused() {
        for bad in [
            "gemini/x",
            "models/../files",
            "gemini..x",
            "gemini-x?alt=sse",
            "gemini-x#frag",
            "gemini%2Fx",
            "gemini x",
        ] {
            let err = batch_model(Some(bad)).expect_err(bad);
            assert!(err.contains("invalid characters"), "{bad}: {err}");
            assert!(err.contains("Settings > Transcription"), "{bad}: {err}");
        }
    }

    #[test]
    fn only_a_404_is_explained_as_an_unavailable_model() {
        let explained = explain_batch_error(
            "gemini-x",
            "gemini transcribe: HTTP 404 Not Found: {}".into(),
        );
        assert!(explained.starts_with("Gemini model \"gemini-x\" is not available"));
        assert!(explained.contains("HTTP 404 Not Found"));
        let other = "gemini transcribe: HTTP 429 Too Many Requests: {}".to_string();
        assert_eq!(explain_batch_error("gemini-x", other.clone()), other);
    }

    #[test]
    fn only_transcribe_models_finish_a_segment_per_message() {
        assert_eq!(finals_for(DEFAULT_MODEL), Finals::PerSegment);
        assert_eq!(
            finals_for("models/gemini-3.5-transcribe-live"),
            Finals::PerSegment
        );
        assert_eq!(finals_for("gemini-4-live"), Finals::OnTurnComplete);
    }

    #[test]
    fn a_transcribe_session_shows_interims_and_commits_each_final() {
        let (mut b, out) = builder("them");
        let mut interim = String::new();
        for payload in [
            r#"{"setupComplete":{}}"#,
            r#"{"serverContent":{"interimInputTranscription":{"text":"Hel"}}}"#,
            r#"{"serverContent":{"interimInputTranscription":{"text":"Hello wor"}}}"#,
            r#"{"serverContent":{"inputTranscription":{"text":" Hello world. ","languageCode":"en-US"}}}"#,
            r#"{"serverContent":{"turnComplete":true}}"#,
            r#"{"serverContent":{"inputTranscription":{"text":"Again."}}}"#,
            "not json",
        ] {
            assert!(matches!(
                on_payload(&mut b, &mut interim, Finals::PerSegment, payload).unwrap(),
                Next::Continue
            ));
        }
        assert!(interim.is_empty());
        assert_eq!(
            rows(&out),
            vec![
                seg("them-tail", 0, "Hel", false, 0, 0),
                seg("them-tail", 0, "Hello wor", false, 0, 0),
                seg("them-0", 0, "Hello world.", true, 0, 0),
                seg("them-0", 0, "Hello world.", true, 0, 0),
                seg("them-tail", 0, "", false, 0, 0),
                seg("them-1", 0, "Again.", true, 0, 0),
                seg("them-1", 0, "Again.", true, 0, 0),
                seg("them-tail", 0, "", false, 0, 0),
            ]
        );
    }

    #[test]
    fn a_conversational_session_grows_the_tail_until_the_turn_completes() {
        let (mut b, out) = builder("them");
        let mut interim = String::new();
        for payload in [
            r#"{"setupComplete":{}}"#,
            r#"{"serverContent":{"inputTranscription":{"text":"Hello"}}}"#,
            r#"{"serverContent":{"inputTranscription":{"text":" world "}}}"#,
            r#"{"serverContent":{"turnComplete":true}}"#,
            r#"{"serverContent":{"turnComplete":true}}"#,
            "not json",
        ] {
            assert!(matches!(
                on_payload(&mut b, &mut interim, Finals::OnTurnComplete, payload).unwrap(),
                Next::Continue
            ));
        }
        assert_eq!(
            rows(&out),
            vec![
                seg("them-tail", 0, "Hello", false, 0, 0),
                seg("them-tail", 0, "Hello world ", false, 0, 0),
                seg("them-0", 0, "Hello world", true, 0, 0),
                seg("them-0", 0, "Hello world", true, 0, 0),
                seg("them-tail", 0, "", false, 0, 0),
            ]
        );
    }

    #[test]
    fn audio_goes_out_as_a_realtime_audio_blob() {
        assert_eq!(
            audio_frame("audio/pcm;rate=16000", "AAAA"),
            json!({ "realtimeInput": { "audio": { "mimeType": "audio/pcm;rate=16000", "data": "AAAA" } } })
        );
    }

    #[test]
    fn the_setup_frame_carries_the_dictionary_where_the_model_takes_it() {
        assert_eq!(
            setup_frame("models/gemini-x", &[]),
            json!({
                "setup": {
                    "model": "models/gemini-x",
                    "generationConfig": { "responseModalities": ["TEXT"] },
                    "inputAudioTranscription": {}
                }
            })
        );
        let terms = ["Parley".to_string()];
        let conversational = setup_frame("models/gemini-x", &terms);
        assert_eq!(
            conversational["setup"]["systemInstruction"]["parts"][0]["text"],
            json!("Transcribe the input audio faithfully and verbatim. These domain terms may occur; when they do, spell them exactly as written here: Parley.")
        );
        assert_eq!(
            conversational["setup"]["inputAudioTranscription"],
            json!({})
        );

        let transcribe = setup_frame("models/gemini-transcribe-live-1", &terms);
        assert_eq!(
            transcribe["setup"]["inputAudioTranscription"],
            json!({ "customVocabulary": ["Parley"] })
        );
        assert!(transcribe["setup"].get("systemInstruction").is_none());
    }
}
