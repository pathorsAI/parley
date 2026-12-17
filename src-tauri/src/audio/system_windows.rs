//! System-audio capture on Windows via WASAPI loopback of the default render
//! endpoints — the counterpart of the macOS process tap in `system_macos.rs`,
//! and the "them" source in a meeting.
//!
//! cpal 0.15's WASAPI host does the loopback part itself: opening an *input*
//! stream on an *output* device initializes the audio client with
//! `AUDCLNT_STREAMFLAGS_LOOPBACK` (cpal `host/wasapi/device.rs`,
//! `build_input_stream_raw_inner`). Two cpal details shape the code below:
//!
//! - A render device reports no input configs (`supported_input_configs` is
//!   empty and `default_input_config` errors), so the stream is built from the
//!   device's `default_output_config` — its shared-mode mix format, which
//!   loopback capture always accepts.
//! - Every stream error ends cpal's capture thread, including
//!   `AUDCLNT_E_DEVICE_INVALIDATED` (endpoint unplugged, format changed in
//!   Sound settings, audio service restarted). The error callback therefore
//!   marks the stream dead and the supervisor here reopens it under
//!   [`ReopenPolicy`].
//!
//! Windows keeps one default render endpoint per role, and call apps play to
//! the *communications* default while everything else plays to the *console*
//! default (the one cpal's `default_output_device` returns). Usually they are
//! the same endpoint. A Bluetooth headset is the everyday exception: it
//! exposes a "Stereo" and a "Hands-Free" endpoint, and Windows may make the
//! second the communications default — a loopback of the console endpoint
//! alone then records the whole far side of the call as silence. So:
//!
//! - Once a second the supervisor reads both defaults' endpoint IDs
//!   (`IMMDeviceEnumerator::GetDefaultAudioEndpoint`, `eConsole` and
//!   `eCommunications`). Equal IDs — the common case — mean one loopback, as
//!   before; nothing else is read.
//! - Different IDs add a second loopback on the communications endpoint,
//!   supervised the same way (its own reopen policy, death detection and
//!   default-change following) and summed with the console one by
//!   [`EndpointMix`] into the single stream the pipeline expects. cpal exposes
//!   no endpoint ID, so the endpoint is found among cpal's devices by its
//!   friendly name, and an ambiguous name is refused rather than guessed (see
//!   [`pick_render_endpoint`]).
//!
//! Two more Windows behaviours are handled on top:
//!
//! - Switching the default output device (plugging in a headset) does not
//!   invalidate the old endpoint; loopback would keep recording the device the
//!   call no longer plays on. The defaults are polled once a second and the
//!   streams follow them.
//! - Loopback delivers no packets at all while nothing is rendering. Each
//!   endpoint's gaps are filled with silence by its own [`SilencePadder`] so
//!   the stream is continuous in wall-clock time, as the macOS tap's is — and
//!   so two endpoints can be summed sample by sample.
//!
//! No OS consent is involved — WASAPI loopback needs none — so there is no
//! permission watchdog like the macOS one. The user-facing failures are "no
//! output device could be captured", reported once as
//! `system-audio-unavailable`, and "the call's device could not be captured",
//! reported once as `system-audio-call-device-unavailable`.
//!
//! Known limit: only the two *default* render endpoints are captured. A call
//! app pinned to a specific output device in its own settings (rather than
//! following "Default communication device") plays somewhere this source is
//! not listening, and audio a call app renders in exclusive mode bypasses the
//! engine that loopback taps.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SizedSample};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc::UnboundedSender;

use super::loopback::{
    capture_communications_too, downmix_to_mono, pick_render_endpoint, EndpointMix, EndpointPick,
    Role, SilencePadder,
};
use super::reopen::ReopenPolicy;
use super::resample::LinearResampler;
use super::{AudioSource, TARGET_SAMPLE_RATE};

use endpoints::DefaultEndpoints;

