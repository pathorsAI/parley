//! Platform-neutral pieces of the Windows WASAPI loopback source
//! ([`system_windows`](super::system_windows)): sample conversion and silence
//! padding (the reopen policy is in [`reopen`](super::reopen), shared with the
//! microphone). They hold no Windows handles, so they are
//! compiled into every test build and exercised on macOS CI too — the capture
//! itself can only run on Windows.

use std::time::Duration;

use cpal::{FromSample, Sample};

/// Downmix interleaved frames of any cpal sample type to mono `f32` in −1..1.
/// A trailing partial frame (never produced by WASAPI, but cheap to guard) is
/// dropped rather than read past.
pub fn downmix_to_mono<T>(data: &[T], channels: usize) -> Vec<f32>
where
    T: Sample,
    f32: FromSample<T>,
{
    let channels = channels.max(1);
    data.chunks_exact(channels)
        .map(|frame| frame.iter().map(|&s| f32::from_sample(s)).sum::<f32>() / channels as f32)
        .collect()
}

/// How long the loopback stream may deliver nothing before we start filling the
/// gap with silence. WASAPI hands over a packet every ~10 ms while anything is
/// rendering, so 150 ms of nothing means the render device has gone idle — not
/// a scheduling hiccup.
pub const PAD_AFTER: Duration = Duration::from_millis(150);

/// A gap this long between two consecutive [`SilencePadder::pad`] calls means
/// the capture thread was not running at all — the machine slept (the lid was
/// closed mid-meeting) or the process was frozen. The supervisor consults the
/// padder every 20 ms, so no scheduling hiccup comes close. `Instant` keeps
/// counting through a Windows suspend, so without this the first tick after
/// waking padded the whole night: an hour-long meeting saved as a 9-hour
/// recording, the last 8 hours silent and transcribed to nothing.
pub const SUSPEND_GAP: Duration = Duration::from_secs(2);

/// Keeps the "them" stream continuous in wall-clock time.
///
/// WASAPI loopback only produces packets while something is being rendered;
/// with nothing playing (the counterpart muted, a pause in the call) the
/// capture event is simply never signalled and no frames arrive at all. The
/// mixer survives a silent side (it bypasses one that stalls), but it then
/// re-gates the mic for a moment on every notification sound, the far-end
/// analyzer loses its time base, and a non-diarized "them" session would sit on
/// a socket with no audio. macOS never has this problem because a running
/// process tap keeps delivering (silent) frames, so the Windows source restores
/// the same contract: once real audio has been absent for [`PAD_AFTER`], zeros
/// are emitted to cover exactly the wall-clock time that passed.
///
/// Only time the capture was actually running is padded: a gap of
/// [`SUSPEND_GAP`] or more between ticks is skipped, not filled (the mic
/// delivered nothing for it either, so it was never part of the meeting).
///
/// Times are durations since the capture started, passed in by the caller so
/// the policy is testable without sleeping.
pub struct SilencePadder {
    rate: u32,
    /// Wall-clock point up to which the stream has been accounted for, by real
    /// audio or by padding.
    covered: Duration,
    /// When real audio last arrived.
    last_real: Duration,
    /// When [`Self::pad`] was last consulted — the suspend detector.
    last_tick: Duration,
}

impl SilencePadder {
    pub fn new(rate: u32) -> Self {
        Self {
            rate,
            covered: Duration::ZERO,
            last_real: Duration::ZERO,
            last_tick: Duration::ZERO,
        }
    }

    /// Real audio arrived at `now`. It is live capture, so it accounts for the
    /// stream up to `now` — this re-anchors padding and keeps device-clock vs.
    /// wall-clock drift from accumulating into one large burst of silence.
    pub fn on_audio(&mut self, now: Duration) {
        self.last_real = now;
        self.covered = self.covered.max(now);
    }

    /// Number of zero samples to emit at `now` (0 while real audio is flowing).
    pub fn pad(&mut self, now: Duration) -> usize {
        let since_tick = now.saturating_sub(self.last_tick);
        self.last_tick = self.last_tick.max(now);
        if since_tick >= SUSPEND_GAP {
            // The thread was asleep with the machine: account for the gap
            // without emitting it, and pad normally from here on.
            log::info!("[system] capture resumed after {since_tick:?} (system sleep?); not padding the gap");
            self.covered = self.covered.max(now);
            return 0;
        }
        if now.saturating_sub(self.last_real) < PAD_AFTER || now <= self.covered {
            return 0;
        }
        // Whole-sample boundaries on both ends, so repeated small pads never
        // lose or gain a sample to rounding.
        let n = self.samples_at(now) - self.samples_at(self.covered);
        self.covered = now;
        n as usize
    }

