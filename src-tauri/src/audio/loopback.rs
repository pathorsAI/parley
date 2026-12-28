//! Platform-neutral pieces of the Windows WASAPI loopback source
//! ([`system_windows`](super::system_windows)): sample conversion, silence
//! padding, which render endpoints to capture and how to sum two of them (the
//! reopen policy is in [`reopen`](super::reopen), shared with the
//! microphone). They hold no Windows handles, so they are
//! compiled into every test build and exercised on macOS CI too — the capture
//! itself can only run on Windows.

use std::collections::VecDeque;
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
        Self::starting_at(rate, Duration::ZERO)
    }

    /// A padder for a stream that joins at `now` (a second endpoint captured
    /// mid-meeting): nothing before `now` is its to account for.
    pub fn starting_at(rate: u32, now: Duration) -> Self {
        Self {
            rate,
            covered: now,
            last_real: now,
            last_tick: now,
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

/// The two render-endpoint roles the far side can play on. Windows keeps a
/// default endpoint per role: media players and most apps render to the
/// *console* default, call apps (Teams, Zoom, softphones) to the
/// *communications* default. With a Bluetooth headset these are routinely two
/// endpoints of one headset — "Headphones (… Stereo)" and "Headset (…
/// Hands-Free)" — and a loopback of only the first records a silent call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Console,
    Communications,
}

/// Whether the default communications render endpoint needs a loopback of its
/// own next to the console one. Only when both endpoint IDs are known and
/// differ: the same endpoint under both roles (the common case) is captured
/// once, and when either ID could not be read the source stays on the console
/// endpoint alone — exactly what it did before it knew about roles — rather
/// than risk capturing one endpoint twice.
pub fn capture_communications_too(console_id: Option<&str>, comms_id: Option<&str>) -> bool {
    match (console_id, comms_id) {
        (Some(console), Some(comms)) => !console.eq_ignore_ascii_case(comms),
        _ => false,
    }
}

/// The outcome of finding the communications endpoint among cpal's devices.
#[derive(Debug, PartialEq, Eq)]
pub enum EndpointPick {
    /// Index of the one render device with the wanted name.
    Found(usize),
    /// No render device has that name (it went away since it was resolved).
    Missing,
    /// This many render devices share the name; opening any of them could
    /// capture the wrong endpoint.
    Ambiguous(usize),
    /// The console loopback is already on a device with this name, so the two
    /// cannot be told apart and a second stream could record it twice.
    SameNameAsConsole,
}

/// Pick the communications endpoint out of the render devices cpal lists.
/// cpal 0.15 exposes no endpoint ID, only the friendly name — the same
/// `PKEY_Device_FriendlyName` the endpoint was resolved with — so the match is
/// by name and must be unique. Anything less is refused rather than guessed: a
/// wrong guess would duplicate the console audio or record a third device.
pub fn pick_render_endpoint(
    render_names: &[String],
    wanted: &str,
    console_name: Option<&str>,
) -> EndpointPick {
    if console_name == Some(wanted) {
        return EndpointPick::SameNameAsConsole;
    }
    let mut hits = render_names
        .iter()
        .enumerate()
        .filter(|(_, name)| name.as_str() == wanted);
    match (hits.next(), hits.next()) {
        (None, _) => EndpointPick::Missing,
        (Some((index, _)), None) => EndpointPick::Found(index),
        (Some(_), Some(_)) => EndpointPick::Ambiguous(2 + hits.count()),
    }
}

/// How far one endpoint's samples may run ahead of the other's before the lead
/// is let through on its own. Above [`PAD_AFTER`] plus a supervisor tick and a
/// WASAPI packet — the longest an idle endpoint goes without samples before its
/// padder catches it up — so ordinary idling never trips it; what does is two
/// device clocks drifting apart while both render continuously (~0.1‰, so
/// minutes to tens of minutes).
pub const MIX_SKEW_LIMIT: Duration = Duration::from_millis(300);

/// Sums the console and communications loopbacks into the one "them" stream
/// the rest of the pipeline expects.
///
/// Each input is already continuous in wall-clock time — real audio, plus its
/// own [`SilencePadder`]'s zeros while its endpoint renders nothing — so the
/// two advance at the same pace and a sample-by-sample sum of their common
/// prefix keeps the result on the wall clock too. The lead one input builds up
/// is held (an endpoint that just went idle delivers nothing for
/// [`PAD_AFTER`], then its padder fills the gap at once) until it passes
/// [`MIX_SKEW_LIMIT`]; then the lead is emitted unmixed and the other input
/// simply continues from there. Every input sample is emitted exactly once —
/// nothing is dropped and nothing duplicated.
pub struct EndpointMix {
    console: VecDeque<i16>,
    comms: VecDeque<i16>,
    skew_limit: usize,
}

impl EndpointMix {
    pub fn new(rate: u32) -> Self {
        let skew_limit = (MIX_SKEW_LIMIT.as_millis() as u64 * rate as u64 / 1_000) as usize;
        Self {
            console: VecDeque::new(),
            comms: VecDeque::new(),
            skew_limit,
        }
    }

    pub fn push(&mut self, role: Role, samples: &[i16]) {
        match role {
            Role::Console => self.console.extend(samples),
            Role::Communications => self.comms.extend(samples),
        }
    }

    /// What can be emitted now: the summed common prefix, plus the lead of one
    /// input once it has passed [`MIX_SKEW_LIMIT`].
    pub fn take(&mut self) -> Vec<i16> {
        let mut out = self.sum_common_prefix();
        if self.console.len().max(self.comms.len()) > self.skew_limit {
            out.extend(self.drain_lead());
        }
        out
    }

    /// Everything still held, for when the second input goes away (the
    /// communications endpoint became the console one again, or the capture
    /// stops).
    pub fn flush(&mut self) -> Vec<i16> {
        let mut out = self.sum_common_prefix();
        out.extend(self.drain_lead());
        out
    }

    fn sum_common_prefix(&mut self) -> Vec<i16> {
        let n = self.console.len().min(self.comms.len());
        self.console
            .drain(..n)
            .zip(self.comms.drain(..n))
            .map(|(a, b)| (a as i32 + b as i32).clamp(i16::MIN as i32, i16::MAX as i32) as i16)
            .collect()
    }

    /// After [`Self::sum_common_prefix`] at most one input holds samples.
    fn drain_lead(&mut self) -> Vec<i16> {
        self.console.drain(..).chain(self.comms.drain(..)).collect()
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

    #[test]
    fn padder_joining_mid_meeting_accounts_only_from_its_start() {
        let mut p = SilencePadder::starting_at(16_000, ms(600_000));
        // Not a suspend, and nothing from before it joined is padded...
        assert_eq!(p.pad(ms(600_020)), 0);
        assert_eq!(p.pad(ms(600_140)), 0);
        // ...past the grace it covers exactly the time since it joined.
        assert_eq!(p.pad(ms(600_160)), 160 * 16);
        assert_eq!(p.pad(ms(600_180)), 20 * 16);
    }

    #[test]
    fn one_endpoint_under_both_roles_is_captured_once() {
        let id = "{0.0.0.00000000}.{6a0e6b1c-0000-4000-8000-000000000001}";
        assert!(!capture_communications_too(Some(id), Some(id)));
        // Endpoint IDs are GUID strings; their case carries no meaning.
        assert!(!capture_communications_too(Some(id), Some(&id.to_uppercase())));
    }

    #[test]
    fn a_separate_communications_endpoint_gets_its_own_capture() {
        let stereo = "{0.0.0.00000000}.{6a0e6b1c-0000-4000-8000-000000000001}";
        let hands_free = "{0.0.0.00000000}.{6a0e6b1c-0000-4000-8000-000000000002}";
        assert!(capture_communications_too(Some(stereo), Some(hands_free)));
    }

    #[test]
    fn an_unreadable_endpoint_id_falls_back_to_the_console_capture_alone() {
        let id = "{0.0.0.00000000}.{6a0e6b1c-0000-4000-8000-000000000001}";
        assert!(!capture_communications_too(None, Some(id)));
        assert!(!capture_communications_too(Some(id), None));
        assert!(!capture_communications_too(None, None));
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn picks_the_one_render_device_with_the_communications_name() {
        let render = names(&["Speakers (Realtek)", "Headphones (WH-1000XM4)", "Headset (WH-1000XM4 Hands-Free AG Audio)"]);
        assert_eq!(
            pick_render_endpoint(&render, "Headset (WH-1000XM4 Hands-Free AG Audio)", Some("Headphones (WH-1000XM4)")),
            EndpointPick::Found(2)
        );
    }

    #[test]
    fn refuses_a_missing_or_ambiguous_communications_device() {
        let render = names(&["Speakers (USB Audio)", "Speakers (USB Audio)", "Headphones (Jabra)"]);
        assert_eq!(
            pick_render_endpoint(&render, "Headset (Jabra Hands-Free)", Some("Headphones (Jabra)")),
            EndpointPick::Missing
        );
        assert_eq!(
            pick_render_endpoint(&render, "Speakers (USB Audio)", Some("Headphones (Jabra)")),
            EndpointPick::Ambiguous(2)
        );
    }

    #[test]
    fn refuses_a_communications_device_named_like_the_console_one() {
        // Two endpoints with one name: the console loopback may already be on
        // the device a name lookup would return, and recording it twice would
        // double the far side.
        let render = names(&["Speakers (USB Audio)", "Headphones (Jabra)"]);
        assert_eq!(
            pick_render_endpoint(&render, "Speakers (USB Audio)", Some("Speakers (USB Audio)")),
            EndpointPick::SameNameAsConsole
        );
    }

    #[test]
    fn mix_sums_aligned_endpoints_sample_by_sample_with_clipping() {
        let mut m = EndpointMix::new(16_000);
        m.push(Role::Console, &[100, -200, i16::MAX]);
        m.push(Role::Communications, &[1, 2, 10, 7]);
        assert_eq!(m.take(), vec![101, -198, i16::MAX]);
        // The extra sample waits for its counterpart instead of going out alone.
        assert_eq!(m.take(), Vec::<i16>::new());
        m.push(Role::Console, &[-30]);
        assert_eq!(m.take(), vec![-23]);
        m.push(Role::Console, &[i16::MIN]);
        m.push(Role::Communications, &[-1]);
        assert_eq!(m.take(), vec![i16::MIN]);
    }

    #[test]
    fn mix_holds_a_lead_up_to_the_skew_limit_then_lets_it_through_alone() {
        let mut m = EndpointMix::new(16_000);
        let limit = 300 * 16;
        m.push(Role::Communications, &vec![5; limit]);
        assert!(m.take().is_empty(), "a lead within the limit is held");
        m.push(Role::Communications, &[5]);
        assert_eq!(m.take(), vec![5; limit + 1]);
        // The other input then continues from where the output is.
        m.push(Role::Console, &[1, 1]);
        m.push(Role::Communications, &[5, 5]);
        assert_eq!(m.take(), vec![6, 6]);
    }

    #[test]
    fn mix_flush_emits_everything_held_exactly_once() {
        let mut m = EndpointMix::new(16_000);
        m.push(Role::Console, &[1, 1, 1]);
        m.push(Role::Communications, &[10]);
        assert_eq!(m.flush(), vec![11, 1, 1]);
        assert!(m.flush().is_empty());
    }

    /// Drive two endpoints through their padders into the mix the way the
    /// supervisor does, one 10 ms WASAPI packet per endpoint that is rendering
    /// and a pad + take every tick. Returns (output samples, sum of output values).
    fn simulate(
        console_plays: impl Fn(u64) -> bool,
        comms_plays: impl Fn(u64) -> bool,
        until_ms: u64,
    ) -> (usize, i64, i64) {
        let rate = 16_000;
        let mut console = SilencePadder::new(rate);
        let mut comms = SilencePadder::new(rate);
        let mut mix = EndpointMix::new(rate);
        let (mut len, mut sum, mut fed) = (0usize, 0i64, 0i64);
        for t in (10..=until_ms).step_by(10) {
            let now = ms(t);
            // Distinct values per endpoint so a lost or doubled sample shows
            // up in the sum.
            if console_plays(t) {
                console.on_audio(now);
                mix.push(Role::Console, &[1; 160]);
                fed += 160;
            }
            if comms_plays(t) {
                comms.on_audio(now);
                mix.push(Role::Communications, &[100; 160]);
                fed += 100 * 160;
            }
            mix.push(Role::Console, &vec![0; console.pad(now)]);
            mix.push(Role::Communications, &vec![0; comms.pad(now)]);
            let out = mix.take();
            len += out.len();
            sum += out.iter().map(|&s| s as i64).sum::<i64>();
        }
        let out = mix.flush();
        len += out.len();
        sum += out.iter().map(|&s| s as i64).sum::<i64>();
        (len, sum, fed)
    }

    #[test]
    fn a_call_on_the_communications_endpoint_stays_on_the_wall_clock() {
        // The console endpoint is idle the whole minute; the call plays on the
        // communications endpoint with pauses.
        let (len, sum, fed) = simulate(|_| false, |t| (t / 4_000) % 2 == 0, 60_000);
        assert_eq!(len, 60_000 * 16, "one minute of output for one minute of meeting");
        assert_eq!(sum, fed, "every call sample emitted exactly once");
    }

    #[test]
    fn both_endpoints_rendering_at_once_are_summed_not_appended() {
        // A notification on the console endpoint every few seconds while the
        // call plays on the communications one.
        let (len, sum, fed) = simulate(|t| (t % 3_000) < 400, |t| (t / 7_000) % 3 != 2, 60_000);
        assert_eq!(len, 60_000 * 16);
        assert_eq!(sum, fed);
    }
}