/// Supervisor wake-up when no audio arrives: bounds stop latency and the size
/// of each silence pad (20 ms = 320 samples at 16 kHz).
const TICK: Duration = Duration::from_millis(20);
/// How often the default render devices are re-read to follow a switch.
const DEVICE_POLL: Duration = Duration::from_secs(1);

/// Whether there is a default render device to loop back from. The Windows
/// answer to "may Parley capture system audio" — loopback needs no consent, so
/// having something to capture is the whole condition. Side-effect free.
pub fn default_render_device_present() -> bool {
    cpal::default_host().default_output_device().is_some()
}

fn default_render_device_name() -> Option<String> {
    cpal::default_host()
        .default_output_device()
        .and_then(|d| d.name().ok())
}

/// System-audio capture ("them"). Holds an [`AppHandle`] so the capture thread
/// can tell the frontend when no output device can be captured.
pub struct SystemAudio {
    pub app: AppHandle,
}

impl AudioSource for SystemAudio {
    /// Never fails up front: a missing or unopenable output device is retried
    /// for the whole meeting (a headset may be connected later) while the
    /// stream carries silence, and the UI is warned if the outage lasts.
    fn start(
        &self,
        tx: UnboundedSender<Vec<i16>>,
        running: Arc<AtomicBool>,
    ) -> Result<JoinHandle<()>> {
        let app = self.app.clone();
        let handle = std::thread::Builder::new()
            .name("parley-loopback".into())
            .spawn(move || supervise(tx, running, &app))?;
        Ok(handle)
    }
}

/// Captured 16 kHz mono PCM, tagged with the endpoint role it came from.
type Chunk = (Role, Vec<i16>);

/// A running loopback stream plus what the supervisor needs to watch it.
struct Opened {
    /// Held only to keep the capture alive; dropping it stops cpal's thread.
    _stream: cpal::Stream,
    device_name: String,
    /// Set by the error callback — the stream has stopped for good.
    dead: Arc<AtomicBool>,
}

/// The communications endpoint a second loopback is kept on.
#[derive(Clone, Debug, PartialEq, Eq)]
struct CommsTarget {
    /// Endpoint ID: how a change of the communications default is noticed.
    id: String,
    /// Friendly name: how the endpoint is found among cpal's devices.
    name: String,
}

/// One loopback endpoint and everything that keeps it alive and continuous.
struct Slot {
    role: Role,
    policy: ReopenPolicy,
    padder: SilencePadder,
    current: Option<Opened>,
    /// Inside an outage: later open failures log at debug, not warn.
    failing: bool,
}

impl Slot {
    /// The console endpoint's slot, wanted from the start of the meeting.
    fn console() -> Self {
        Self::with(Role::Console, ReopenPolicy::new(), SilencePadder::new(TARGET_SAMPLE_RATE))
    }

    /// The communications endpoint's slot, wanted from `now` on.
    fn communications(now: Duration) -> Self {
        Self::with(
            Role::Communications,
            ReopenPolicy::starting_at(now),
            SilencePadder::starting_at(TARGET_SAMPLE_RATE, now),
        )
    }

    fn with(role: Role, policy: ReopenPolicy, padder: SilencePadder) -> Self {
        Self {
            role,
            policy,
            padder,
            current: None,
            failing: false,
        }
    }

    /// Drop the stream if its error callback fired; `true` if it did.
    fn reap_dead(&mut self, now: Duration) -> bool {
        let dead = self
            .current
            .as_ref()
            .is_some_and(|opened| opened.dead.load(Ordering::SeqCst));
        if dead {
            self.current = None;
            let delay = self.policy.lost(now);
            log::warn!("[system] {:?} loopback stream lost; reopening in {delay:?}", self.role);
        }
        dead
    }

    /// Record the outcome of an open attempt.
    fn opened(&mut self, now: Duration, result: Result<Opened>) {
        match result {
            Ok(opened) => {
                self.policy.opened(now);
                self.current = Some(opened);
                self.failing = false;
            }
            Err(e) => {
                let delay = self.policy.open_failed(now);
                let role = self.role;
                // One line per outage, not one per retry.
                if self.failing {
                    log::debug!("[system] {role:?} loopback still unavailable ({e}); next in {delay:?}");
                } else {
                    log::warn!("[system] {role:?} loopback unavailable ({e}); retrying (next in {delay:?})");
                    self.failing = true;
                }
            }
        }
    }
}

