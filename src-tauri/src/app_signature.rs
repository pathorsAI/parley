//! Parley app request signature, protocol v1.
//!
//! Every request to the hosted Parley cloud carries
//! `X-Parley-Signature: v1;k=<kid>;t=<ts>;s=<mac>`, an HMAC-SHA256 made with a
//! key that only the official release builds carry, so the cloud can tell its
//! own apps from a script that copied a session token. The MAC covers
//! `parley-app-sig-v1\n<ts>\n<METHOD>\n<path>\n<sha256-hex(token)>`; the body
//! and the query string are not signed.
//!
//! Honest limits: a key shipped inside a binary can be extracted by anyone who
//! disassembles the app. This raises the cost from "copy a bearer token" to
//! "reverse the binary" and makes a leaked key revocable per platform. It is
//! not attestation.
//!
//! The key comes from the build environment (`PARLEY_APP_SIGNING_KEY`,
//! `PARLEY_APP_SIGNING_KID`), read by build.rs, which stores it XORed with a
//! random pad (see `emit_app_signing_key`). A build without it — any fork,
//! every pull-request CI job, local development — signs nothing and sends
//! requests exactly as before.
//!
//! Only URLs on the Parley cloud origin are ever signed: [`sign`] refuses any
//! other host, so neither a bring-your-own-key request nor a compromised
//! webview (through the `cloud_signature` command) can get a signature for
//! somewhere else.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use reqwest::Url;
use ring::{digest, hmac};

// MASKED_KEY, KEY_PAD (equal length, empty without a key) and KID.
include!(concat!(env!("OUT_DIR"), "/app_signing_key.rs"));

/// The request header that carries the signature.
pub const HEADER: &str = "X-Parley-Signature";

/// The `error` the cloud answers (403) when a signature is valid but its time
/// is outside the window; the body also carries `serverTime`.
pub const SKEW_ERROR: &str = "app_signature_skew";

/// The cloud origin when the build does not name one. Must match `CLOUD_URL`
/// in src/lib/cloud/client.ts.
const DEFAULT_CLOUD_URL: &str = "https://api.parley.tw";

/// The cloud base URL this build talks to. Mirrors `CLOUD_URL` in
/// src/lib/cloud/client.ts, which Vite reads from the same
/// `VITE_PARLEY_CLOUD_URL` at build time (`tauri build` runs Vite and Cargo in
/// one environment), so Rust and the webview agree on the one origin that may
/// be signed.
fn compiled_cloud_url() -> &'static str {
    match option_env!("VITE_PARLEY_CLOUD_URL") {
        Some(url) if !url.trim().is_empty() => url.trim(),
        _ => DEFAULT_CLOUD_URL,
    }
}

/// `scheme://host:port` with WebSocket schemes folded onto their HTTP
/// counterparts, so `wss://api.parley.tw/stt/v2/stream` is on the same origin
/// as `https://api.parley.tw`.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Origin {
    scheme: &'static str,
    host: String,
    port: u16,
}

impl Origin {
    fn of(url: &Url) -> Option<Self> {
        let scheme = match url.scheme() {
            "https" | "wss" => "https",
            "http" | "ws" => "http",
            _ => return None,
        };
        let host = url.host_str()?.to_ascii_lowercase();
        let port = url.port_or_known_default()?;
        Some(Self { scheme, host, port })
    }
}

struct Key {
    secret: Vec<u8>,
    kid: String,
}

/// A key (or none), the one origin it may sign for, and the clock offset the
/// cloud has told us about.
pub struct Signer {
    key: Option<Key>,
    origin: Option<Origin>,
    /// Seconds to add to the local clock (`serverTime − localNow`).
    offset: AtomicI64,
}

impl Signer {
    /// A signer for `cloud_url`'s origin. No key, an empty key or an empty
    /// kid → a signer that never signs.
    pub fn new(key: Option<(Vec<u8>, String)>, cloud_url: &str) -> Self {
        let key = key
            .filter(|(secret, kid)| !secret.is_empty() && !kid.is_empty())
            .map(|(secret, kid)| Key { secret, kid });
        let origin = Url::parse(cloud_url).ok().as_ref().and_then(Origin::of);
        Self {
            key,
            origin,
            offset: AtomicI64::new(0),
        }
    }

    /// Whether `url` is on this signer's cloud origin.
    pub fn is_cloud_url(&self, url: &str) -> bool {
        self.cloud_path(url).is_some()
    }

