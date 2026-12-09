//! The stdio wire format: JSON-RPC 2.0, one message per line, in both
//! directions. Everything here is pure (no process, no Tauri): parsing a line,
//! building replies and notifications, deciding which scope a method needs,
//! and validating the params of the methods an extension may call. The
//! supervisor in `host.rs` does the I/O.

use serde_json::{json, Value};

use super::manifest::Manifest;

/// The protocol version Parley speaks, sent in `initialize`.
pub const PROTOCOL_VERSION: u32 = 1;

/// The longest line Parley reads from an extension (a large
/// `recordings.import` fits comfortably; a runaway writer does not).
pub const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// JSON-RPC error codes. The -32xxx range below -32000 is the standard set;
/// -32001..-32009 are Parley's own.
pub mod code {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL: i64 = -32603;
    /// The extension did not declare (or was not granted) the scope.
    pub const SCOPE_NOT_GRANTED: i64 = -32001;
    /// No meeting is recording, or `meetingId` names another meeting.
    pub const NO_ACTIVE_MEETING: i64 = -32002;
    /// The import was refused or failed while saving.
    pub const IMPORT_FAILED: i64 = -32003;
    /// The extension already has a live stream of that kind in this meeting.
    pub const STREAM_EXISTS: i64 = -32004;
    /// `streamId` is not one of this extension's open streams.
    pub const UNKNOWN_STREAM: i64 = -32005;
}

/// An error answered to an extension's request.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn params(message: impl Into<String>) -> Self {
        Self::new(code::INVALID_PARAMS, message)
    }
}

/// One line from an extension, classified.
#[derive(Debug, PartialEq)]
pub enum Incoming {
    /// A call Parley must answer (`id` is echoed back verbatim).
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// A call without an id: no answer is sent, errors are only logged.
    Notification { method: String, params: Value },
    /// The answer to one of Parley's requests (`initialize`).
    Response {
        id: Value,
        result: Option<Value>,
        error: Option<Value>,
    },
    /// A line that is not a JSON-RPC message. `id` is set when it could be
    /// recovered, so the error reply can be correlated.
    Invalid { id: Value, error: RpcError },
}

/// Classify one line.
pub fn parse_line(line: &str) -> Incoming {
    let value: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            return Incoming::Invalid {
                id: Value::Null,
                error: RpcError::new(code::PARSE_ERROR, format!("parse error: {e}")),
            }
        }
    };
    let id = value.get("id").cloned();
    if value.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Incoming::Invalid {
            id: id.unwrap_or(Value::Null),
            error: RpcError::new(code::INVALID_REQUEST, "\"jsonrpc\" must be \"2.0\""),
        };
    }
    if let Some(method) = value.get("method").and_then(Value::as_str) {
        let params = value.get("params").cloned().unwrap_or(Value::Null);
        return match id {
            Some(id) if !id.is_null() => Incoming::Request {
                id,
                method: method.to_string(),
                params,
            },
            _ => Incoming::Notification {
                method: method.to_string(),
                params,
            },
        };
    }
    match id {
        Some(id) if value.get("result").is_some() || value.get("error").is_some() => {
            Incoming::Response {
                id,
                result: value.get("result").cloned(),
                error: value.get("error").cloned(),
            }
        }
        id => Incoming::Invalid {
            id: id.unwrap_or(Value::Null),
            error: RpcError::new(code::INVALID_REQUEST, "not a request, notification or response"),
        },
    }
}

pub fn ok_reply(id: &Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

pub fn error_reply(id: &Value, error: &RpcError) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": error.code, "message": error.message }
    })
    .to_string()
}

pub fn request(id: u64, method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string()
}

pub fn notification(method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

/// The `event` notification: params are exactly `{ type, data }` — the same
/// body the cloud host signs and POSTs to an extension's `eventsUrl`.
pub fn event(kind: &str, data: Value) -> String {
    notification("event", json!({ "type": kind, "data": data }))
}

/// Methods an extension may call, and the scope each needs (`None` = always
/// allowed).
pub fn required_scope(method: &str) -> Result<Option<&'static str>, RpcError> {
    match method {
        "recordings.import" => Ok(Some("recordings:import")),
        "live.attach" | "live.push" | "live.detach" => Ok(Some("live:source")),
        "ui.status" => Ok(None),
        other => Err(RpcError::new(
            code::METHOD_NOT_FOUND,
            format!("method not found: {other}"),
        )),
    }
}