/// Own the loopback streams for the meeting: open them, follow the default
/// devices, reopen them when they die, pad silence, sum two endpoints when the
/// call plays on its own one, and forward everything to `tx` until `running`
/// clears or the consumer goes away.
fn supervise(tx: UnboundedSender<Vec<i16>>, running: Arc<AtomicBool>, app: &AppHandle) {
    let mut sup = Supervisor::new(tx, app);
    while running.load(Ordering::Relaxed) {
        let now = sup.started.elapsed();
        sup.follow_roles(now);
        sup.watch_console(now);
        sup.reopen_if_due(now);
        sup.warn_if_down(now);
        if !sup.forward() {
            break;
        }
    }
    sup.finish();
}

/// The capture thread's state, split into one method per duty so each stays
/// readable on its own.
struct Supervisor<'a> {
    app: &'a AppHandle,
    tx: UnboundedSender<Vec<i16>>,
    started: Instant,
    /// Every stream generation of both endpoints sends into this one channel,
    /// so a reopen is invisible downstream.
    pcm_tx: mpsc::Sender<Chunk>,
    pcm_rx: mpsc::Receiver<Chunk>,
    /// The console default — what cpal calls the default output device, and
    /// the only endpoint captured while the two roles share one.
    console: Slot,
    /// The communications default, only while it is a different endpoint.
    comms: Option<(CommsTarget, Slot)>,
    /// Sums the two slots while `comms` is set; empty otherwise.
    mix: EndpointMix,
    /// Reads the per-role defaults. `None` if COM could not be set up for
    /// this thread, which leaves the console capture alone, as before roles.
    endpoints: Option<DefaultEndpoints>,
    next_poll: Duration,
    next_roles_poll: Duration,
}

impl<'a> Supervisor<'a> {
    fn new(tx: UnboundedSender<Vec<i16>>, app: &'a AppHandle) -> Self {
        let (pcm_tx, pcm_rx) = mpsc::channel::<Chunk>();
        let endpoints = DefaultEndpoints::new()
            .map_err(|e| {
                log::warn!("[system] cannot read the default endpoint per role ({e}); capturing the default output device only");
            })
            .ok();
        Self {
            app,
            tx,
            started: Instant::now(),
            pcm_tx,
            pcm_rx,
            console: Slot::console(),
            comms: None,
            mix: EndpointMix::new(TARGET_SAMPLE_RATE),
            endpoints,
            next_poll: Duration::ZERO,
            next_roles_poll: Duration::ZERO,
        }
    }

    /// Once a second, compare the console and communications defaults and add,
    /// move or retire the communications loopback to match.
    fn follow_roles(&mut self, now: Duration) {
        if now < self.next_roles_poll {
            return;
        }
        self.next_roles_poll = now + DEVICE_POLL;
        let Some(endpoints) = &self.endpoints else {
            return;
        };
        let console = endpoints.default_render(Role::Console);
        let comms = endpoints.default_render(Role::Communications);
        let separate = capture_communications_too(
            console.as_ref().map(|e| e.id.as_str()),
            comms.as_ref().map(|e| e.id.as_str()),
        );
        // The friendly name is read only when a second loopback is needed.
        let wanted = match comms {
            Some(endpoint) if separate => Some(CommsTarget {
                name: endpoint.friendly_name().unwrap_or_default(),
                id: endpoint.id,
            }),
            _ => None,
        };
        let current = self.comms.as_ref().map(|(target, _)| &target.id);
        if wanted.as_ref().map(|t| &t.id) == current {
            return;
        }
        match wanted {
            None => self.retire_comms(),
            Some(target) => match &mut self.comms {
                Some((old, slot)) => {
                    log::info!(
                        "[system] communications output changed ({:?} → {:?}); following it",
                        old.name,
                        target.name
                    );
                    slot.current = None;
                    slot.policy.switched(now);
                    *old = target;
                }
                None => {
                    log::info!(
                        "[system] call audio plays on its own output ({:?}); capturing it as well",
                        target.name
                    );
                    self.comms = Some((target, Slot::communications(now)));
                }
            },
        }
    }

