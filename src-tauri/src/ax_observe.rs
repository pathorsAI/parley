//! Watch the text field that voice typing just pasted into, and notice when the
//! user immediately fixes what the transcriber got wrong.
//!
//! The premise of the phrase dictionary is that a correction made seconds after
//! a dictation is a free, high-quality label: whatever the user retyped is what
//! they wanted the STT to produce. Catching it needs no keylogging — the
//! platform accessibility API (Accessibility on macOS, UI Automation on
//! Windows) can read the focused element's value, so we
//! snapshot it right after the paste and poll it for a minute. If the value
//! settles on something other than the snapshot while focus stays put, we emit
//! ONE `voicetyping://correction-candidate` and stop; the frontend diffs
//! baseline vs current against the inserted text and decides whether to offer
//! a phrase.
//!
//! Deliberately conservative — a false positive costs the user a dismissal, so
//! every ambiguous case (focus moved, value unreadable, absurdly long field,
//! a newer dictation started) ends the observation SILENTLY rather than guessing.
//!
//! Split in two: [`watch`] is the platform-neutral state machine (cadence,
//! settle-and-diff, stop conditions, payload); each platform module only reads
//! the field and reports what it saw as a [`watch::Tick`].

use tauri::AppHandle;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod watch;

#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod context;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use self::macos as imp;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use self::windows as imp;

/// Start watching the field voice typing just pasted `inserted_text` into.
///
/// Returns whether an observation was (or, on Windows, and on macOS for a
/// not-yet-accessible Electron app or one of Parley's own fields, is being)
/// armed: `false` when the platform accessibility layer is unavailable
/// (macOS: Accessibility not granted) or there is no app to watch. Returning `true` promises only that
/// we are watching — most observations legitimately end with no event,
/// because most dictations are not corrected, and a field that turns out to be
/// unreadable ends one quietly.
///
/// Non-blocking: the polling lives on a background thread, and a later call
/// supersedes an earlier one.
#[tauri::command]
pub fn observe_pasted_field(app: AppHandle, inserted_text: String) -> bool {
    imp::observe(app, inserted_text)
}

/// How long [`read_field_context`] waits for the platform read. The press
/// fires this alongside the mic and only awaits it once the dictation is
/// being polished, so this bounds a hung app, not the start.
const FIELD_CONTEXT_WAIT: std::time::Duration = std::time::Duration::from_millis(600);

/// The text just before the caret in the field a dictation is about to go
/// into, so the polish can match it (names already written, the language and
/// register of what it continues). At most `context::BEFORE_CHARS` chars.
///
/// `None` when it cannot be read — no Accessibility (macOS), a password
/// field, a field with no readable text, or a read slower than
/// [`FIELD_CONTEXT_WAIT`] — and the dictation is polished without it. The
/// text is never logged.
#[tauri::command]
pub async fn read_field_context() -> Option<String> {
    let read = tauri::async_runtime::spawn_blocking(imp::read_context);
    tokio::time::timeout(FIELD_CONTEXT_WAIT, read)
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod imp {
    use tauri::AppHandle;

    pub fn read_context() -> Option<String> {
        None
    }

    /// No field-reading accessibility layer is wired up on other platforms,
    /// so no correction is ever noticed there; the dictionary stays editable
    /// by hand.
    pub fn observe(_app: AppHandle, _inserted_text: String) -> bool {
        false
    }
}
