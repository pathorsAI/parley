//! Keeps the start cue out of the dictation.
//!
//! The start cue (`commands::cue`) plays the moment the key goes down, and the
//! microphone opens about 100 ms later — while the 220 ms "bloop" is still
//! sounding. On a laptop's own speakers and microphone the rest of it is
//! recorded as the first thing the recognizer hears, and it hears it as a
//! syllable: the opening words of a dictation came back wrong.
//!
//! So while the cue is audibly playing, the captured audio is replaced with
//! silence. Only then: the window starts when the sound actually started (on
//! macOS it is played from the main thread, which can be late) and lasts the
//! cue's length plus a short decay. A cue that started late, well after the
//! press, is left alone: by then the user may already be talking, and cutting
//! their first syllable would be worse than the chime under it. Either way the
//! dictation logs how its opening went — the cue's offset from the mic opening
//! and the level of the first half second — so the effect can be checked
//! against real dictations. Levels only, never the audio.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

/// How long the start cue sounds (`sounds/cue-start.wav` is 220 ms), plus
/// output latency and the room's decay.
pub(crate) const CUE_AUDIBLE: Duration = Duration::from_millis(270);
/// A cue that started later than this after the start command is not muted
/// (see the module docs).
const LATE_CUE: Duration = Duration::from_millis(180);
/// How much of the opening is measured for the log.
const PROFILE_SPAN: Duration = Duration::from_millis(500);
const PROFILE_WINDOW: Duration = Duration::from_millis(50);

/// When the start cue last began playing.
static START_CUE_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// The start cue began playing now (`commands::cue`).
pub(crate) fn note_start_cue() {
    *START_CUE_AT.lock().unwrap() = Some(Instant::now());
}

fn start_cue_at() -> Option<Instant> {
    *START_CUE_AT.lock().unwrap()
}

/// What to do with audio captured at `at`, for a dictation whose start command
/// arrived at `pressed`, given when the cue began (if it has yet).
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Verdict {
    Keep,
    Mute,
}

pub(crate) fn verdict(pressed: Instant, cue_at: Option<Instant>, at: Instant) -> Verdict {
    let Some(cue) = cue_at else {
        return Verdict::Keep;
    };
    // A cue from an earlier dictation, or one that came too late to mute.
    // `checked_duration_since` is None when the cue came before the press.
    let early_slack = Duration::from_millis(300);
    let before_press = pressed.checked_duration_since(cue).unwrap_or_default();
    if before_press > early_slack {
        return Verdict::Keep;
    }
    if cue.checked_duration_since(pressed).unwrap_or_default() > LATE_CUE {
        return Verdict::Keep;
    }
    if at >= cue && at < cue + CUE_AUDIBLE {
        Verdict::Mute
    } else {
        Verdict::Keep
    }
}

/// Peak level of a chunk in dBFS (−90 floor).
fn peak_db(chunk: &[i16]) -> i32 {
    let peak = chunk.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0);
    if peak == 0 {
        return -90;
    }
    (20.0 * (peak as f32 / 32767.0).log10()).round().max(-90.0) as i32
}

/// Interpose the guard between a dictation's capture and its session. Returns
/// the receiver the session should read. `pressed` is when the start command
/// arrived. The guard is a pass-through once the opening is over.
pub(crate) fn guard(
    mut rx: UnboundedReceiver<Vec<i16>>,
    pressed: Instant,
) -> UnboundedReceiver<Vec<i16>> {
    let (tx, out) = unbounded_channel();
    tauri::async_runtime::spawn(async move {
        let mut first_at: Option<Instant> = None;
        let mut muted_ms: u64 = 0;
        let mut profile: Vec<i32> = Vec::new();
        let mut window_peak = -90;
        let mut window_end: Option<Instant> = None;
        let mut logged = false;
        while let Some(mut chunk) = rx.recv().await {
            let now = Instant::now();
            let first = *first_at.get_or_insert(now);
            let cue = start_cue_at();
            if now.duration_since(first) < PROFILE_SPAN + CUE_AUDIBLE {
                // Measured before muting: the log shows what the mic heard.
                let end = *window_end.get_or_insert(first + PROFILE_WINDOW);
                if now >= end {
                    profile.push(window_peak);
                    window_peak = -90;
                    window_end = Some(end + PROFILE_WINDOW);
                }
                window_peak = window_peak.max(peak_db(&chunk));
                if verdict(pressed, cue, now) == Verdict::Mute {
                    muted_ms += chunk.len() as u64 * 1000 / crate::audio::TARGET_SAMPLE_RATE as u64;
                    chunk.iter_mut().for_each(|s| *s = 0);
                }
            } else if !logged {
                logged = true;
                let ms = |a: Instant, b: Instant| -> i64 {
                    if a >= b {
                        a.duration_since(b).as_millis() as i64
                    } else {
                        -(b.duration_since(a).as_millis() as i64)
                    }
                };
                let cue_vs_mic = cue.map(|c| ms(c, first));
                log::info!(
                    "voice-typing: opening micMs={} cueVsMicMs={:?} mutedMs={muted_ms} peaksDb50ms={:?}",
                    first.duration_since(pressed).as_millis(),
                    cue_vs_mic,
                    profile.iter().take(10).collect::<Vec<_>>(),
                );
            }
            if tx.send(chunk).is_err() {
                break;
            }
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn mutes_only_while_an_on_time_cue_sounds() {
        let pressed = Instant::now();
        let cue = Some(pressed + ms(20));
        assert_eq!(verdict(pressed, cue, pressed + ms(10)), Verdict::Keep);
        assert_eq!(verdict(pressed, cue, pressed + ms(120)), Verdict::Mute);
        assert_eq!(verdict(pressed, cue, pressed + ms(280)), Verdict::Mute);
        assert_eq!(verdict(pressed, cue, pressed + ms(300)), Verdict::Keep);
    }

    #[test]
    fn a_cue_played_just_before_the_start_command_still_counts() {
        // The cue's IPC can land a little ahead of the start command.
        let cue_at = Instant::now();
        let pressed = cue_at + ms(15);
        assert_eq!(verdict(pressed, Some(cue_at), cue_at + ms(150)), Verdict::Mute);
    }

    #[test]
    fn a_late_cue_is_never_muted_over_speech() {
        let pressed = Instant::now();
        let cue = Some(pressed + ms(400));
        assert_eq!(verdict(pressed, cue, pressed + ms(450)), Verdict::Keep);
    }

    #[test]
    fn an_old_cue_or_none_mutes_nothing() {
        let old = Instant::now();
        let pressed = old + ms(5_000);
        assert_eq!(verdict(pressed, Some(old), pressed + ms(100)), Verdict::Keep);
        assert_eq!(verdict(pressed, None, pressed + ms(100)), Verdict::Keep);
    }

    #[test]
    fn peak_db_floors_silence() {
        assert_eq!(peak_db(&[0, 0]), -90);
        assert_eq!(peak_db(&[32767]), 0);
        assert_eq!(peak_db(&[3277]), -20);
    }
}