    /// The communications default is the console one again (or unknown):
    /// stop its loopback and hand what the mix still holds downstream.
    fn retire_comms(&mut self) {
        if let Some((target, slot)) = self.comms.take() {
            log::info!(
                "[system] call audio back on the default output; no longer capturing {:?} separately",
                target.name
            );
            // Dropping the stream joins cpal's thread, so no chunk of it can
            // arrive after this; any still queued is discarded in `forward`.
            drop(slot);
            let rest = self.mix.flush();
            if !rest.is_empty() {
                let _ = self.tx.send(rest);
            }
        }
    }

    /// Drop the console stream if it died or the default device moved away;
    /// drop the communications stream if it died.
    fn watch_console(&mut self, now: Duration) {
        if let Some((_, slot)) = &mut self.comms {
            slot.reap_dead(now);
        }
        if self.console.current.is_none() || self.console.reap_dead(now) {
            return;
        }
        if now < self.next_poll {
            return;
        }
        self.next_poll = now + DEVICE_POLL;
        let Some(opened) = &self.console.current else {
            return;
        };
        let default = default_render_device_name();
        if default.as_deref() != Some(opened.device_name.as_str()) {
            log::info!(
                "[system] default output changed ({:?} → {:?}); following it",
                opened.device_name,
                default
            );
            self.console.current = None;
            self.console.policy.switched(now);
        }
    }

    /// Open a stream for each slot that has none and whose policy allows a try.
    fn reopen_if_due(&mut self, now: Duration) {
        if self.console.current.is_none() && self.console.policy.should_try(now) {
            let result = open_console(self.pcm_tx.clone());
            if result.is_ok() {
                self.next_poll = now + DEVICE_POLL;
            }
            self.console.opened(now, result);
        }
        let console_name = self
            .console
            .current
            .as_ref()
            .map(|opened| opened.device_name.clone());
        if let Some((target, slot)) = &mut self.comms {
            // The two polls are not in lockstep, so for up to a second after
            // the roles swap endpoints the console stream can land on the
            // device the communications stream still holds. Never record one
            // device twice: let go, and the next roles poll retargets it.
            let duplicate = slot.current.as_ref().is_some_and(|opened| {
                Some(opened.device_name.as_str()) == console_name.as_deref()
            });
            if duplicate {
                log::info!(
                    "[system] default output moved onto {:?}, the captured communications output; releasing it",
                    target.name
                );
                slot.current = None;
                slot.policy.switched(now);
            }
            if slot.current.is_none() && slot.policy.should_try(now) {
                let result = open_comms(target, console_name.as_deref(), self.pcm_tx.clone());
                slot.opened(now, result);
            }
        }
    }

    /// Tell the UI, once each, that the meeting has been mic-only for a while
    /// or that the call's own output could not be captured.
    fn warn_if_down(&mut self, now: Duration) {
        if self.console.policy.should_warn(now) {
            let comms_capturing = self
                .comms
                .as_ref()
                .is_some_and(|(_, slot)| slot.current.is_some());
            if comms_capturing {
                // The far side is still captured where the call plays; the
                // communications slot warns on its own if that goes too.
                log::warn!("[system] default output not captured for a while; capturing the call's output only");
            } else {
                log::warn!("[system] no output device captured for a while; meeting is mic-only");
                self.emit_warning(
                    "system-audio-unavailable",
                    "no output device could be captured (WASAPI loopback)".into(),
                );
            }
        }
        let Some((target, slot)) = &mut self.comms else {
            return;
        };
        if slot.policy.should_warn(now) {
            log::warn!(
                "[system] communications output {:?} not captured for a while; the call may be missing",
                target.name
            );
            let message = format!(
                "the communications output {:?} could not be captured (WASAPI loopback)",
                target.name
            );
            self.emit_warning("system-audio-call-device-unavailable", message);
        }
    }