    /// The wire path of `url` when it is on the cloud origin.
    fn cloud_path(&self, url: &str) -> Option<String> {
        let parsed = Url::parse(url).ok()?;
        let origin = Origin::of(&parsed)?;
        (Some(&origin) == self.origin.as_ref()).then(|| parsed.path().to_string())
    }

    /// The header value for `method url` with bearer `token` (empty when the
    /// request has no `Authorization`), or None without a key or for a URL
    /// that is not on the cloud origin.
    pub fn sign(&self, method: &str, url: &str, token: &str) -> Option<String> {
        let key = self.key.as_ref()?;
        let path = self.cloud_path(url)?;
        let ts = unix_now() + self.offset.load(Ordering::Relaxed);
        Some(sign_at(&key.secret, &key.kid, ts, method, &path, token))
    }

    /// Remember the cloud's clock (`serverTime` of a skew refusal), so later
    /// signatures use `localNow + offset`.
    pub fn note_server_time(&self, server_unix_secs: i64) {
        self.offset
            .store(server_unix_secs - unix_now(), Ordering::Relaxed);
    }

    #[cfg(test)]
    fn offset(&self) -> i64 {
        self.offset.load(Ordering::Relaxed)
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn sha256_hex(text: &str) -> String {
    use std::fmt::Write as _;
    let hash = digest::digest(&digest::SHA256, text.as_bytes());
    hash.as_ref()
        .iter()
        .fold(String::with_capacity(64), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

/// The full `X-Parley-Signature` value for one request, given everything that
/// goes into it. `path` is the wire path (percent-encoding untouched, no query);
/// `token` is the bearer token, or empty for an anonymous request.
pub fn sign_at(key: &[u8], kid: &str, ts: i64, method: &str, path: &str, token: &str) -> String {
    let token_hash = if token.is_empty() {
        String::new()
    } else {
        sha256_hex(token)
    };
    let message = format!(
        "parley-app-sig-v1\n{ts}\n{}\n{path}\n{token_hash}",
        method.to_ascii_uppercase()
    );
    let mac = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), message.as_bytes());
    let mac = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.as_ref());
    format!("v1;k={kid};t={ts};s={mac}")
}

/// The key built into this binary, recombined from its two masked halves.
/// `black_box` keeps the optimizer from folding the XOR at compile time and
/// writing the plain key into the binary after all.
fn compiled_key() -> Option<(Vec<u8>, String)> {
    let pad = std::hint::black_box(KEY_PAD);
    if MASKED_KEY.is_empty() || MASKED_KEY.len() != pad.len() || KID.is_empty() {
        return None;
    }
    let secret = MASKED_KEY.iter().zip(pad).map(|(m, p)| m ^ p).collect();
    Some((secret, KID.to_string()))
}

fn compiled() -> &'static Signer {
    static SIGNER: OnceLock<Signer> = OnceLock::new();
    SIGNER.get_or_init(|| Signer::new(compiled_key(), compiled_cloud_url()))
}