    fn samples_at(&self, t: Duration) -> u64 {
        (t.as_nanos() * self.rate as u128 / 1_000_000_000) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn downmix_averages_channels_of_float_frames() {
        let stereo = [1.0f32, 0.0, -0.5, -0.5, 0.25, 0.75];
        assert_eq!(downmix_to_mono(&stereo, 2), vec![0.5, -0.5, 0.5]);
    }

    #[test]
    fn downmix_converts_integer_formats_to_unit_range() {
        let pcm = [i16::MAX, i16::MAX, i16::MIN, i16::MIN, 0, 0];
        let mono = downmix_to_mono(&pcm, 2);
        assert!((mono[0] - 1.0).abs() < 1e-3, "{mono:?}");
        assert!((mono[1] + 1.0).abs() < 1e-3, "{mono:?}");
        assert_eq!(mono[2], 0.0);

        let pcm32 = [i32::MAX, 0];
        let mono = downmix_to_mono(&pcm32, 1);
        assert!((mono[0] - 1.0).abs() < 1e-3, "{mono:?}");
    }

    #[test]
    fn downmix_handles_surround_and_drops_partial_frames() {
        // 5.1 mix format: six channels, one of them carrying signal.
        let frame = [0.6f32, 0.0, 0.0, 0.0, 0.0, 0.0];
        let mono = downmix_to_mono(&frame, 6);
        assert_eq!(mono.len(), 1);
        assert!((mono[0] - 0.1).abs() < 1e-6, "{mono:?}");
        // A trailing half frame is ignored instead of read past.
        assert_eq!(downmix_to_mono(&[0.2f32, 0.2, 0.9], 2), vec![0.2]);
        // Zero channels is treated as mono rather than dividing by zero.
        assert_eq!(downmix_to_mono(&[0.3f32], 0), vec![0.3]);
    }

    #[test]
    fn padder_stays_quiet_while_audio_flows() {
        let mut p = SilencePadder::new(16_000);
        for t in (0..1_000).step_by(10) {
            p.on_audio(ms(t));
            assert_eq!(p.pad(ms(t + 5)), 0);
        }
    }

    #[test]
    fn padder_covers_an_idle_device_with_exact_wall_clock_silence() {
        let mut p = SilencePadder::new(16_000);
        // Nothing ever plays: no padding inside the grace period...
        assert_eq!(p.pad(ms(100)), 0);
        // ...then everything since the start, then each tick's increment.
        assert_eq!(p.pad(ms(200)), 3_200);
        assert_eq!(p.pad(ms(220)), 320);
        assert_eq!(p.pad(ms(220)), 0);
        // Over a long idle stretch, the total matches wall clock to the sample.
        let mut total = 3_200 + 320;
        let mut t = 220;
        while t < 60_000 {
            t += 7;
            total += p.pad(ms(t));
        }
        assert_eq!(total, (t * 16) as usize);
    }

    #[test]
    fn padder_resumes_after_real_audio_without_double_counting() {
        let mut p = SilencePadder::new(16_000);
        p.on_audio(ms(1_000));
        // Just after audio: no padding.
        assert_eq!(p.pad(ms(1_100)), 0);
        // Idle past the grace: pad from the last real packet, not from zero.
        assert_eq!(p.pad(ms(1_200)), 3_200);
        // Audio comes back; padding stops again.
        p.on_audio(ms(1_250));
        assert_eq!(p.pad(ms(1_300)), 0);
        // Late-arriving audio never rewinds what was already covered.
        p.on_audio(ms(1_240));
        assert_eq!(p.pad(ms(1_260)), 0);
    }

    #[test]
    fn padder_skips_a_system_sleep_instead_of_filling_it() {
        let mut p = SilencePadder::new(16_000);
        // An idle device padded tick by tick for a minute...
        let mut total = 0;
        let mut t = 0;
        while t < 60_000 {
            t += 20;
            total += p.pad(ms(t));
        }
        assert_eq!(total, 60_000 * 16);
        // ...then the lid is closed for eight hours: waking pads nothing...
        let woke = t + 8 * 3_600_000;
        assert_eq!(p.pad(ms(woke)), 0);
        // ...and the next tick pads only its own 20 ms.
        assert_eq!(p.pad(ms(woke + 20)), 320);
    }

    #[test]
    fn padder_skips_a_sleep_while_audio_was_playing() {
        let mut p = SilencePadder::new(16_000);
        for t in (0..1_000).step_by(20) {
            p.on_audio(ms(t));
            assert_eq!(p.pad(ms(t)), 0);
        }
        // Asleep mid-playback; on wake nothing renders, so no real audio.
        assert_eq!(p.pad(ms(3_600_000)), 0);
        assert_eq!(p.pad(ms(3_600_200)), 3_200);
    }

    #[test]
    fn padder_still_fills_a_slow_tick_below_the_suspend_gap() {
        let mut p = SilencePadder::new(16_000);
        assert_eq!(p.pad(ms(20)), 0);
        // A one-second stall is a busy machine, not a sleep: it is padded.
        assert_eq!(p.pad(ms(1_020)), 1_020 * 16);
    }
}