    fn emit_warning(&self, code: &str, message: String) {
        let _ = self.app.emit(
            "meeting://warning",
            serde_json::json!({ "code": code, "message": message }),
        );
    }

    /// Wait up to one tick for captured audio, forward it, then pad any
    /// silence that is due. `false` once the consumer is gone.
    fn forward(&mut self) -> bool {
        // `pcm_tx` lives in `self`, so the channel cannot disconnect; a
        // timeout just means nothing was rendered this tick.
        if let Ok((role, chunk)) = self.pcm_rx.recv_timeout(TICK) {
            match (role, &mut self.comms) {
                // One endpoint: exactly the single-stream path.
                (Role::Console, None) => {
                    self.console.padder.on_audio(self.started.elapsed());
                    if self.tx.send(chunk).is_err() {
                        return false;
                    }
                }
                (Role::Console, Some(_)) => {
                    self.console.padder.on_audio(self.started.elapsed());
                    self.mix.push(Role::Console, &chunk);
                }
                (Role::Communications, Some((_, slot))) => {
                    slot.padder.on_audio(self.started.elapsed());
                    self.mix.push(Role::Communications, &chunk);
                }
                // Queued by a communications stream that has since been
                // retired; its endpoint is no longer part of the far side.
                (Role::Communications, None) => {}
            }
        }
        let now = self.started.elapsed();
        let pad = self.console.padder.pad(now);
        let Some((_, slot)) = &mut self.comms else {
            return pad == 0 || self.tx.send(vec![0; pad]).is_ok();
        };
        let comms_pad = slot.padder.pad(now);
        self.mix.push(Role::Console, &vec![0; pad]);
        self.mix.push(Role::Communications, &vec![0; comms_pad]);
        let out = self.mix.take();
        out.is_empty() || self.tx.send(out).is_ok()
    }

    /// Stop both streams (dropping one stops cpal's capture thread and
    /// releases the device) and pass on what the mix still holds.
    fn finish(mut self) {
        drop(self.console.current.take());
        self.retire_comms();
    }
}

/// Open a loopback stream on the current default (console) render device.
fn open_console(pcm: mpsc::Sender<Chunk>) -> Result<Opened> {
    let device = cpal::default_host()
        .default_output_device()
        .ok_or_else(|| anyhow!("no default output device"))?;
    open_on(device, Role::Console, pcm)
}

/// Open a loopback stream on the communications endpoint, found among cpal's
/// devices by its friendly name.
fn open_comms(
    target: &CommsTarget,
    console_name: Option<&str>,
    pcm: mpsc::Sender<Chunk>,
) -> Result<Opened> {
    if target.name.is_empty() {
        return Err(anyhow!("the communications endpoint has no readable name"));
    }
    // `devices()` lists capture endpoints too, and a Hands-Free headset's
    // microphone often carries the very same friendly name as its render
    // endpoint, so keep only devices with an output mix format (cpal answers
    // `default_output_config` for render endpoints only). Checking the name
    // first avoids activating an audio client on every endpoint.
    let mut candidates = Vec::new();
    for device in cpal::default_host().devices()? {
        // cpal's `name()` panics on a device whose property store cannot be
        // opened (one unplugged mid-enumeration). This loop asks every
        // endpoint, so a panic here is treated as "not this one" instead of
        // taking the supervisor thread, and with it the console stream, down.
        let name = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| device.name().ok()))
            .unwrap_or(None);
        if name.as_deref() == Some(target.name.as_str())
            && device.default_output_config().is_ok()
        {
            candidates.push(device);
        }
    }
    let names = vec![target.name.clone(); candidates.len()];
    match pick_render_endpoint(&names, &target.name, console_name) {
        EndpointPick::Found(index) => {
            open_on(candidates.swap_remove(index), Role::Communications, pcm)
        }
        EndpointPick::Missing => Err(anyhow!("no render device named {:?}", target.name)),
        EndpointPick::Ambiguous(n) => Err(anyhow!(
            "{n} render devices are named {:?}; cannot tell which is the communications one",
            target.name
        )),
        EndpointPick::SameNameAsConsole => Err(anyhow!(
            "the default output has the same name {:?}; capturing it again would double it",
            target.name
        )),
    }
}