#[cfg(test)]
thread_local! {
    static TEST_SIGNER: std::cell::RefCell<Option<std::sync::Arc<Signer>>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `f` with the signer in effect: the build's, or in tests one installed
/// on this thread by [`test_override`].
fn with_active<R>(f: impl FnOnce(&Signer) -> R) -> R {
    #[cfg(test)]
    if let Some(signer) = TEST_SIGNER.with(|s| s.borrow().clone()) {
        return f(&signer);
    }
    f(compiled())
}

/// Install `signer` for this thread until the guard drops. `#[tokio::test]`
/// runs on one thread, so the adapters under test sign with it.
#[cfg(test)]
pub fn test_override(signer: Signer) -> TestOverride {
    TEST_SIGNER.with(|s| *s.borrow_mut() = Some(std::sync::Arc::new(signer)));
    TestOverride
}

#[cfg(test)]
pub struct TestOverride;

#[cfg(test)]
impl Drop for TestOverride {
    fn drop(&mut self) {
        TEST_SIGNER.with(|s| *s.borrow_mut() = None);
    }
}

/// Sign `method url` for bearer `token` with the build's key; None without a
/// key or off the cloud origin.
pub fn sign(method: &str, url: &str, token: &str) -> Option<String> {
    with_active(|s| s.sign(method, url, token))
}

/// Whether `url` is on the Parley cloud origin of this build.
pub fn is_cloud_url(url: &str) -> bool {
    with_active(|s| s.is_cloud_url(url))
}

/// Record the cloud's clock from a skew refusal.
pub fn note_server_time(server_unix_secs: i64) {
    with_active(|s| s.note_server_time(server_unix_secs))
}

/// The `serverTime` of a `403 {"error":"app_signature_skew","serverTime":…}`,
/// or None for any other response.
pub fn skew_server_time(status: u16, body: &[u8]) -> Option<i64> {
    if status != 403 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(body).ok()?;
    if v.get("error")?.as_str()? != SKEW_ERROR {
        return None;
    }
    let t = v.get("serverTime")?.as_f64()?;
    (t.is_finite() && t > 0.0).then_some(t as i64)
}

/// Seen a refused handshake or request to `url`: when it is the cloud's skew
/// refusal, store the offset and say so (the caller may retry once).
pub fn observe_refusal(url: &str, status: u16, body: &[u8]) -> bool {
    if !is_cloud_url(url) {
        return false;
    }
    match skew_server_time(status, body) {
        Some(t) => {
            log::info!("app signature: clock skew reported by the cloud; adjusting");
            note_server_time(t);
            true
        }
        None => false,
    }
}

/// `builder` with a fresh signature for `method url` when there is one.
pub fn signed(
    builder: reqwest::RequestBuilder,
    method: &str,
    url: &str,
    token: &str,
) -> reqwest::RequestBuilder {
    match sign(method, url, token) {
        Some(sig) => builder.header(HEADER, sig),
        None => builder,
    }
}

/// Send the request `build` makes (called once per attempt) with a fresh
/// signature. On the cloud's skew refusal, store the offset and send once
/// more, re-signed; any other answer, a 403 included, is returned as it came.
pub async fn send_signed(
    method: &str,
    url: &str,
    token: &str,
    build: impl Fn() -> reqwest::RequestBuilder,
) -> reqwest::Result<reqwest::Response> {
    let Some(sig) = sign(method, url, token) else {
        return build().send().await;
    };
    let resp = build().header(HEADER, sig).send().await?;
    if resp.status().as_u16() != 403 {
        return Ok(resp);
    }
    // Reading the body consumes the response: rebuild it when it is not the
    // skew refusal, so the caller sees exactly what the server answered.
    let status = resp.status();
    let version = resp.version();
    let headers = resp.headers().clone();
    let body = resp.bytes().await?;
    if observe_refusal(url, status.as_u16(), &body) {
        return signed(build(), method, url, token).send().await;
    }
    let mut rebuilt = tokio_tungstenite::tungstenite::http::Response::new(body);
    *rebuilt.status_mut() = status;
    *rebuilt.version_mut() = version;
    *rebuilt.headers_mut() = headers;
    Ok(reqwest::Response::from(rebuilt))
}

/// `cloud_signature`: the signature header value for a webview request, or
/// None (no key in this build, or `url` is not on the Parley cloud origin —
/// the webview must not be able to use this as a signing oracle for any other
/// host). `token` is the bearer token, absent for an anonymous request.
#[tauri::command]
pub fn cloud_signature(method: String, url: String, token: Option<String>) -> Option<String> {
    sign(&method, &url, token.as_deref().unwrap_or(""))
}

/// `cloud_note_server_time`: the webview saw a skew refusal; adopt its
/// `serverTime` (Unix seconds) for every later signature, Rust's included.
#[tauri::command]
pub fn cloud_note_server_time(server_time: f64) {
    if server_time.is_finite() && server_time > 0.0 {
        note_server_time(server_time as i64);
    }
}

/// The test key of the shared vectors (never a real key). Kept reversed in the
/// source so the test binary holds no plain copy of it: the release check
/// greps binaries built with this key for the key string and must find none.
#[cfg(test)]
pub fn test_key() -> Vec<u8> {
    let reversed = std::hint::black_box("rqponmlkjihgfedcba9876543210-esu-ton-od-yek-tset");
    reversed.bytes().rev().collect()
}

/// A signer with [`test_key`] (kid `desktop-test`) for `cloud_url`'s origin.
#[cfg(test)]
pub fn test_signer(cloud_url: &str) -> Signer {
    Signer::new(Some((test_key(), "desktop-test".into())), cloud_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The normative vectors (shared with the cloud, Android and iOS).
    const VECTORS: &[(i64, &str, &str, &str, &str, &str)] = &[
        (
            1766000000,
            "GET",
            "/me",
            "sess_abc123",
            "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
            "QiHGExv9QxjNKtHbxrRXQPVGoGqIHPHtELgyDhHdB10",
        ),
        (
            1766000000,
            "POST",
            "/v1/ai/report/chat/completions",
            "sess_abc123",
            "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
            "CXbn8Yfrki-TsAptaP8IjgkUWDjkQ9H8AZjS2zF_u14",
        ),
        (
            1766000123,
            "POST",
            "/feedback",
            "",
            "",
            "Ytj38qmdZYtpGirEi8HAwjIGbZ4n_Gwjci6aI29pFZI",
        ),
        (
            1766000000,
            "GET",
            "/stt/v2/stream",
            "sess_abc123",
            "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
            "V1dpO2bAI84LtDq-mS0h3f_pwF3X45tvddpNSAG9n9g",
        ),
        (
            1766000000,
            "PUT",
            "/recordings/rec-1%20a/audio",
            "sess_abc123",
            "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
            "P98eiC5eVFxcjh_L1bVPQcKFYeXPjv3vkSzI5p5cw_g",
        ),
    ];

    fn ts_of(header: &str) -> i64 {
        header
            .split(';')
            .find_map(|p| p.strip_prefix("t="))
            .unwrap()
            .parse()
            .unwrap()
    }

    #[test]
    fn matches_every_vector() {
        for (ts, method, path, token, token_hash, mac) in VECTORS {
            let expected_hash = if token.is_empty() {
                String::new()
            } else {
                sha256_hex(token)
            };
            assert_eq!(&expected_hash, token_hash, "{path}");
            assert_eq!(
                sign_at(test_key().as_slice(), "desktop-1", *ts, method, path, token),
                format!("v1;k=desktop-1;t={ts};s={mac}"),
                "{method} {path}"
            );
        }
    }

    #[test]
    fn method_is_upper_cased() {
        let (ts, _, path, token, _, mac) = VECTORS[0];
        assert_eq!(
            sign_at(test_key().as_slice(), "k", ts, "get", path, token),
            format!("v1;k=k;t={ts};s={mac}")
        );
    }

    #[test]
    fn signs_the_wire_path_of_a_cloud_url_without_its_query() {
        let s = test_signer("https://api.parley.tw");
        let header = s
            .sign(
                "PUT",
                "https://api.parley.tw/recordings/rec-1%20a/audio?x=1#f",
                "sess_abc123",
            )
            .unwrap();
        let ts = ts_of(&header);
        assert_eq!(
            header,
            sign_at(
                test_key().as_slice(),
                "desktop-test",
                ts,
                "PUT",
                "/recordings/rec-1%20a/audio",
                "sess_abc123"
            )
        );
        assert!((ts - unix_now()).abs() <= 2);
        // A WebSocket URL is on the same origin as its HTTPS base.
        assert!(s
            .sign(
                "GET",
                "wss://api.parley.tw/stt/v2/stream?client=macos%2F1",
                "t"
            )
            .is_some());
        // Explicit default port and host case do not change the origin.
        assert!(s.sign("GET", "https://API.parley.tw:443/me", "t").is_some());
    }

    #[test]
    fn refuses_every_other_origin() {
        let s = test_signer("https://api.parley.tw");
        for url in [
            "https://api.openai.com/v1/chat/completions",
            "https://api.parley.tw.evil.example/me",
            "https://evil.example/https://api.parley.tw/me",
            "http://api.parley.tw/me",
            "https://api.parley.tw:8443/me",
            "https://user@evil.example/me",
            "file:///etc/passwd",
            "not a url",
            "",
        ] {
            assert_eq!(s.sign("GET", url, "t"), None, "{url}");
            assert!(!s.is_cloud_url(url), "{url}");
        }
    }

    #[test]
    fn without_a_key_nothing_is_signed() {
        for key in [
            None,
            Some((Vec::new(), "desktop-1".to_string())),
            Some((test_key().as_slice().to_vec(), String::new())),
        ] {
            let s = Signer::new(key, "https://api.parley.tw");
            assert_eq!(s.sign("GET", "https://api.parley.tw/me", "t"), None);
            // Still knows its origin (used to gate skew handling).
            assert!(s.is_cloud_url("https://api.parley.tw/me"));
        }
    }

    #[test]
    fn the_server_clock_offset_is_applied_to_later_signatures() {
        let s = test_signer("https://api.parley.tw");
        let ahead = unix_now() + 3600;
        s.note_server_time(ahead);
        assert!((s.offset() - 3600).abs() <= 1);
        let ts = ts_of(&s.sign("GET", "https://api.parley.tw/me", "t").unwrap());
        assert!((ts - ahead).abs() <= 2);
        s.note_server_time(unix_now() - 50);
        let ts = ts_of(&s.sign("GET", "https://api.parley.tw/me", "t").unwrap());
        assert!((ts - (unix_now() - 50)).abs() <= 2);
    }

    #[test]
    fn only_the_skew_refusal_carries_a_server_time() {
        assert_eq!(
            skew_server_time(
                403,
                br#"{"error":"app_signature_skew","serverTime":1766000000}"#
            ),
            Some(1766000000)
        );
        assert_eq!(
            skew_server_time(401, br#"{"error":"app_signature_skew","serverTime":1}"#),
            None
        );
        assert_eq!(
            skew_server_time(403, br#"{"error":"app_signature_invalid"}"#),
            None
        );
        assert_eq!(
            skew_server_time(403, br#"{"error":"app_signature_skew","serverTime":"1"}"#),
            None
        );
        assert_eq!(
            skew_server_time(403, br#"{"error":"app_signature_skew"}"#),
            None
        );
        assert_eq!(skew_server_time(403, b"nope"), None);
    }

    #[test]
    fn a_skew_refusal_from_another_host_is_ignored() {
        let _guard = test_override(test_signer("https://api.parley.tw"));
        let body = format!(
            r#"{{"error":"app_signature_skew","serverTime":{}}}"#,
            unix_now() + 999
        );
        assert!(!observe_refusal(
            "https://api.deepgram.com/v1/listen",
            403,
            body.as_bytes()
        ));
        assert!(observe_refusal(
            "wss://api.parley.tw/stt/v2/stream",
            403,
            body.as_bytes()
        ));
        let ts = ts_of(&sign("GET", "https://api.parley.tw/me", "t").unwrap());
        assert!((ts - (unix_now() + 999)).abs() <= 2);
    }

    #[test]
    fn the_command_refuses_other_origins_and_accepts_the_cloud() {
        let _guard = test_override(test_signer("https://api.parley.tw"));
        assert_eq!(
            cloud_signature(
                "POST".into(),
                "https://api.groq.com/openai/v1/chat/completions".into(),
                Some("t".into())
            ),
            None
        );
        let header =
            cloud_signature("POST".into(), "https://api.parley.tw/feedback".into(), None).unwrap();
        let ts = ts_of(&header);
        assert_eq!(
            header,
            sign_at(
                test_key().as_slice(),
                "desktop-test",
                ts,
                "POST",
                "/feedback",
                ""
            )
        );
    }

    #[test]
    fn the_compiled_cloud_origin_defaults_to_the_hosted_cloud() {
        if option_env!("VITE_PARLEY_CLOUD_URL").is_none() {
            assert_eq!(compiled_cloud_url(), DEFAULT_CLOUD_URL);
        }
        assert!(compiled().is_cloud_url(&format!("{}/me", compiled_cloud_url())));
    }

    /// The build's own key: none unless the build environment provided one.
    /// Run with `PARLEY_APP_SIGNING_KEY=<the test key> PARLEY_APP_SIGNING_KID=desktop-test`
    /// to check the masked path end to end.
    #[test]
    fn the_compiled_key_follows_the_build_environment() {
        let me = format!("{}/me", compiled_cloud_url());
        if MASKED_KEY.is_empty() {
            assert!(compiled_key().is_none());
            assert_eq!(compiled().sign("GET", &me, "t"), None);
            return;
        }
        let (secret, kid) = compiled_key().expect("a key was built in");
        assert_eq!(secret.len(), MASKED_KEY.len());
        assert_ne!(secret.as_slice(), MASKED_KEY, "the key is stored masked");
        assert_eq!(kid, KID);
        let header = compiled().sign("GET", &me, "sess_abc123").unwrap();
        assert!(header.starts_with(&format!("v1;k={KID};t=")));
        if secret == test_key().as_slice() {
            let (ts, method, path, token, _, mac) = VECTORS[0];
            assert_eq!(
                sign_at(&secret, &kid, ts, method, path, token),
                format!("v1;k={kid};t={ts};s={mac}")
            );
        }
    }
}