/// Refuse `method` unless the extension may call it.
pub fn authorize(manifest: &Manifest, method: &str) -> Result<(), RpcError> {
    match required_scope(method)? {
        Some(scope) if !manifest.has_scope(scope) => Err(RpcError::new(
            code::SCOPE_NOT_GRANTED,
            format!("{method} requires the \"{scope}\" scope"),
        )),
        _ => Ok(()),
    }
}

/// The checks `recordings.import` makes before the body is handed to the
/// library: the cloud's `POST /v1/recordings` body, where desktop (like
/// cloud) requires transcript segments. Returns the body unchanged on success.
pub fn validate_import(body: &Value) -> Result<(), RpcError> {
    if !body.is_object() {
        return Err(RpcError::params("params must be the import body object"));
    }
    let segments = body
        .get("segments")
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RpcError::params("segments (a non-empty array) is required"))?;
    for (i, seg) in segments.iter().enumerate() {
        validate_segment(i, seg)?;
    }
    for key in ["externalId", "title", "startedAt", "platform", "meetingUrl", "draftId", "folderId"] {
        if body.get(key).is_some_and(|v| !v.is_string() && !v.is_null()) {
            return Err(RpcError::params(format!("{key} must be a string")));
        }
    }
    if body.get("durationMs").is_some_and(|v| !v.is_u64() && !v.is_null()) {
        return Err(RpcError::params("durationMs must be a non-negative integer"));
    }
    if let Some(at) = body.get("startedAt").and_then(Value::as_str) {
        if !looks_like_rfc3339(at) {
            return Err(RpcError::params("startedAt must be an RFC 3339 timestamp"));
        }
    }
    Ok(())
}

/// One transcript segment of an import body.
fn validate_segment(i: usize, seg: &Value) -> Result<(), RpcError> {
    let start = seg.get("startMs").and_then(Value::as_u64);
    let end = seg.get("endMs").and_then(Value::as_u64);
    if !matches!((start, end), (Some(s), Some(e)) if e >= s) {
        return Err(RpcError::params(format!(
            "segments[{i}]: startMs and endMs must be non-negative integers with endMs >= startMs"
        )));
    }
    if !seg.get("text").is_some_and(Value::is_string) {
        return Err(RpcError::params(format!("segments[{i}].text must be a string")));
    }
    if seg.get("speaker").is_some_and(|s| !s.is_string() && !s.is_null()) {
        return Err(RpcError::params(format!("segments[{i}].speaker must be a string")));
    }
    Ok(())
}