/// Open a loopback stream on `device`, resampling to 16 kHz mono i16 into
/// `pcm` tagged with `role`.
fn open_on(device: cpal::Device, role: Role, pcm: mpsc::Sender<Chunk>) -> Result<Opened> {
    let device_name = device.name().unwrap_or_default();
    // The mix format: the only config a render device reports, and the one
    // shared-mode loopback always accepts.
    let supported = device.default_output_config()?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let dead = Arc::new(AtomicBool::new(false));

    let stream = match format {
        cpal::SampleFormat::F32 => build::<f32>(&device, &config, role, pcm, dead.clone())?,
        cpal::SampleFormat::I16 => build::<i16>(&device, &config, role, pcm, dead.clone())?,
        cpal::SampleFormat::I32 => build::<i32>(&device, &config, role, pcm, dead.clone())?,
        cpal::SampleFormat::U16 => build::<u16>(&device, &config, role, pcm, dead.clone())?,
        cpal::SampleFormat::U8 => build::<u8>(&device, &config, role, pcm, dead.clone())?,
        other => return Err(anyhow!("unsupported mix format: {other:?}")),
    };
    stream.play()?;
    log::info!(
        "[system] {:?} loopback on {:?} @ {} Hz, {} ch ({:?}) → {} Hz mono",
        role,
        device_name,
        config.sample_rate.0,
        config.channels,
        format,
        TARGET_SAMPLE_RATE
    );
    Ok(Opened {
        _stream: stream,
        device_name,
        dead,
    })
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    role: Role,
    pcm: mpsc::Sender<Chunk>,
    dead: Arc<AtomicBool>,
) -> Result<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    // Per stream: the two endpoints may differ in rate and channel count (a
    // Hands-Free endpoint is typically 16 or 8 kHz mono, a stereo one 48 kHz),
    // and both arrive here as 16 kHz mono before they are summed.
    let mut resampler = LinearResampler::new(config.sample_rate.0, TARGET_SAMPLE_RATE);
    // Opening an INPUT stream on an OUTPUT device is what makes cpal add
    // AUDCLNT_STREAMFLAGS_LOOPBACK.
    let stream = device.build_input_stream(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            let mono = downmix_to_mono(data, channels);
            let mut out = Vec::new();
            resampler.process(&mono, &mut out);
            if !out.is_empty() {
                let _ = pcm.send((role, out));
            }
        },
        // cpal's WASAPI capture thread exits after reporting any error, so an
        // error here always means the stream is gone.
        move |e| {
            log::warn!("[system] {role:?} loopback stream error: {e}");
            dead.store(true, Ordering::SeqCst);
        },
        None,
    )?;
    Ok(stream)
}

/// The per-role default render endpoints, read with the `windows` crate:
/// cpal only ever asks for the console role and exposes no endpoint ID.
mod endpoints {
    use windows::core::{GUID, PWSTR};
    use windows::Win32::Foundation::{PROPERTYKEY, RPC_E_CHANGED_MODE};
    use windows::Win32::Media::Audio::{
        eCommunications, eConsole, eRender, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_APARTMENTTHREADED, STGM_READ,
    };

    use crate::audio::loopback::Role;

