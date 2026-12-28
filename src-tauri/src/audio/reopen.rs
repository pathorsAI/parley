//! When to reopen a capture stream that died mid-meeting. Shared by the
//! Windows WASAPI loopback source (`system_windows`) and the microphone
//! ([`microphone`](super::microphone)) on every platform.
//! Pure timing logic with no device handles, so it is tested everywhere.

use std::time::Duration;

/// First retry delay after a failed open; doubles per consecutive failure.
const RETRY_BASE: Duration = Duration::from_millis(250);
/// Retry delay ceiling — a device that stays gone is polled at this pace.
const RETRY_MAX: Duration = Duration::from_secs(5);
/// A stream that survived this long counts as healthy: losing it afterwards is
/// a fresh incident (device switched, format changed), not part of a flapping
/// series, so the backoff starts over.
const STABLE_AFTER: Duration = Duration::from_secs(5);
/// Tell the user once the capture has been down this long in one stretch.
pub const WARN_AFTER: Duration = Duration::from_secs(3);

/// When to (re)open a capture stream.
///
/// A WASAPI stream dies for ordinary reasons mid-meeting: the endpoint is
/// unplugged (Bluetooth headset off), the user changes its format in Sound
/// settings, or the audio service restarts — all surface as
/// `AUDCLNT_E_DEVICE_INVALIDATED` on the stream. The first reopen is immediate
/// (the new default endpoint is usually ready); consecutive failures back off
/// exponentially up to [`RETRY_MAX`] so a machine with no output device at all
/// isn't hammered. Switching the default device is not a failure and goes
/// through [`ReopenPolicy::switched`], which never delays. The microphone
/// uses the same policy for an input device that disappears or errors out.
pub struct ReopenPolicy {
    failures: u32,
    retry_at: Duration,
    opened_at: Option<Duration>,
    /// Start of the current stretch without a working stream.
    down_since: Option<Duration>,
    warned: bool,
}

impl ReopenPolicy {
    pub fn new() -> Self {
        Self::starting_at(Duration::ZERO)
    }

    /// A policy for a capture that first becomes wanted at `now` (the Windows
    /// loopback's second endpoint, added mid-meeting): its first try is due
    /// at once and its outage clock starts then, not at the meeting's start.
    pub fn starting_at(now: Duration) -> Self {
        Self {
            failures: 0,
            retry_at: now,
            opened_at: None,
            down_since: Some(now),
            warned: false,
        }
    }

    /// Whether an open should be attempted now (only meaningful while closed).
    pub fn should_try(&self, now: Duration) -> bool {
        self.opened_at.is_none() && now >= self.retry_at
    }

    /// The stream opened at `now`.
    pub fn opened(&mut self, now: Duration) {
        self.opened_at = Some(now);
        self.down_since = None;
    }

    /// An open attempt failed at `now`; returns the delay until the next try.
    pub fn open_failed(&mut self, now: Duration) -> Duration {
        self.schedule(now)
    }

    /// A running stream died at `now` (device invalidated, driver error);
    /// returns the delay until the reopen attempt.
    pub fn lost(&mut self, now: Duration) -> Duration {
        if let Some(opened) = self.opened_at.take() {
            if now.saturating_sub(opened) >= STABLE_AFTER {
                self.failures = 0;
            }
        }
        self.down_since.get_or_insert(now);
        self.schedule(now)
    }