/// A loose RFC 3339 check (`YYYY-MM-DDTHH:MM:SS…`): enough to refuse a
/// date the frontend's `Date.parse` would turn into NaN.
fn looks_like_rfc3339(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 19
        && b[4] == b'-'
        && b[7] == b'-'
        && (b[10] == b'T' || b[10] == b't')
        && b[13] == b':'
        && b[16] == b':'
        && [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
            .iter()
            .all(|&i| b[i].is_ascii_digit())
}

/// What kind of live stream `live.attach` opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamKind {
    Transcript,
    Audio,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AttachParams {
    pub meeting_id: Option<String>,
    pub kind: StreamKind,
    pub label: String,
}

pub fn parse_attach(params: &Value) -> Result<AttachParams, RpcError> {
    let kind = match params.get("kind").and_then(Value::as_str) {
        Some("transcript") => StreamKind::Transcript,
        Some("audio") => StreamKind::Audio,
        _ => return Err(RpcError::params("kind must be \"transcript\" or \"audio\"")),
    };
    let label = params
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .ok_or_else(|| RpcError::params("label (a non-empty string) is required"))?;
    if label.chars().count() > 40 {
        return Err(RpcError::params("label must be at most 40 characters"));
    }
    Ok(AttachParams {
        meeting_id: params
            .get("meetingId")
            .and_then(Value::as_str)
            .map(str::to_string),
        kind,
        label: label.to_string(),
    })
}

/// One segment of a `live.push`.
#[derive(Debug, Clone, PartialEq)]
pub struct PushedSegment {
    /// The extension's own id for the segment, if it sent one: a non-final
    /// segment later finalized under the same id replaces it in place.
    pub id: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker: Option<String>,
    pub text: String,
    pub is_final: bool,
}

pub fn parse_push(params: &Value) -> Result<(String, Vec<PushedSegment>), RpcError> {
    let stream = params
        .get("streamId")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::params("streamId is required"))?
        .to_string();
    let raw = params
        .get("segments")
        .and_then(Value::as_array)
        .ok_or_else(|| RpcError::params("segments (an array) is required"))?;
    let mut out = Vec::with_capacity(raw.len());
    for (i, seg) in raw.iter().enumerate() {
        let start_ms = seg.get("startMs").and_then(Value::as_u64);
        let end_ms = seg.get("endMs").and_then(Value::as_u64);
        let (Some(start_ms), Some(end_ms)) = (start_ms, end_ms) else {
            return Err(RpcError::params(format!(
                "segments[{i}]: startMs and endMs are required non-negative integers"
            )));
        };
        let text = seg
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::params(format!("segments[{i}].text must be a string")))?;
        let id = seg.get("id").and_then(|v| match v {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
        if id.as_ref().is_some_and(|s| s.len() > 128) {
            return Err(RpcError::params(format!("segments[{i}].id is too long")));
        }
        out.push(PushedSegment {
            id,
            start_ms,
            end_ms: end_ms.max(start_ms),
            speaker: seg
                .get("speaker")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            text: text.to_string(),
            is_final: seg.get("isFinal").and_then(Value::as_bool).unwrap_or(true),
        });
    }
    Ok((stream, out))
}

/// `ui.status`: a short line Parley shows under the extension's name. Either a
/// plain string or `{ "zh-TW", "en" }`; `state` is "ok" | "busy" | "error".
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiStatus {
    pub text: Value,
    pub state: String,
}

pub fn parse_status(params: &Value) -> Result<UiStatus, RpcError> {
    let text = params.get("text").cloned().unwrap_or(Value::Null);
    let ok_len = |s: &str| s.chars().count() <= 120;
    match &text {
        Value::Null => {}
        Value::String(s) if ok_len(s) => {}
        Value::Object(o)
            if o.values().all(|v| v.as_str().is_some_and(ok_len))
                && o.keys().all(|k| k == "zh-TW" || k == "en") => {}
        _ => {
            return Err(RpcError::params(
                "text must be a string or { \"zh-TW\", \"en\" } of at most 120 characters (null clears it)",
            ))
        }
    }
    let state = params
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("ok")
        .to_string();
    if !["ok", "busy", "error"].contains(&state.as_str()) {
        return Err(RpcError::params("state must be ok, busy or error"));
    }
    Ok(UiStatus { text, state })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(scopes: &[&str]) -> Manifest {
        Manifest::parse(
            json!({
                "id": "demo",
                "name": { "zh-TW": "示範", "en": "Demo" },
                "scopes": scopes,
                "hosts": { "desktop": { "command": "run", "platforms": ["macos", "windows", "linux"] } }
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap()
    }

    #[test]
    fn lines_are_classified() {
        assert!(matches!(
            parse_line(r#"{"jsonrpc":"2.0","id":7,"method":"live.attach","params":{}}"#),
            Incoming::Request { method, .. } if method == "live.attach"
        ));
        assert!(matches!(
            parse_line(r#"{"jsonrpc":"2.0","method":"live.push","params":{}}"#),
            Incoming::Notification { method, .. } if method == "live.push"
        ));
        assert!(matches!(
            parse_line(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
            Incoming::Response { .. }
        ));
        match parse_line("not json") {
            Incoming::Invalid { error, .. } => assert_eq!(error.code, code::PARSE_ERROR),
            other => panic!("{other:?}"),
        }
        match parse_line(r#"{"id":3,"method":"x"}"#) {
            Incoming::Invalid { id, error } => {
                assert_eq!(id, json!(3));
                assert_eq!(error.code, code::INVALID_REQUEST);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_event_notification_matches_the_cloud_body() {
        let line = event("meeting.started", json!({ "meetingId": "m" }));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["method"], "event");
        assert_eq!(v["params"], json!({ "type": "meeting.started", "data": { "meetingId": "m" } }));
        assert!(v.get("id").is_none());
    }

    #[test]
    fn every_call_is_gated_on_its_declared_scope() {
        let none = manifest(&[]);
        assert_eq!(
            authorize(&none, "recordings.import").unwrap_err().code,
            code::SCOPE_NOT_GRANTED
        );
        assert_eq!(authorize(&none, "live.push").unwrap_err().code, code::SCOPE_NOT_GRANTED);
        assert!(authorize(&none, "ui.status").is_ok());
        assert_eq!(authorize(&none, "fs.read").unwrap_err().code, code::METHOD_NOT_FOUND);

        let all = manifest(&["recordings:import", "live:source"]);
        for m in ["recordings.import", "live.attach", "live.push", "live.detach"] {
            assert!(authorize(&all, m).is_ok(), "{m}");
        }
    }

    #[test]
    fn imports_need_segments() {
        assert!(validate_import(&json!({ "title": "x" })).is_err());
        assert!(validate_import(&json!({ "segments": [] })).is_err());
        assert!(validate_import(&json!({
            "segments": [{ "startMs": 5, "endMs": 1, "text": "x" }]
        }))
        .is_err());
        assert!(validate_import(&json!({
            "segments": [{ "startMs": 0, "endMs": 1, "text": "x", "speaker": 3 }]
        }))
        .is_err());
        assert!(validate_import(&json!({
            "startedAt": "yesterday",
            "segments": [{ "startMs": 0, "endMs": 1, "text": "x" }]
        }))
        .is_err());
        // The spec's example body.
        assert!(validate_import(&json!({
            "externalId": "bot_8f2c", "title": "Weekly sync",
            "startedAt": "2026-12-09T06:00:00Z", "durationMs": 2712000,
            "platform": "google_meet", "meetingUrl": "https://meet.google.com/abc-defg-hij",
            "draftId": null, "folderId": null, "orgId": null,
            "participants": [{ "name": "Jack", "email": "j@example.com" }],
            "segments": [{ "startMs": 0, "endMs": 4200, "speaker": "Jack", "text": "hi" }],
            "audio": { "upload": true }
        }))
        .is_ok());
    }

    #[test]
    fn attach_and_push_params() {
        let a = parse_attach(&json!({ "meetingId": "m1", "kind": "transcript", "label": " Meet " }))
            .unwrap();
        assert_eq!(a.kind, StreamKind::Transcript);
        assert_eq!(a.label, "Meet");
        assert!(parse_attach(&json!({ "kind": "video", "label": "x" })).is_err());
        assert!(parse_attach(&json!({ "kind": "audio", "label": "" })).is_err());

        let (s, segs) = parse_push(&json!({ "streamId": "s_1", "segments": [
            { "startMs": 61200, "endMs": 64900, "speaker": "Alex Chen", "text": "hello", "isFinal": true },
            { "id": 9, "startMs": 65000, "endMs": 64000, "text": "par", "isFinal": false }
        ] }))
        .unwrap();
        assert_eq!(s, "s_1");
        assert_eq!(segs[0].speaker.as_deref(), Some("Alex Chen"));
        assert!(segs[0].is_final);
        assert_eq!(segs[1].id.as_deref(), Some("9"));
        assert_eq!(segs[1].end_ms, 65000, "end is clamped to start");
        assert!(!segs[1].is_final);
        assert!(parse_push(&json!({ "segments": [] })).is_err());
    }

    #[test]
    fn status_lines() {
        assert_eq!(parse_status(&json!({ "text": "Bot joined" })).unwrap().state, "ok");
        assert!(parse_status(&json!({ "text": { "zh-TW": "已加入", "en": "Joined" }, "state": "busy" })).is_ok());
        assert!(parse_status(&json!({ "text": { "fr": "x" } })).is_err());
        assert!(parse_status(&json!({ "text": "x", "state": "angry" })).is_err());
        assert!(parse_status(&json!({ "text": "x".repeat(121) })).is_err());
        assert!(parse_status(&json!({ "text": null })).is_ok());
    }
}