    /// `PKEY_Device_FriendlyName` — the property cpal's `Device::name` reads
    /// (as `DEVPKEY_Device_FriendlyName`, the same GUID and pid). Spelled out
    /// here rather than enabling the `Win32_Devices_FunctionDiscovery`
    /// feature for one constant.
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };

    /// COM on the loopback supervisor thread. Single-threaded apartment, the
    /// mode cpal itself initializes on this thread when it builds a stream, so
    /// whichever of the two comes first the other finds a compatible
    /// apartment. `MMDeviceEnumerator` is registered for both apartment
    /// models, so it lives in this one without a proxy and needs no message
    /// pump for the synchronous calls made here (no notification callbacks
    /// are registered — the defaults are polled).
    struct Apartment {
        /// Whether `CoInitializeEx` succeeded (S_OK or S_FALSE) and must be
        /// balanced. Not when COM was already set up in the other mode on this
        /// thread (RPC_E_CHANGED_MODE): it is usable, but not ours to undo.
        balanced: bool,
    }

    impl Apartment {
        fn enter() -> windows::core::Result<Self> {
            // SAFETY: plain FFI call with no pointers; every outcome is
            // handled below.
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if hr == RPC_E_CHANGED_MODE {
                return Ok(Self { balanced: false });
            }
            hr.ok()?;
            Ok(Self { balanced: true })
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.balanced {
                // SAFETY: pairs with the successful CoInitializeEx in `enter`,
                // on the same thread (the type is neither Send nor shared).
                // The only COM object made here, the enumerator, is a field
                // declared before this one in `DefaultEndpoints`, so it has
                // already been released.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Reads which render endpoint is the default for each role.
    pub struct DefaultEndpoints {
        // Field order is drop order: the enumerator must go before COM does.
        enumerator: IMMDeviceEnumerator,
        _com: Apartment,
    }

    impl DefaultEndpoints {
        pub fn new() -> windows::core::Result<Self> {
            let com = Apartment::enter()?;
            // SAFETY: COM is initialized on this thread by `com`, which
            // outlives the enumerator (see the field order above).
            let enumerator: IMMDeviceEnumerator =
                unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }?;
            Ok(Self {
                enumerator,
                _com: com,
            })
        }

        /// The default render endpoint for `role`, or `None` when there is
        /// none (`E_NOTFOUND`: no render device at all) or its ID cannot be
        /// read.
        pub fn default_render(&self, role: Role) -> Option<DefaultEndpoint> {
            let erole = match role {
                Role::Console => eConsole,
                Role::Communications => eCommunications,
            };
            // SAFETY: a valid enumerator on its own thread; the returned
            // interface is reference-counted by the wrapper.
            let device = unsafe { self.enumerator.GetDefaultAudioEndpoint(eRender, erole) }.ok()?;
            // SAFETY: GetId hands back a CoTaskMemAlloc'd string, which
            // `take_co_string` copies and frees.
            let id = unsafe { device.GetId() }.ok().and_then(take_co_string)?;
            Some(DefaultEndpoint { device, id })
        }
    }

    /// One role's default render endpoint.
    pub struct DefaultEndpoint {
        device: IMMDevice,
        /// The endpoint ID string (`{0.0.0.00000000}.{guid}`): stable for an
        /// endpoint and unique among endpoints, unlike its name.
        pub id: String,
    }

    impl DefaultEndpoint {
        /// The endpoint's friendly name — what cpal reports as the device name.
        pub fn friendly_name(&self) -> Option<String> {
            // SAFETY: read-only property store of a live endpoint. GetValue
            // returns an owned PROPVARIANT that PropVariantClear releases;
            // PropVariantToStringAlloc returns a CoTaskMemAlloc'd copy that
            // `take_co_string` frees.
            unsafe {
                let store = self.device.OpenPropertyStore(STGM_READ).ok()?;
                let mut value = store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME).ok()?;
                let name = PropVariantToStringAlloc(&value).ok().and_then(take_co_string);
                let _ = PropVariantClear(&mut value);
                name.filter(|name| !name.is_empty())
            }
        }
    }

    /// Copy a COM-allocated wide string into a `String` and free it.
    fn take_co_string(raw: PWSTR) -> Option<String> {
        if raw.is_null() {
            return None;
        }
        // SAFETY: `raw` is a non-null, NUL-terminated string allocated with
        // CoTaskMemAlloc by the API that returned it, and is not used after
        // being freed here.
        unsafe {
            let text = raw.to_string().ok();
            CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
            text
        }
    }
}