    /// The default render device changed under a running stream: close it and
    /// reopen on the new one right away, without touching the failure count.
    // Only the Windows loopback source follows a default-device switch.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub fn switched(&mut self, now: Duration) {
        self.opened_at = None;
        self.retry_at = now;
        self.down_since.get_or_insert(now);
    }

    /// True once per outage: the first time the capture has been down for
    /// [`WARN_AFTER`] in one stretch, and not again until
    /// [`Self::rearm_warning`].
    pub fn should_warn(&mut self, now: Duration) -> bool {
        match self.down_since {
            Some(since) if !self.warned && now.saturating_sub(since) >= WARN_AFTER => {
                self.warned = true;
                true
            }
            _ => false,
        }
    }

    /// The capture came back after [`Self::should_warn`] fired and the user was
    /// told it recovered: a later outage may warn again.
    pub fn rearm_warning(&mut self) {
        self.warned = false;
    }

    fn schedule(&mut self, now: Duration) -> Duration {
        let delay = if self.failures == 0 {
            Duration::ZERO
        } else {
            RETRY_BASE
                .saturating_mul(1u32 << (self.failures - 1).min(16))
                .min(RETRY_MAX)
        };
        self.failures = self.failures.saturating_add(1);
        self.retry_at = now + delay;
        delay
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn reopen_first_retry_is_immediate_then_backs_off_to_a_cap() {
        let mut r = ReopenPolicy::new();
        assert!(r.should_try(ms(0)));
        let delays: Vec<_> = (0..8).map(|_| r.open_failed(ms(0))).collect();
        assert_eq!(
            delays,
            vec![
                ms(0),
                ms(250),
                ms(500),
                ms(1_000),
                ms(2_000),
                ms(4_000),
                ms(5_000),
                ms(5_000)
            ]
        );
        assert!(!r.should_try(ms(4_999)));
        assert!(r.should_try(ms(5_000)));
    }

    #[test]
    fn reopen_does_not_retry_while_open() {
        let mut r = ReopenPolicy::new();
        r.opened(ms(0));
        assert!(!r.should_try(ms(10_000)));
    }

    #[test]
    fn reopen_resets_backoff_after_a_stable_stream() {
        let mut r = ReopenPolicy::new();
        r.open_failed(ms(0));
        r.open_failed(ms(0));
        r.open_failed(ms(0));
        r.opened(ms(1_000));
        // Healthy for a minute, then the headset is unplugged: immediate retry.
        assert_eq!(r.lost(ms(61_000)), ms(0));
        assert!(r.should_try(ms(61_000)));
    }

    #[test]
    fn reopen_keeps_backing_off_when_a_stream_flaps() {
        let mut r = ReopenPolicy::new();
        r.opened(ms(0));
        assert_eq!(r.lost(ms(100)), ms(0));
        r.opened(ms(100));
        // Died again within the stability window: this is the same incident.
        assert_eq!(r.lost(ms(200)), ms(250));
        r.opened(ms(450));
        assert_eq!(r.lost(ms(500)), ms(500));
    }

    #[test]
    fn default_device_switch_reopens_at_once_without_counting_a_failure() {
        let mut r = ReopenPolicy::new();
        r.open_failed(ms(0));
        r.open_failed(ms(0));
        r.opened(ms(300));
        r.switched(ms(400));
        assert!(r.should_try(ms(400)));
        r.opened(ms(410));
        // The switch did not add to the failure count: a flap right after it
        // continues the series where it was, not one step further.
        assert_eq!(r.lost(ms(500)), ms(500));
    }

    #[test]
    fn warns_once_after_a_long_outage_only() {
        let mut r = ReopenPolicy::new();
        // Never opened: down since the start.
        assert!(!r.should_warn(ms(2_999)));
        r.opened(ms(1_000));
        assert!(!r.should_warn(ms(10_000)));
        // A brief loss (switching devices) does not warn...
        r.switched(ms(20_000));
        assert!(!r.should_warn(ms(20_500)));
        r.opened(ms(20_500));
        // ...a lasting one does, exactly once.
        r.lost(ms(30_000));
        assert!(!r.should_warn(ms(32_000)));
        assert!(r.should_warn(ms(33_000)));
        assert!(!r.should_warn(ms(40_000)));
    }

    #[test]
    fn warns_when_the_first_open_never_succeeds() {
        let mut r = ReopenPolicy::new();
        r.open_failed(ms(0));
        assert!(r.should_warn(ms(3_000)));
    }

    #[test]
    fn a_capture_added_mid_meeting_counts_its_outage_from_then() {
        let mut r = ReopenPolicy::starting_at(ms(600_000));
        assert!(r.should_try(ms(600_000)));
        r.open_failed(ms(600_000));
        // Not "down since the meeting started": no warning for 3 s.
        assert!(!r.should_warn(ms(602_999)));
        assert!(r.should_warn(ms(603_000)));
    }

    #[test]
    fn rearmed_warning_fires_again_on_the_next_outage() {
        let mut r = ReopenPolicy::new();
        r.opened(ms(0));
        r.lost(ms(10_000));
        assert!(r.should_warn(ms(13_000)));
        r.opened(ms(14_000));
        r.rearm_warning();
        assert!(!r.should_warn(ms(20_000)));
        r.lost(ms(30_000));
        assert!(!r.should_warn(ms(32_000)));
        assert!(r.should_warn(ms(33_000)));
    }
}
