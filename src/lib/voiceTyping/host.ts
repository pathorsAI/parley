//! Voice-typing host: runs in the main window. Listens for the global
//! push-to-talk events from Rust, drives the streaming session + overlay, and
//! once the recognizer has answered the release, has the result typed into the
//! frontmost app's focused field. Rust does that through the clipboard, and
//! the text stays there to paste again — or, with
//! `voiceTypingRestoreClipboard` on, the clipboard is given back a moment
//! later (`insert_text`, see src-tauri/src/voice_typing/clipboard.rs).
//!
//! The host keeps its own transcript of each session: it folds the same
//! `transcript://segment` events the overlay renders through the same pipeline
//! (Simplified→Traditional, the dictionary, pause-made full stops), so the text
//! it delivers never waits on another window. It used to paste whatever the
//! overlay had last reported over an IPC hop — a hop that could lag the final
//! tokens, or never come from a suspended overlay. The overlay is told what was
//! delivered on `done` and ends on exactly that.
//!
//! Every dictation is also recorded to disk (audioStore.ts), and when its
//! live stream fails the recording is what gets transcribed: the mic stays
//! open through the failure (the overlay says to keep talking), and on the
//! release the file goes through the provider's batch API instead. When even
//! that fails (offline), the dictation lands in the history with its
//! recording, to be retried there — it is never simply gone.
//!
//! Esc cancels the dictation on screen until its text is sent to the field:
//! the mic stops as on a release, the text still settles, and the host holds
//! it instead of delivering it, for an Undo that copies it to the clipboard.
//! The rules are in cancel.ts; the orderings are here.

import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { isMac } from "../platform";
import { TRAY_VOICE_TOGGLE_EVENT } from "../tray";
import { isTauri } from "../tauriEvents";
import { useStore } from "../store";
import { prepareTranscription } from "../transcription/prepare";
import { HOSTED_VOICE_TYPING_MAX_SECONDS } from "../limits";
import { log } from "../log";
import { normalizeTranscriptText } from "../textNormalize";
import { preloadZhConverter } from "../zhConvert";
import {
  showOverlay,
  hideOverlay,
  prewarmOverlay,
  doneMessage,
  recoveredMessage,
  REGION_NOTICE_EXTRA_MS,
} from "./overlay";
import {
  SessionDrains,
  SessionOwner,
  SessionTranscript,
} from "./transcript";
import { settleVerdict, type SettleReason } from "./settle";
import { appCategory } from "./appContext";
import { resolvePolishStyle } from "./appStyle";
import { inFlightRecordings } from "./recordingState";
import { lastDeliveredEntry, pasteLastAccelerator } from "./pasteLast";
import { appendVoiceEntry, listVoiceEntries, type PolishedStyle, type VoiceEntryOutcome } from "./history";
import {
  deleteRecordings,
  maintainRecordings,
  transcribeDictationAudio,
} from "./audioStore";
import {
  canPolish,
  polishBlocked,
  polishSkipReason,
  polishTranscriptOutcome,
  type PolishOutcome,
} from "./polish";
import {
  CANCEL_ACTION_EVENT,
  CANCEL_EVENT,
  CANCEL_UNDO_MS,
  CancelLedger,
  ESC_BARE_CLAIM_MS,
  undoWindowMs,
  type CancelActionPayload,
  type CancelPayload,
} from "./cancel";
import {
  addEntry,
  applyReplacements,
  isIgnoredTwice,
  noteCorrection,
  profileTerms,
  recognitionTerms,
  recordIgnore,
  removeEntry,
  removeVariant,
  vocabularyTerms,
  whenDictionaryReady,
  type AddResult,
} from "../dictionary";
import { detectCorrection } from "../dictionary/diffCorrection";
import {
  CORRECTION_CANDIDATE_EVENT,
  SUGGEST_ACTION_EVENT,
  SUGGEST_EVENT,
  SUGGEST_STATE_EVENT,
  type CorrectionCandidatePayload,
  type SuggestActionPayload,
  type SuggestPayload,
} from "./suggestEvents";
import * as ipc from "../ipc/commands";
import { markUpdateRequired, UPDATE_REQUIRED_CODE } from "../cloud/updateRequired";
import { playVoiceTypingCue } from "../meeting/cue";
import {
  STT_CLOSED_EVENT,
  STT_CONNECTED_EVENT,
  TRANSCRIPT_SEGMENT_EVENT,
  VOICE_TYPING_AUDIO_EVENT,
  VOICE_TYPING_ERROR_EVENT,
  VOICE_TYPING_PTT_EVENT,
  VOICE_TYPING_SESSION_EVENT,
  createListenerScope,
  emitEvent,
  listenEvent,
  type UnlistenFn,
} from "../ipc/events";

/** localStorage flag: the boot-time Accessibility prompt has been shown once
 *  for this install (see initVoiceTyping — later launches must not re-nag). */
const AX_BOOT_PROMPTED_KEY = "parley:ax-boot-prompted";

// After the key is released the session stays open until the recognizer has
// answered the closing finalize — `stt://closed` — with a bounded fallback for
// a close that never comes. settle.ts holds the policy and its reasoning.

/** Keep the closing confirmation ("Inserted", or what to do instead) floating
 *  a beat so the user clearly registers it before the overlay fades out. The
 *  overlay animates its own fade in the final stretch (see VoiceTypingApp's
 *  fade timing) — this sits comfortably AFTER that fade completes (dwell +
 *  fade ≈ 2600ms, plus event/IPC latency before the overlay's clock even
 *  starts) so the native hide always lands on an already-invisible window. */
const HIDE_DELAY_MS = 2900;

/** How long the "add this correction to the dictionary?" bubble waits for an
 *  answer before it gives up. Silence is NOT a "no" — the counter that stops us
 *  asking again only moves on an explicit Ignore. */
const SUGGEST_TIMEOUT_MS = 8000;
/** How long the "added · undo" confirmation stays up afterwards. */
const SUGGEST_ADDED_MS = 4000;
/** Accepts the suggestion without reaching for the mouse. Registered only while
 *  a bubble is on screen — the combo belongs to whatever app the user is typing
 *  in the rest of the time. */
const SUGGEST_SHORTCUT = "Alt+Enter";

/** How long a delivery that needs its recording waits for the file to be
 *  closed (`voicetyping://audio`, sent just before the session's close). The
 *  cut comes RELEASE_TAIL after the release and closing the file is
 *  milliseconds, so this only bounds a session task that never got there. */
const AUDIO_WAIT_MS = 5000;
/** Shorter than this, a failed dictation's recording is not worth a batch
 *  round trip: a press that failed before anything was said. */
const MIN_RETRANSCRIBE_MS = 700;
/** How often the recordings are tidied (orphans claimed, old ones pruned),
 *  besides once shortly after launch. */
const MAINTAIN_EVERY_MS = 6 * 60 * 60 * 1000;
/** How long before the hosted per-dictation cap the overlay starts counting
 *  down. Short dictations never see it. */
export const CAP_WARN_MS = 60_000;

/** Toggle mode: a press only toggles while "armed"; each release re-arms. So a
 *  tap is a key-down that FOLLOWS a key-up, and OS key-repeat (repeated downs
 *  with no intervening release, which the combo path can emit while held) is
 *  ignored — without a timing heuristic that could swallow a deliberate quick
 *  stop. Starts armed so the very first press acts. */
let toggleArmed = true;

/** The app the current dictation is going into, as Rust read it at the press
 *  (a bundle id or an .exe name; null until the start returns, or unknown). */
let currentTargetApp: string | null = null;
/** The text before the caret in the field the current dictation is going
 *  into, read at the press (`ipc.readFieldContext`) and awaited only by the
 *  polish. null when the setting is off. Never logged. */
let currentFieldContext: Promise<string | null> | null = null;
/** The current dictation's recording id (null when it is not recorded). */
let currentAudioId: string | null = null;
/** Every recording a dictation still being delivered (or held for its Undo)
 *  may use: the housekeeping must not take them for orphans. */
// (`inFlightRecordings`, recordingState.ts: shared with the history's clear.)
/** Each session generation's recording, for the paths that only know `gen`
 *  (a cancelled dictation's line). */
const genAudio = new Map<number, string>();
/** Recordings whose file is complete (`voicetyping://audio`), and the
 *  deliveries waiting for one. */
const audioFiles = new Map<string, { path: string; durationMs: number }>();
const audioWaiters = new Map<string, Array<(rec: { path: string; durationMs: number }) => void>>();

/** The current session's transcript: a fresh instance per press, so a delivery
 *  still reading the previous one is never reset under it. */
let transcript = new SessionTranscript();
/** When the current dictation's key went down / came up (0 = not yet). */
let pressedAt = 0;
let releasedAt = 0;
/** When `stt://closed` arrived for the current session (0 = not yet). */
let closedAt = 0;
/** When the current session's socket opened (`stt://connected`, 0 = not yet),
 *  and whether its provider answers the closing finalize (settle.ts). */
let connectedAt = 0;
let acksFinalize = false;
/** When the current session's last segment arrived (0 = none yet), and how
 *  many it has sent — the settle rule and the "ended empty" log need both. */
let lastSegmentAt = 0;
let segmentCount = 0;
/** Deliveries (polish → insert → history) run one at a time, in the
 *  order their dictations ended. A re-press hands the previous dictation over
 *  without waiting for it, so a polish round trip can still be in flight when
 *  the next one settles — and two pastes must land in the order spoken. */
let deliveryChain: Promise<void> = Promise.resolve();
let down = false;
let busy = false;
/** The backend reported the STT session dead (voicetyping://error), and its
 *  code. */
let failed = false;
let failCode: string | null = null;
/** Which backend session the events we act on must come from. */
const owner = new SessionOwner();
/** Released dictations a re-press took over before their recognizer had
 *  answered: their sessions still finish their flush (see startSession). */
const drains = new SessionDrains();
/** Session generation. A delivery that was still awaiting its insert when
 *  a NEW session started must not run its tail (emit "done" + schedule hide)
 *  against the new session's overlay. */
let gen = 0;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
/** Hosted-only: fires HOSTED_VOICE_TYPING_MAX_SECONDS after a "parley" session
 *  starts to auto-finalize it (the free plan caps a single dictation). Cleared
 *  whenever the session ends by any other path. */
let capTimer: ReturnType<typeof setTimeout> | undefined;
/** Hosted-only: fires CAP_WARN_MS before `capTimer`, so the overlay can count
 *  the last minute down instead of the dictation ending without warning. */
let capWarnTimer: ReturnType<typeof setTimeout> | undefined;
/** Serialize press/release handling: a quick tap used to run endSession's
 *  `stop_voice_typing` while startSession's invoke was still in flight, so
 *  the stop reached Rust FIRST and no-op'd — leaving a live, ownerless
 *  backend session (mic claimed, socket open) behind. Chaining guarantees
 *  start has resolved before its matching stop is issued. Esc's cancel runs
 *  on it too, so it lands between a press and its release, never inside. */
let pttChain: Promise<void> = Promise.resolve();

// ── Esc cancels, Undo copies (see cancel.ts) ────────────────────────────────
/** The generation Esc cancels right now; null when nothing is cancellable.
 *  Bound to a generation rather than a flag: dictation N can still be
 *  polishing while N+1 records, and N reaching its field must not disarm
 *  Esc for N+1 — nor may an Esc meant for N touch N+1's key state. */
let cancellable: number | null = null;
/** The mic is open for `gen` (from the start until a release, the cap or an
 *  Esc cuts it). An Esc cuts it like a release, whatever else has happened —
 *  a server close can settle the dictation while the mic is still open. */
let capturing = false;
const cancels = new CancelLedger();
/** Closes the Undo offer undoWindowMs after the Esc. */
let cancelTimer: ReturnType<typeof setTimeout> | undefined;
/** The window the offer now on screen was given, so the re-send below shows
 *  the same clock as the "cancelled" that opened it. */
let cancelUndoMs = CANCEL_UNDO_MS;
/** Hands the bare Esc back ESC_BARE_CLAIM_MS into a dictation, leaving only
 *  the trigger's modifier+Esc. Dropped by every disarm (see armCancel), or it
 *  would re-claim Esc for a dictation that has already reached its field. */
let bareEscTimer: ReturnType<typeof setTimeout> | undefined;
/** The polish round trip in flight, so an Esc can abandon it. */
let polishing: { gen: number; ctl: AbortController } | null = null;


// ── Correction → dictionary suggestion ──────────────────────────────────────
/** Listener for the one correction candidate the current observation may
 *  report (null while nothing is being observed). */
let correctionUnlisten: UnlistenFn | null = null;
/** Listener for the overlay's button clicks (null while no bubble is up). */
let suggestActionUnlisten: UnlistenFn | null = null;
/** Either the 8 s "answer me" timeout or the 4 s "added" dwell — never both. */
let suggestTimer: ReturnType<typeof setTimeout> | undefined;
let suggestShortcutOn = false;
/** The correction currently being offered (null once answered). */
let suggestion: { from: string; to: string } | null = null;
/** Exactly what the last accept wrote, so undo can take back that and nothing
 *  else: a whole new entry, or just the variant merged into an existing one. */
let lastAdd: AddResult | null = null;

/** Wire up the host. Returns a cleanup function. No-op outside Tauri. */
export function initVoiceTyping(): () => void {
  if (!isTauri()) return () => {};
  // A fresh host has nothing to cancel, but Rust keeps the Esc arming across
  // a page that started over without running the old cleanup: macOS reloads
  // a terminated WebContent process, lib.rs rebuilds a destroyed main window,
  // a dev full reload. The shortcut call below would even register Esc again
  // for a dictation this host knows nothing about, and every Esc in every app
  // would be swallowed until the next dictation's delivery. Hand it back now;
  // the order against that call does not matter (either way the last word is
  // "disarmed"), and Rust ignores the repeat on a normal launch.
  armCancel(false);
  // Runs on macOS AND Windows. The whole dictation path — global shortcut,
  // overlay, STT, polish, clipboard, synthetic paste — is wired on both.
  //
  // The hold-a-modifier trigger differs by keyboard: macOS holds fn / right
  // ⌥⌘⌃ through an HID event tap, Windows holds right Ctrl / right Alt through
  // a low-level keyboard hook (no fn or ⌘ there). Both emit the same
  // `voicetyping://ptt` as a recorded combo, so nothing below can tell them
  // apart.
  //
  // The correction-learning loop below (observe the field we pasted into, diff
  // it, offer to remember the fix) runs on both: Rust reads the field through
  // the Accessibility API on macOS and UI Automation on Windows, and emits the
  // same event. A field that can't be read (Accessibility not granted, or a
  // Windows app exposing neither ValuePattern nor TextPattern) just means no
  // bubble for that dictation.
  // listen() resolves asynchronously — a cleanup that runs before it resolves
  // (StrictMode's dev double-mount of App) must still unlisten the late
  // arrival, or the second init's handlers double up for the app's lifetime.
  // The listener scope does exactly that.
  const listeners = createListenerScope((error) =>
    log.warn("voice-typing: listener setup failed", { error: String(error) }),
  );
  const track = listeners.track;
  track(
    listenEvent(VOICE_TYPING_PTT_EVENT, (e) => {
      const isDown = e.payload.down;
      onPttChain("push-to-talk handler", () => onPtt(isDown), { isDown });
    }),
  );
  // The Windows tray's "Start/Stop voice typing" item (see src-tauri/src/tray.rs).
  // Queued on the same chain as the hotkey, and served by the same session
  // start/end code — only the trigger differs.
  track(listenEvent(TRAY_VOICE_TOGGLE_EVENT, () => onPttChain("tray toggle", onTrayToggle)));
  // Esc while a dictation is cancellable. Rust only holds the Esc shortcut
  // while the host arms it (see armCancel), so an Esc at any other time still
  // reaches the app in front.
  track(
    listenEvent<CancelPayload>(CANCEL_EVENT, (e) => onEscape(e.payload?.fromTrigger === true)),
  );
  // The overlay's Undo.
  track(
    listenEvent<CancelActionPayload>(CANCEL_ACTION_EVENT, (e) => {
      if (e.payload.action !== "undo") return;
      onUndoCancel().catch((error) =>
        log.error("voice-typing: cancel undo failed", { error: String(error) }),
      );
    }),
  );
  // The host's own copy of the transcript (see the header). Only while the
  // dictation is open: once it settles, the instance its delivery reads is
  // final, and a straggler must not change the text being pasted.
  track(
    listenEvent(TRANSCRIPT_SEGMENT_EVENT, (e) => {
      if (drains.accept(e.payload)) return;
      if (!busy || !owner.owns(e.payload)) return;
      if (!transcript.accept(e.payload)) return;
      lastSegmentAt = Date.now();
      segmentCount += 1;
      if (releasedAt > 0) waitForSettle();
    }),
  );
  track(
    listenEvent(VOICE_TYPING_SESSION_EVENT, (e) => {
      if (e.payload.phase !== "start") return;
      owner.start(e.payload.session);
      transcript = new SessionTranscript();
      transcript.reset(e.payload.session);
    }),
  );
  // Backend STT failure (rejected key, expired hosted session, out of
  // credits). The host owns the session lifecycle, so it bridges the event
  // into the overlay's one error surface (`voicetyping://session`) — the code
  // picks the overlay message (quota/auth/…). Without this, a dead session
  // looks like successful silence: frozen waveform, no transcript, no
  // explanation. The mic stays claimed until release; endSession still stops
  // it, and the delivery still pastes whatever text arrived before the death.
  track(
    listenEvent(VOICE_TYPING_ERROR_EVENT, (e) => {
      // Parley Cloud no longer accepts this build: the main window's update
      // dialog says so; the overlay still ends the dictation as usual.
      if (e.payload.code === UPDATE_REQUIRED_CODE) markUpdateRequired("voice-typing");
      // A restarted dictation's session failed while it finished its flush:
      // what it had is final, and the new dictation's overlay is not its.
      if (drains.close(e.payload.session)) {
        log.warn("voice-typing: restarted session failed", { code: e.payload.code });
        return;
      }
      if (!busy || !owner.owns(e.payload)) return;
      failed = true;
      failCode = e.payload.code;
      log.warn("voice-typing: session failed", {
        code: e.payload.code,
        recorded: currentAudioId !== null,
        capturing,
      });
      // A cancelled dictation keeps its Undo on screen: the failure only means
      // the text it holds is final.
      if (!cancels.isCancelled(gen)) {
        // Recorded: nothing is lost. While the mic is still open the user is
        // told to keep talking (the recording goes on); after the release the
        // delivery transcribes the file and says so itself. Either way the
        // dead stream is not the news. Unrecorded: the error, as before.
        const recorded = currentAudioId !== null && retranscribable(e.payload.code);
        if (!recorded || capturing) {
          const ev = recorded
            ? ({ phase: "offline", message: e.payload.code } as const)
            : ({ phase: "error", message: e.payload.code } as const);
          emitEvent(VOICE_TYPING_SESSION_EVENT, ev).catch((error) =>
            log.warn("voice-typing: error event emit failed", { error: String(error) }),
          );
        }
      }
      if (releasedAt > 0) waitForSettle();
    }),
  );
  // The backend session is over: the recognizer answered the closing finalize
  // (or the socket closed, or the drain grace ran out), and every segment it
  // produced was emitted BEFORE this — one task emits both, and each webview
  // receives events in order — so the transcript is complete and the settle
  // rule delivers at once. A close before the release is remembered too: a
  // dead connection comes with an error first (`failed`), and a stream that
  // really ended mid-hold (a meeting tapped for its mic stopped) has nothing
  // more to say at the release. A previous session's close after a fast
  // re-press carries that session's id and `owner` drops it.
  // The socket is open: the audio buffered since the press is on its way, so
  // the wait for the final answer can start counting (settle.ts). A short tap
  // is often released before this — the hosted relay takes seconds to accept.
  track(
    listenEvent(
      STT_CONNECTED_EVENT,
      (e) => {
        if (!busy || !owner.owns(e.payload)) return;
        connectedAt = Date.now();
        acksFinalize = e.payload.acksFinalize === true;
        if (releasedAt > 0) waitForSettle();
      },
    ),
  );
  // A recording is complete. Every dictation's, current or not: a restarted
  // one's delivery may be the one waiting for it.
  track(
    listenEvent(VOICE_TYPING_AUDIO_EVENT, (e) => {
      const { audioId, path, durationMs } = e.payload;
      const rec = { path, durationMs };
      // Only a recording a dictation still uses: one already released (its
      // start failed, or it was superseded) would sit in the map for good.
      if (inFlightRecordings.has(audioId)) audioFiles.set(audioId, rec);
      const waiting = audioWaiters.get(audioId);
      audioWaiters.delete(audioId);
      waiting?.forEach((resolve) => resolve(rec));
    }),
  );
  track(
    listenEvent(STT_CLOSED_EVENT, (e) => {
      if (drains.close(e.payload.session)) return;
      if (!busy || !owner.owns(e.payload)) return;
      closedAt = Date.now();
      if (releasedAt > 0) waitForSettle();
    }),
  );
  // Apply the saved push-to-talk key so the right trigger is live from launch
  // (registers the combo, or arms the HID tap / keyboard hook for a modifier
  // key). The
  // Settings panel re-applies it whenever the user changes the selection.
  ipc.setVoiceTypingShortcut({
    shortcut: useStore.getState().settings.voiceTypingShortcut,
  }).catch((error) =>
    log.warn("voice-typing: startup shortcut apply failed", { error: String(error) }),
  );
  // Voice typing always auto-pastes on release, which on macOS needs
  // Accessibility — while the feature is enabled (it defaults on), ask for that
  // grant on the FIRST launch instead of failing quietly on the first
  // dictation. At most once per install: an untrusted result here does not mean
  // "never asked" — the user may have declined, or the grant went stale because
  // the TCC identity changed (every dev rebuild, a moved or re-signed app) —
  // and re-prompting on every launch nags exactly those users forever. Later
  // launches only log; Settings keeps the explicit re-grant paths (the enable
  // toggle and the grant button), and auto-paste degrades to clipboard-only
  // meanwhile.
  //
  // Explicitly macOS-only rather than relying on `accessibility_status`
  // answering true on Windows: there is no Windows permission to ask for, so
  // running this block there would be a request that can neither fail nor
  // succeed — and a reader would have to know the Rust stub to see that. When
  // a Windows paste IS refused it is UIPI blocking injection into an elevated
  // window, which no prompt can fix; the overlay says so at delivery instead.
  if (isMac() && useStore.getState().settings.voiceTypingEnabled) {
    ipc.accessibilityStatus({ prompt: false })
      .then((trusted) => {
        if (trusted) return;
        log.warn("voice-typing: Accessibility not granted; auto-paste falls back to clipboard");
        if (localStorage.getItem(AX_BOOT_PROMPTED_KEY)) return;
        localStorage.setItem(AX_BOOT_PROMPTED_KEY, "1");
        return ipc.accessibilityStatus({ prompt: true }).then(() => {});
      })
      .catch((error) =>
        log.warn("voice-typing: startup Accessibility check failed", { error: String(error) }),
      );
  }
  // The host converts S→T itself now (see the header): load OpenCC before the
  // first delivery needs it, not during it.
  preloadZhConverter();
  // Warm the overlay window so it's listening before the first key press.
  prewarmOverlay().catch((error) =>
    log.warn("voice-typing: overlay prewarm failed", { error: String(error) }),
  );
  // Claim the dictations a quit or crash left with a recording and no line,
  // and prune old recordings: shortly after launch (out of the boot's way),
  // then now and again for an app that stays open for weeks.
  // "Paste last dictation": registered only once the user has picked a key,
  // and re-registered whenever they change it (Settings writes the store).
  applyPasteLastShortcut(useStore.getState().settings.voiceTypingPasteLastShortcut);
  const unsubscribePasteLast = useStore.subscribe?.((s) =>
    applyPasteLastShortcut(s.settings.voiceTypingPasteLastShortcut),
  );
  const maintain = () =>
    void maintainRecordings(
      inFlightRecordings,
      Date.now(),
      useStore.getState().settings.voiceTypingKeepRecordings ?? "7d",
    );
  const maintainBoot = setTimeout(maintain, 8000);
  const maintainTimer = setInterval(maintain, MAINTAIN_EVERY_MS);
  return () => {
    clearTimeout(maintainBoot);
    clearInterval(maintainTimer);
    unsubscribePasteLast?.();
    applyPasteLastShortcut("");
    clearTimeout(capTimer);
    clearTimeout(capWarnTimer);
    clearTimeout(cancelTimer);
    armCancel(false);
    cancelSuggestion();
    stopObserving();
    listeners.dispose();
  };
}

/** The accelerator "paste last" is registered under now (null = none). */
let pasteLastAccel: string | null = null;

/** Register `shortcut` for "paste last dictation", dropping the previous one.
 *  A no-op when it did not change. */
function applyPasteLastShortcut(shortcut: string | undefined): void {
  const accel = pasteLastAccelerator(shortcut);
  if (accel === pasteLastAccel) return;
  const previous = pasteLastAccel;
  pasteLastAccel = accel;
  if (previous) {
    unregister(previous).catch((error) =>
      log.warn("voice-typing: paste-last unregister failed", { error: String(error) }),
    );
  }
  if (!accel) return;
  // The dictionary bubble borrows ⌥↩ and unregisters it when it goes; sharing
  // it would silently unbind "paste last". Settings refuses it too.
  if (accel.toLowerCase() === SUGGEST_SHORTCUT.toLowerCase()) {
    log.warn("voice-typing: paste-last shortcut is reserved; not registered");
    pasteLastAccel = null;
    return;
  }
  register(accel, (event) => {
    // Behind every delivery still going out (polish, then its paste), not just
    // the press chain: two clipboard borrow/paste/restore cycles must never
    // interleave, and the newest delivered line is the one to paste.
    if (event.state === "Pressed") enqueuePasteLast();
  }).catch((error) => {
    // Another app owns it: Settings shows the key, it just does nothing.
    log.warn("voice-typing: paste-last register failed", { error: String(error) });
    if (pasteLastAccel === accel) pasteLastAccel = null;
  });
}

/** Queue "paste last" behind every delivery in flight (see `deliveryChain`). */
function enqueuePasteLast(): void {
  deliveryChain = deliveryChain
    .then(onPasteLast)
    .catch((error) => log.error("voice-typing: paste last failed", { error: String(error) }));
}

/**
 * Type the newest delivered dictation again into the field in front, through
 * the same paste path a dictation uses (clipboard + paste chord; left on the
 * clipboard when the paste is refused). Ignored while a dictation is
 * recording or settling: that one is about to be pasted itself.
 */
async function onPasteLast(): Promise<void> {
  if (busy) {
    log.info("voice-typing: paste last ignored while dictating");
    return;
  }
  const entry = lastDeliveredEntry(await listVoiceEntries());
  if (!entry) {
    log.info("voice-typing: paste last found nothing to paste");
    return;
  }
  const r = await ipc.insertText({
    text: entry.text,
    restoreClipboard: useStore.getState().settings.voiceTypingRestoreClipboard,
  });
  log.info("voice-typing: pasted last dictation", {
    chars: entry.text.length,
    pasted: r.pasted,
    appBundleId: r.appBundleId,
  });
  clearTimeout(hideTimer);
  await emitEvent(VOICE_TYPING_SESSION_EVENT, {
    phase: "pasted",
    text: entry.text,
    message: r.pasted ? "pasted-last" : "clipboard-only",
  });
  await showOverlay();
  scheduleHide();
}

/** Run `task` behind every press, release and cancel queued before it (see
 *  `pttChain`); `what` and `ctx` name it in the log if it throws. */
function onPttChain(
  what: string,
  task: () => Promise<void>,
  ctx: Record<string, unknown> = {},
): void {
  pttChain = pttChain
    .then(task)
    .catch((error) => log.error(`voice-typing: ${what} failed`, { ...ctx, error: String(error) }));
}

async function onPtt(isDown: boolean) {
  // Toggle mode: a key PRESS starts a session and the next press ends it; the
  // release only re-arms (see `toggleArmed`). Not relying on the release to stop
  // also means a dropped key-up can't leave the session recording — the "still
  // transcribing after I let go" symptom.
  if (useStore.getState().settings.voiceTypingMode === "toggle") {
    if (!isDown) {
      toggleArmed = true; // release re-arms the next tap
      return;
    }
    if (!toggleArmed) return; // key-repeat while held — ignore
    toggleArmed = false;
    // Stop only a dictation that is still recording, as the tray does. A tap
    // while the last one settles (the recognizer's final answer takes 1–3 s,
    // up to the 6 s cap) starts the next dictation, as a re-press does in
    // hold mode: startSession delivers the settling one with reason
    // "restart", or holds it for its Undo when Esc cancelled it. Swallowing
    // that tap left the user talking into nothing, and their next tap, meant
    // as a stop, started a recording.
    //
    // `down`, not the cancel ledger: `down` only changes on this chain, while
    // an Esc marks the ledger the moment it arrives. A stop tap queued behind
    // a slow mic open, with the Esc after it, must still be a stop (endSession
    // leaves the cut to the cancel queued behind it), not a fresh dictation
    // that throws the cancelled one away.
    if (busy && down) {
      down = false; // mirror the hold-mode release (the tray reads `down`)
      await endSession();
    } else {
      down = true; // recording, as in hold mode
      await startSession();
      down = busy; // clear if the start didn't actually take
    }
    return;
  }
  // Hold mode (default): press starts, release ends.
  if (isDown === down) return; // ignore key repeats / duplicates
  down = isDown;
  if (isDown) await startSession();
  else await endSession();
}

/**
 * The tray item. A menu click cannot be held, so it toggles whatever the
 * hold/toggle setting says: the first click starts a dictation, the next one
 * ends it (the tray relabels itself to match). `down` mirrors the hotkey paths
 * so the two triggers can be mixed — releasing the hotkey, or tapping it in
 * toggle mode, ends a dictation the tray started.
 */
async function onTrayToggle() {
  if (busy && down) {
    down = false;
    await endSession();
    return;
  }
  down = true;
  await startSession();
  down = busy; // clear if the start didn't actually take
}

/**
 * A press during the previous dictation's settle window. Swallowing it (the
 * old behavior) left the user talking into nothing — instead hand the pending
 * dictation over now and fall through to a fresh session. Its delivery is
 * queued, not awaited: the mic only opens after this, and a polish round trip
 * in front of it would cost the start of the next utterance. Synchronous on
 * purpose (see the start gate in startSession).
 *
 * A released session is not killed by the next start (Rust lets it finish its
 * flush under its own id, which the new overlay ignores), so its delivery first
 * waits for the recognizer's final answer, at most RESTART_DRAIN_MAX_MS; until
 * then its segments keep landing in its own transcript. Aborting it used to
 * lose whatever it had not flushed — the end of the previous dictation. The log
 * records reason "restart".
 */
function handOffSettlingDictation() {
  const settling = owner.session;
  const stillFlushing = releasedAt > 0 && closedAt === 0 && !failed;
  const d = settleNow("restart");
  if (!d) return;
  if (settling !== null && stillFlushing) d.drain = drains.add(settling, d.t);
  // Never rejects: the delivery chain catches and logs its own failures.
  enqueueDelivery(d);
}

/** The start gate refused: log why and show the code on the overlay, which
 *  maps it to its message (lib/transcription/errors.ts). */
async function reportStartRefused(code: string, localModel: string) {
  if (code === "no-key") log.warn("voice-typing: no STT API key configured");
  else log.warn("voice-typing: local model not ready", { model: localModel });
  await showOverlay();
  await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "error", message: code });
  scheduleHide();
}

async function startSession() {
  const pressed = Date.now();
  // The recognition bias below is read synchronously from the dictionary
  // cache, which is empty until this window's boot read lands — a press in the
  // first moments after launch would otherwise go out without it. Resolved for
  // the rest of the app's life, so this costs a microtask. Ahead of every state
  // change, so nothing here is half-done while it waits.
  await whenDictionaryReady();
  // A new dictation supersedes anything still pending from the last one: the
  // overlay is about to be reused for this session, and a stale ⌥↩ must not
  // silently learn a correction the user has moved on from.
  cancelSuggestion();
  if (busy) handOffSettlingDictation();
  const { settings } = useStore.getState();
  if (!settings.voiceTypingEnabled) return;
  // The shared start gate. It answers synchronously unless an on-device model
  // has to be checked (one local IPC round trip, before the mic opens) — and
  // only then is it awaited, so a BYOK or hosted start stays free of an await
  // between the restart hand-off above and the state reset below.
  const gate = prepareTranscription("voiceTyping", settings);
  const prepared = gate instanceof Promise ? await gate : gate;
  if (!prepared.ok) {
    await reportStartRefused(prepared.code, settings.localSttModel);
    return;
  }
  const { request } = prepared;
  const { provider } = request;
  // A new dictation replaces a cancelled one still offering Undo (its text is
  // dropped; one whose Undo was already clicked is still recovered).
  dropCancel();
  busy = true;
  failed = false;
  failCode = null;
  gen += 1;
  // This dictation's recording (audioStore.ts). Named here, so its history
  // line can point at it.
  currentAudioId = crypto.randomUUID();
  currentTargetApp = null;
  inFlightRecordings.add(currentAudioId);
  genAudio.set(gen, currentAudioId);
  cancellable = gen;
  capturing = false;
  owner.begin();
  transcript = new SessionTranscript();
  pressedAt = pressed;
  releasedAt = 0;
  closedAt = 0;
  connectedAt = 0;
  acksFinalize = false;
  lastSegmentAt = 0;
  segmentCount = 0;
  clearTimeout(settleTimer);
  clearTimeout(hideTimer);
  clearTimeout(capTimer);
  clearTimeout(capWarnTimer);
  // The hosted "parley" plan caps a single dictation; BYOK is uncapped. Pass
  // the cap to the backend as a safety net (a hung webview can't stream the
  // paid relay forever) and mirror it with a frontend timer that ends the
  // dictation gracefully (delivering the transcript). null = no cap for BYOK.
  const hosted = request.info.requiresAccount;
  // MIC FIRST, overlay second. Placing the overlay costs four round-trips to
  // the app's main thread (cursor position → monitor list → setPosition →
  // present), and the capture used to wait behind all of them — so roughly the
  // first second of every dictation was never recorded, and any main-thread
  // work elsewhere in the app stretched that window arbitrarily. The overlay
  // webview is prewarmed and already subscribed, so Rust's `start` event can
  // reset it before its window is on screen and it simply catches up.
  // The start cue (#607), fired, not awaited: a dictation can't wait the way a
  // meeting does, so it isn't kept out of the audio — its strike lands before
  // the mic is open, and a chime is no speech to the recognizer anyway.
  void playVoiceTypingCue("start");
  const myStartGen = gen;
  const starting = ipc.startVoiceTyping({
    provider,
    apiKey: request.apiKey,
    languageHints: request.languageHints,
    // Recognition bias: the user's own name and company (Settings › Basic),
    // then the phrase dictionary — the terms they've taught us are exactly the
    // ones the model keeps getting wrong.
    vocabulary: request.vocabulary,
    inputDevice: settings.inputDevice ?? null,
    relayUrl: request.relayUrl,
    model: request.model,
    maxDurationSecs: hosted ? HOSTED_VOICE_TYPING_MAX_SECONDS : null,
    audioId: currentAudioId,
  });
  // The field as it is before anything is pasted, read behind the mic and
  // off the main thread; nothing waits on it until the polish, seconds later.
  currentFieldContext =
    settings.voiceTypingFieldContext === false
      ? null
      : ipc.readFieldContext().catch((error) => {
          log.warn("voice-typing: field context read failed", { error: String(error) });
          return null;
        });
  // Esc cancels from here on — claimed right behind the mic, never before it.
  armCancel(true);
  clearTimeout(bareEscTimer);
  bareEscTimer = setTimeout(narrowCancelClaim, ESC_BARE_CLAIM_MS);
  const shown = showOverlay().catch((error) =>
    log.warn("voice-typing: overlay show failed", { error: String(error) }),
  );
  try {
    const started = await starting;
    if (gen === myStartGen) currentTargetApp = started?.targetApp ?? null;
    // Even when an Esc already landed: its cancel is queued behind this, and
    // cuts the capture once this returns.
    capturing = true;
    log.info("voice-typing: session started", { provider, startMs: Date.now() - pressed });
    if (hosted) {
      capTimer = setTimeout(() => {
        onCapReached().catch((error) =>
          log.error("voice-typing: cap handler failed", { error: String(error) }),
        );
      }, HOSTED_VOICE_TYPING_MAX_SECONDS * 1000);
      const warnGen = gen;
      capWarnTimer = setTimeout(
        () => {
          // Still this dictation, still recording, and not cancelled.
          if (gen !== warnGen || !capturing || cancels.isCancelled(warnGen)) return;
          emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "capSoon", capInMs: CAP_WARN_MS }).catch(
            (error) => log.warn("voice-typing: cap warning emit failed", { error: String(error) }),
          );
        },
        Math.max(0, HOSTED_VOICE_TYPING_MAX_SECONDS * 1000 - CAP_WARN_MS),
      );
    }
  } catch (e) {
    log.error("voice-typing: start failed", { error: String(e) });
    busy = false;
    // No session, so no recording to wait for (Rust may have created the
    // file before the mic refused; it is deleted rather than recovered).
    if (currentAudioId) releaseAudio(currentAudioId, true);
    currentAudioId = null;
    // No dictation, nothing to cancel: an Esc already pressed for it must not
    // cover the error below with an Undo (applyCancel finds it forgotten).
    cancellable = null;
    cancels.forget(gen);
    armCancel(false);
    // The overlay is this failure's only surface, so let it finish coming up
    // before the error is announced — it raced the start, and a message sent
    // to a window that never appeared is a silent dead session.
    await shown;
    await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "error", message: String(e) });
    scheduleHide();
  }
}

async function endSession() {
  // Once per dictation: every trigger clears `down` when it ends one, so a
  // second end should not get here, but if one does it must not restart the
  // wait (or cut a second time). A cancelled one is applyCancel's to cut,
  // with no tail and no "finalizing" spinner over its Undo.
  if (!busy || releasedAt > 0 || cancels.isCancelled(gen)) return;
  const myGen = gen;
  clearTimeout(capTimer);
  clearTimeout(capWarnTimer);
  releasedAt = Date.now();
  log.info("voice-typing: released", { heldMs: releasedAt - pressedAt });
  // Rust keeps a short tail of audio, then cuts the capture, which tells the
  // STT adapter to finalize; the final tokens arrive over the next moments.
  await stopCapture({ tail: true });
  // After the mic is cut, so the stop cue is not dictated.
  void playVoiceTypingCue("stop");
  // The close (or a failure) may have settled it while the stop was in flight,
  // or an Esc cancelled it (its applyCancel, queued behind this, settles it).
  if (!busy || gen !== myGen || cancels.isCancelled(myGen)) return;
  // A failed session already shows its error, and a closed one is about to
  // be delivered: neither gets the "finalizing" spinner.
  if (!failed && closedAt === 0) await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "stop" });
  waitForSettle();
}

/** The hosted single-dictation cap elapsed while the key was still held. Treat
 *  it as a release: stop the backend session at once (no release tail — the
 *  limit is the limit), mark the key up so the real key-up is a no-op, tell
 *  the overlay the limit ended it, then settle as usual (the transcript
 *  captured so far is still copied/pasted). */
async function onCapReached() {
  if (!busy || releasedAt > 0 || cancels.isCancelled(gen)) return;
  const myGen = gen;
  clearTimeout(capTimer);
  clearTimeout(capWarnTimer);
  log.info("voice-typing: hosted single-session cap reached; finalizing");
  down = false;
  releasedAt = Date.now();
  await stopCapture({ tail: false });
  if (!busy || gen !== myGen || cancels.isCancelled(myGen)) return;
  if (!failed) {
    await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "limit" }).catch((error) =>
      log.warn("voice-typing: limit event emit failed", { error: String(error) }),
    );
  }
  waitForSettle();
}

/**
 * Cut the backend session's audio: after Rust's short release tail
 * (`tail: true`, a key-up), or at once (`tail: false`). Only the capture ends
 * here — the session task keeps running to deliver the recognizer's final
 * answer, `owner` keeps accepting it, and `stt://closed` settles the
 * dictation. Resolves as soon as Rust has scheduled the cut.
 */
async function stopCapture(opts: { tail: boolean }): Promise<void> {
  capturing = false;
  try {
    await ipc.stopVoiceTyping({ tail: opts.tail });
  } catch (e) {
    log.warn("voice-typing: stop failed", { tail: opts.tail, error: String(e) });
  }
}

/**
 * Ask settle.ts whether the released dictation is done, and either deliver it
 * or check again when its verdict says to. Called on the release and on every
 * event that can change the answer (a segment, the close, an error), so the
 * only timer is the one fallback deadline — never a polling chain, which a
 * hidden main window (macOS hides it on close, Windows to the tray) throttles.
 */
function waitForSettle() {
  clearTimeout(settleTimer);
  if (!busy || releasedAt === 0) return;
  const v = settleVerdict({
    now: Date.now(),
    releasedAt,
    connectedAt,
    acksFinalize,
    closedAt,
    failed,
    lastSegmentAt,
    tailPending: transcript.hasPendingTail(),
  });
  if ("finalize" in v) {
    const d = settleNow(v.finalize);
    if (d) void enqueueDelivery(d);
    return;
  }
  settleTimer = setTimeout(waitForSettle, v.waitMs);
}

/** One settled dictation, handed from the session (which may already be
 *  running the next one) to delivery. Captured in one synchronous step, so
 *  nothing in it changes while the delivery awaits. */
interface Delivery {
  reason: SettleReason | "restart";
  /** Its session generation: a newer one owns the overlay. */
  myGen: number;
  /** Its own transcript instance; the next press makes a fresh one. */
  t: SessionTranscript;
  /** Release → settle, for the log (null if it was never released). */
  waitMs: number | null;
  /** Press → socket open, for the log (null if it never connected). A value
   *  above the hold time means the release beat the connect. */
  connectMs: number | null;
  closed: boolean;
  segments: number;
  /** A restart's wait for its session's own close (see startSession). */
  drain?: Promise<void>;
  /** Its recording, when it has one. */
  audioId: string | null;
  /** The stream failed, with this code (null = it did not). */
  failCode: string | null;
  /** The app it is going into (see `currentTargetApp`). */
  targetApp: string | null;
  /** The field's text before the caret (see `currentFieldContext`). */
  fieldContext: Promise<string | null> | null;
}

/**
 * End the open dictation and hand it over for delivery. Synchronous, so the
 * next press can start right behind it, and idempotent: whichever of the
 * close, the settle timer or a re-press gets here first owns the delivery,
 * and everything after it finds `busy` false.
 */
function settleNow(reason: Delivery["reason"]): Delivery | null {
  if (!busy) return null;
  const d: Delivery = {
    reason,
    myGen: gen,
    t: transcript,
    waitMs: releasedAt > 0 ? Date.now() - releasedAt : null,
    connectMs: connectedAt > 0 ? connectedAt - pressedAt : null,
    closed: closedAt > 0,
    segments: segmentCount,
    audioId: currentAudioId,
    failCode: failed ? (failCode ?? "unknown") : null,
    targetApp: currentTargetApp,
    fieldContext: currentFieldContext,
  };
  busy = false;
  clearTimeout(settleTimer);
  clearTimeout(capTimer);
  clearTimeout(capWarnTimer);
  return d;
}

/** Queue `d` behind every earlier delivery (see `deliveryChain`). */
function enqueueDelivery(d: Delivery): Promise<void> {
  deliveryChain = deliveryChain
    .then(() => deliver(d))
    .catch((error) =>
      log.error("voice-typing: delivery failed", { reason: d.reason, error: String(error) }),
    );
  return deliveryChain;
}

/** Failure codes a second try cannot fix: the account or key is refused, or
 *  out of credit. The recording is still kept for a retry later; it is just
 *  not sent again right now, into the same refusal. */
const FINAL_FAILURES = new Set(["quota", "auth", "key", "unauthorized", UPDATE_REQUIRED_CODE]);

/** Whether a stream that failed with `code` is worth sending its recording
 *  through the batch API at once. */
function retranscribable(code: string | null): boolean {
  return !FINAL_FAILURES.has(code ?? "");
}

/** The recording `audioId` once its file is complete, or null after
 *  `timeoutMs` (a session task that never closed it). */
function audioReady(
  audioId: string,
  timeoutMs: number,
): Promise<{ path: string; durationMs: number } | null> {
  const done = audioFiles.get(audioId);
  if (done) return Promise.resolve(done);
  return new Promise((resolve) => {
    const onReady = (rec: { path: string; durationMs: number }) => {
      clearTimeout(timer);
      resolve(rec);
    };
    const timer = setTimeout(() => {
      const list = audioWaiters.get(audioId)?.filter((r) => r !== onReady) ?? [];
      if (list.length) audioWaiters.set(audioId, list);
      else audioWaiters.delete(audioId);
      resolve(null);
    }, timeoutMs);
    audioWaiters.set(audioId, [...(audioWaiters.get(audioId) ?? []), onReady]);
  });
}

/** A dictation is done with its recording: no longer in flight, and — when
 *  no history line points at it (`drop`) — deleted, or the housekeeping would
 *  take it for a dictation the app never finished. */
function releaseAudio(audioId: string, drop: boolean): void {
  inFlightRecordings.delete(audioId);
  audioFiles.delete(audioId);
  if (drop) void deleteRecordings([audioId]);
}

/** Write a dictation's history line, pointing at its recording, or let the
 *  recording go when there is no line to write (empty text, nothing to
 *  retry). Fire-and-forget, like every history append here. */
function recordEntry(
  text: string,
  audioId: string | null,
  opts: { appBundleId?: string | null; polishStyle?: PolishedStyle; outcome?: VoiceEntryOutcome } = {},
): void {
  const durationMs = audioId ? audioFiles.get(audioId)?.durationMs : undefined;
  appendVoiceEntry(text, opts.appBundleId ?? null, opts.polishStyle, opts.outcome, {
    audioId,
    durationMs,
  })
    .then((r) => {
      if (!audioId) return;
      // Deleted only when there was genuinely nothing to keep. A failed write
      // leaves the recording on disk — possibly the only copy — for the
      // launch-time recovery to claim (audioStore.ts, maintainRecordings).
      // With recordings kept "off", a dictation that went out has no use for
      // its file; one waiting on a retry keeps it either way.
      const keepNone =
        useStore.getState().settings.voiceTypingKeepRecordings === "off" &&
        opts.outcome !== "failed" &&
        opts.outcome !== "unsent";
      releaseAudio(audioId, r.kind === "empty" || (r.kind === "written" && keepNone));
    })
    .catch((error) => log.warn("voice-typing: append history failed", { error: String(error) }));
}

/**
 * The stream failed (or never answered): transcribe the dictation from its
 * recording instead. Resolves to the text to deliver, or `null` when that
 * could not be done — the caller then keeps the dictation in the history for
 * a retry. `""` means the recording held no speech.
 */
async function recoverFromRecording(d: Delivery): Promise<string | null> {
  if (!d.audioId) return null;
  const rec = await audioReady(d.audioId, AUDIO_WAIT_MS);
  if (!rec) {
    log.warn("voice-typing: recording never completed; keeping it for a retry");
    return null;
  }
  if (rec.durationMs < MIN_RETRANSCRIBE_MS) return "";
  if (!retranscribable(d.failCode)) return null;
  if (gen === d.myGen && !cancels.isCancelled(d.myGen)) {
    await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "retranscribing" });
  }
  const r = await transcribeDictationAudio(rec.path, useStore.getState().settings);
  log.info("voice-typing: transcribed from the recording", {
    ok: r.ok,
    reason: r.ok ? null : r.reason,
    recordingMs: rec.durationMs,
    failCode: d.failCode,
  });
  return r.ok ? r.text.trim() : null;
}

/** Neither the stream nor the recording could be transcribed: nothing is
 *  pasted, the dictation goes to the history with its recording (and
 *  whatever the stream did hear), and the overlay says where to find it. */
async function keepForRetry(d: Delivery, heard: string): Promise<void> {
  log.warn("voice-typing: dictation kept for a retry", {
    chars: heard.length,
    failCode: d.failCode,
  });
  recordEntry(heard, d.audioId, { outcome: "failed" });
  if (gen !== d.myGen) return;
  await emitEvent(VOICE_TYPING_SESSION_EVENT, {
    phase: "done",
    message: "saved-for-retry",
    text: heard,
  });
  scheduleHide();
}

/**
 * The clean-up pass, run between the transcript settling and the insert.
 *
 * This is the last moment the text is still ours: ⌘V into somebody else's app
 * is one-way — no undo, no re-selection — so polishing after the paste would
 * mean typing over a window we do not own. Total by construction: `text` is
 * the text to paste, which is the polished version when everything went right
 * and the raw transcript in every other case, so `deliver` has nothing to
 * handle. `outcome` says which, for the overlay's note. `signal` abandons the
 * round trip (resolving to `"cancelled"` with the raw text). See `polish.ts`.
 * `recovering` is an Undo bringing a cancelled dictation back, which may say
 * "polishing" over the cancelled pill; nothing else may. `gateText` is what the
 * length gate measures: the transcript before its pause-made marks were
 * softened (`TranscriptText.sttText`), so the softening never decides whether
 * a dictation is polished.
 */
async function polishForPaste(
  raw: string,
  myGen: number,
  opts: {
    signal?: AbortSignal;
    recovering?: boolean;
    gateText?: string;
    /** The app the text is going into (`Delivery.targetApp`). */
    targetApp?: string | null;
    /** The field's text before the caret (`Delivery.fieldContext`). */
    fieldContext?: Promise<string | null> | null;
  } = {},
): Promise<{ text: string; outcome: PolishOutcome; polishStyle?: PolishedStyle }> {
  const { signal, recovering = false, gateText = raw, targetApp = null } = opts;
  const stored = useStore.getState().settings;
  // A per-app rule may turn polish off, on, or to another style for the app
  // this is going into (appStyle.ts); everything below reads the result.
  const resolved = resolvePolishStyle(
    stored.voiceTypingPolishStyle,
    stored.voiceTypingAppStyles,
    targetApp,
  );
  if (resolved.source !== "global") {
    log.info("voice-typing: app polish style", { style: resolved.style, source: resolved.source });
  }
  const settings = { ...stored, voiceTypingPolishStyle: resolved.style };
  // Checked here as well as in polish.ts so the overlay is never told
  // "polishing" for a pass that is not going to run.
  if (!canPolish(settings)) return { text: raw, outcome: "off" };
  const skip = polishSkipReason(raw, gateText);
  if (skip) return { text: raw, outcome: skip };
  // Parley Cloud refused this session moments ago: no "polishing" beat for a
  // request that is not going out (ai/hostedAuth.ts). The note still says
  // the text went out as dictated.
  if (polishBlocked(settings)) return { text: raw, outcome: "authRejected" };
  // Read at the press and long since back (Rust gives up on a slow app).
  const fieldContext = opts.fieldContext ? await opts.fieldContext : null;
  // Read once, before the round trip: the history records the style that
  // produced the text even if the setting changes while the request is out.
  const style = settings.voiceTypingPolishStyle;
  // Only claim the overlay while it is still ours to claim; a press during the
  // round trip owns it from here (the gen check in `deliver` is the same guard
  // for the "done" tail). A cancelled dictation's overlay is its Undo, which
  // only that Undo bringing it back may replace.
  if (gen === myGen && (recovering || !cancels.isCancelled(myGen))) {
    await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "polishing" });
  }
  const { text, outcome } = await polishTranscriptOutcome({
    raw,
    settings,
    protectedTerms: vocabularyTerms(),
    speakerTerms: profileTerms(settings),
    appContext: appCategory(targetApp),
    fieldContext,
    signal,
    gateText,
  });
  // The raw text already went through the dictionary (normalizeTranscriptText
  // in the transcript's report); the polished text never did, and a model can
  // turn a dictionary term back into a misheard variant that the prompt's
  // "preserve" line does not catch. Run the same deterministic pass over it
  // (idempotent, so a term that is already right stays right). Unpolished text
  // goes out exactly as the overlay showed it.
  if (text === null || style === "off") return { text: raw, outcome };
  return { text: applyReplacements(text), outcome, polishStyle: style };
}

/** Polish, insert and record one settled dictation, then tell the overlay
 *  what was delivered. Runs on `deliveryChain`, one at a time. */
async function deliver(d: Delivery): Promise<void> {
  try {
    await deliverSettled(d);
  } finally {
    // However the delivery ended, a throw before the insert included, this
    // dictation can no longer be cancelled: give Esc back to the app in front
    // unless a newer press has claimed it. Without this, a failure between
    // the settle and the insert left Esc swallowed in every app until the
    // next dictation's delivery (Rust also releases it a while after the
    // session ends, for a host that never gets here at all).
    if (cancellable === d.myGen) {
      cancellable = null;
      armCancel(false);
    }
    // A cancelled one's line is written when its Undo offer ends, which still
    // needs to know its recording.
    if (!cancels.isCancelled(d.myGen)) genAudio.delete(d.myGen);
  }
}

type SettledText =
  | { kind: "text"; raw: string; gateText: string; fromRecording: boolean }
  | { kind: "stop"; done: Promise<void> };

/** If the live stream broke, transcribe the recording; otherwise keep `raw`. */
async function recoverSettledText(
  d: Delivery,
  raw: string,
  gateText: string,
): Promise<SettledText> {
  const streamBroke = d.failCode !== null || d.reason === "timeout";
  if (!(streamBroke && d.audioId)) {
    return { kind: "text", raw, gateText, fromRecording: false };
  }
  const recovered = await recoverFromRecording(d);
  if (recovered === null) {
    if (cancels.isCancelled(d.myGen)) {
      return { kind: "stop", done: holdCancelled(d.myGen, raw, false, gateText) };
    }
    return { kind: "stop", done: keepForRetry(d, raw) };
  }
  // Only an answer with words replaces what the stream heard.
  if (recovered) {
    raw = recovered;
    gateText = recovered;
  }
  if (cancels.isCancelled(d.myGen)) {
    return { kind: "stop", done: holdCancelled(d.myGen, raw, false, gateText) };
  }
  return { kind: "text", raw, gateText, fromRecording: Boolean(recovered) };
}

async function polishSettledText(
  d: Delivery,
  raw: string,
  gateText: string,
): Promise<{ text: string; outcome: PolishOutcome; polishStyle: PolishedStyle | undefined }> {
  // Esc during the round trip abandons it (outcome "cancelled", not a
  // failure) — the user is no longer waiting on this text.
  const ctl = new AbortController();
  polishing = { gen: d.myGen, ctl };
  try {
    const polished = await polishForPaste(raw, d.myGen, {
      signal: ctl.signal,
      gateText,
      targetApp: d.targetApp,
      fieldContext: d.fieldContext,
    });
    return { text: polished.text, outcome: polished.outcome, polishStyle: polished.polishStyle };
  } finally {
    if (polishing?.ctl === ctl) polishing = null;
  }
}

async function insertSettledText(
  d: Delivery,
  text: string,
  raw: string,
  outcome: PolishOutcome,
  polishStyle: PolishedStyle | undefined,
  fromRecording: boolean,
): Promise<{ pasted: boolean; copied: boolean }> {
  /** Did the paste go out? Stays true when the insert threw, because then we
   *  don't know what reached the clipboard and must not tell the user to
   *  paste something that isn't there. */
  let pasted = true;
  /** Did the text stay on the clipboard? False when the insert threw, for
   *  the same reason: the confirmation must not promise a ⌘V that may paste
   *  something else. */
  let copied = false;
  if (raw) {
    let appBundleId: string | null = null;
    try {
      // Auto-paste is the default behaviour (no setting). Rust posts the
      // paste into the frontmost app through the clipboard and leaves the
      // text there — or, when the user asked for it, puts their own clipboard
      // back. When it cannot paste, the text stays on the clipboard either
      // way.
      const r = await ipc.insertText({
        text,
        restoreClipboard: useStore.getState().settings.voiceTypingRestoreClipboard,
      });
      appBundleId = r.appBundleId;
      pasted = r.pasted;
      copied = r.copied;
      reportInsert(text, d.myGen, pasted, appBundleId, outcome, fromRecording);
    } catch (e) {
      log.error("voice-typing: insert failed", { error: String(e) });
    }
    recordEntry(text, d.audioId, { appBundleId, polishStyle });
  } else if (d.audioId) {
    // Nothing was said: no line, so no recording to keep.
    releaseAudio(d.audioId, true);
  }
  return { pasted, copied };
}

async function deliverSettled(d: Delivery): Promise<void> {
  // A restart: the session the next press took over finishes its flush first.
  if (d.drain) await d.drain;
  // Settled dictations only exist after a press, which already waited for
  // this — but the report below reads the dictionary cache, so say so here.
  await whenDictionaryReady();
  const report = await d.t.report(normalizeTranscriptText);
  let raw = (report?.text ?? "").trim();
  // The polish length gate measures the text before softening: dropping the
  // space after a full-width mark must not also drop it below
  // MIN_POLISH_CHARS (punctuation.ts).
  const startGate = report?.sttText ?? raw;
  logSettled(d, raw.length);
  // Esc came first (while it recorded or settled, or while an earlier
  // delivery held this one up): hold the text for Undo, deliver nothing.
  if (cancels.isCancelled(d.myGen)) return holdCancelled(d.myGen, raw, false, startGate);
  const recovered = await recoverSettledText(d, raw, startGate);
  if (recovered.kind === "stop") return recovered.done;
  raw = recovered.raw;
  const gateText = recovered.gateText;
  const fromRecording = recovered.fromRecording;
  let text = raw;
  let outcome: PolishOutcome = "off";
  /** The style that produced `text`, when it is the polish. */
  let polishStyle: PolishedStyle | undefined;
  if (raw) {
    ({ text, outcome, polishStyle } = await polishSettledText(d, raw, gateText));
    // A polish that ran to its end (whatever came of it) is not redone on
    // Undo; one the Esc abandoned is.
    if (cancels.isCancelled(d.myGen)) {
      return holdCancelled(d.myGen, text, outcome !== "cancelled", gateText);
    }
  }
  // The point of no return: from here the text goes into the field, so Esc
  // goes back to the app in front. Only this dictation's arming — a newer
  // press may own Esc already.
  if (cancellable === d.myGen) {
    cancellable = null;
    armCancel(false);
  }
  const { pasted, copied } = await insertSettledText(
    d, text, raw, outcome, polishStyle, fromRecording,
  );
  // A new press may have started a session while the delivery above was in
  // flight — its overlay is live, and this delivery's tail must not flip it
  // to "done" or hide it. The text above was still delivered (it predates the
  // new session).
  if (gen !== d.myGen) return;
  await emitEvent(VOICE_TYPING_SESSION_EVENT, {
    phase: "done",
    message: doneMessage({ text, pasted, copied, outcome }),
    text,
    // The live stream broke and this came from the recording: the overlay
    // says so, or the user is left wondering why it took longer.
    ...(fromRecording ? { fromRecording: true } : {}),
    regionBlocked: outcome === "regionBlocked",
  });
  scheduleHide(outcome === "regionBlocked" ? REGION_NOTICE_EXTRA_MS : 0);
}

function logSettled(d: Delivery, chars: number): void {
  // Never the text itself (user data): how and when it settled, and how much.
  const timing = { reason: d.reason, waitMs: d.waitMs, connectMs: d.connectMs, closed: d.closed };
  if (chars) {
    log.info("voice-typing: settled", { ...timing, chars });
  } else {
    log.warn("voice-typing: dictation ended empty", { ...timing, segments: d.segments });
  }
}

function reportInsert(
  text: string,
  myGen: number,
  pasted: boolean,
  appBundleId: string | null,
  outcome: PolishOutcome,
  fromRecording = false,
): void {
  // Three refusals, one outcome: on macOS the Accessibility grant is
  // missing or stale; on Windows UIPI blocks injection into a window
  // running at a higher integrity level (anything launched as
  // administrator), or the foreground window is Parley's own hidden tray
  // window, which the tray menu leaves in front and where a paste lands
  // nowhere. None is recoverable from here and all leave the text on the
  // clipboard, so the overlay stops claiming an insert and names the
  // paste key instead. Rust's log says which it was. One of Parley's own
  // windows in front is not one of them: the overlay never activates
  // Parley, so that is the user dictating into the Ask box, a meeting's
  // context or Settings, and the paste lands there like anywhere else.
  if (!pasted) {
    log.warn("voice-typing: not pasted; text left on the clipboard", { appBundleId });
  }
  log.info("voice-typing: inserted", {
    chars: text.length,
    pasted,
    appBundleId,
    polish: outcome,
    fromRecording,
  });
  // Only a text that actually landed somewhere can be corrected in place.
  if (pasted) {
    observePastedField(text, myGen).catch((error) =>
      log.warn("voice-typing: field observation failed", { error: String(error) }),
    );
  }
}

function scheduleHide(extraMs = 0) {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideOverlay().catch((error) =>
      log.warn("voice-typing: scheduled hide failed", { error: String(error) }),
    );
  }, HIDE_DELAY_MS + extraMs);
}

// ── Esc and Undo ────────────────────────────────────────────────────────────

/** Claim Esc for the cancel, or hand it back to the app in front. `bare`
 *  false keeps only the trigger's modifier+Esc (see narrowCancelClaim). Never
 *  awaited — arming must not hold up a press — and Rust ignores a repeat of
 *  the current state, so no mirror of it is kept here. */
function armCancel(armed: boolean, bare = true): void {
  // Here rather than at each disarm: a pending narrowing left to fire after a
  // dictation ends would claim Esc again, with nothing to cancel.
  if (!armed) clearTimeout(bareEscTimer);
  ipc.setVoiceTypingCancelArmed({ armed, bare }).catch((error) =>
    log.warn("voice-typing: escape cancel arming failed", { armed, bare, error: String(error) }),
  );
}

/** ESC_BARE_CLAIM_MS into a dictation: hand the bare Esc back to the app in
 *  front and keep the trigger's own modifier+Esc, which no stray press hits.
 *  Rust keeps the bare one anyway for a trigger that leaves no such chord, so
 *  every dictation stays cancellable. */
function narrowCancelClaim(): void {
  log.info("voice-typing: bare Escape handed back", { afterMs: ESC_BARE_CLAIM_MS });
  armCancel(true, false);
}

/**
 * Mark the cancellable dictation cancelled and hand Esc back. Only marks — so
 * it is safe synchronously, ahead of anything queued: what the cancel does to
 * the session runs on the chain (applyCancel), where it cannot interleave
 * with a press or a release. Its polish, if one is in flight, is abandoned
 * here, not when the chain gets to it. The generation, or null when nothing
 * was cancellable.
 */
function markCancel(fromTrigger: boolean): number | null {
  const g = cancellable;
  if (g === null || !cancels.cancel(g)) return null;
  cancellable = null;
  armCancel(false);
  if (polishing?.gen === g) polishing.ctl.abort();
  // Where it was: still recording, released but not settled, or already
  // in its delivery (neither).
  log.info("voice-typing: cancelled (Escape)", {
    capturing: g === gen && capturing,
    busy: g === gen && busy,
    fromTrigger,
  });
  return g;
}

/** Esc from Rust: the global shortcut, or the Windows keyboard hook under the
 *  held trigger (`fromTrigger`, see CancelPayload). */
function onEscape(fromTrigger: boolean): void {
  const marked = markCancel(fromTrigger);
  onPttChain(
    "escape cancel",
    async () => {
      // Nothing was cancellable when the key came, but a press queued ahead
      // of it may have armed a dictation since (the Esc raced its arming).
      const g = marked ?? markCancel(fromTrigger);
      if (g !== null) await applyCancel(g);
      // The hook swallowed this Esc under the held trigger, which turns the
      // hold into a chord whose release Rust never reports. Settle that
      // key-up here: a no-op after a cancel in hold mode (down is already
      // false), the re-arm in toggle mode, and — when there was nothing to
      // cancel — the plain stop that key used to be.
      if (fromTrigger) await onPtt(false);
    },
    { fromTrigger },
  );
}

/** What an Esc does to its dictation. On the chain, so the press that started
 *  it (or its release) has finished first. */
async function applyCancel(g: number): Promise<void> {
  // A newer press owns the session and the overlay — it already withdrew g's
  // offer, and g's delivery will drop the text — or g's start failed.
  if (gen !== g || !cancels.isCancelled(g)) return;
  // Hold mode: the trigger's key-up is now a no-op. Toggle mode and the
  // tray: the next press starts a fresh dictation.
  down = false;
  clearTimeout(hideTimer);
  clearTimeout(cancelTimer);
  // The window follows what this dictation cost: the longer it ran, the longer
  // the one click that brings it back stays reachable. The overlay is told, so
  // its pill fades with the same clock.
  cancelUndoMs = undoWindowMs(pressedAt ? (releasedAt || Date.now()) - pressedAt : 0);
  cancelTimer = setTimeout(expireCancel, cancelUndoMs);
  await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "cancelled", undoMs: cancelUndoMs });
  if (capturing) {
    // A release with no tail, whether or not the dictation has settled
    // meanwhile (a server close can do that with the mic still open). The
    // recognizer still answers what it heard: that is what Undo brings back.
    clearTimeout(capTimer);
    clearTimeout(capWarnTimer);
    releasedAt = Date.now();
    await stopCapture({ tail: false });
  }
  // Still open: it settles like any released dictation, and its delivery
  // holds the text (as does one already under way).
  if (busy) waitForSettle();
}

/** A cancelled dictation's delivery reached its text: keep it on offer,
 *  recover it now (Undo was asked before it settled), or drop it. `gateText`
 *  travels with it for the recovery's polish gate (see polishForPaste). */
async function holdCancelled(
  g: number,
  text: string,
  polished: boolean,
  gateText: string,
): Promise<void> {
  const verdict = cancels.settle(g, text, polished, gateText);
  log.info("voice-typing: cancelled dictation held", { chars: text.length, verdict });
  if (verdict === "recover") {
    await deliverRecovered(g, text, polished, gateText);
  } else if (verdict === "discard") {
    // Its offer was already gone when it settled (the window closed, or a new
    // press took the overlay), so this is where the text arrives.
    keepDiscarded(text, g);
  } else if (verdict === "hold" && gen === g) {
    // Put the Undo back on screen in case a "polishing" sent just before the
    // Esc reached the overlay after the "cancelled" that followed it — with
    // this offer's own window, not the floor.
    await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "cancelled", undoMs: cancelUndoMs });
  }
}

/** The overlay's Undo: the cancelled dictation goes to the clipboard — now if
 *  it has settled, otherwise the moment it does (see holdCancelled). */
async function onUndoCancel(): Promise<void> {
  const r = cancels.undo();
  if (r.kind === "none") return;
  clearTimeout(cancelTimer);
  log.info("voice-typing: cancel undone", { settled: r.kind === "now" });
  if (r.kind === "wait") {
    // The "finalizing" spinner until it settles.
    if (gen === r.gen) await emitEvent(VOICE_TYPING_SESSION_EVENT, { phase: "stop" });
    return;
  }
  await enqueueRecovery(r.gen, r.text, r.polished, r.gateText);
}

/** Queue a recovery behind every earlier delivery, so the clipboard ends on
 *  the most recent text. */
function enqueueRecovery(
  g: number,
  text: string,
  polished: boolean,
  gateText: string,
): Promise<void> {
  deliveryChain = deliveryChain
    .then(() => deliverRecovered(g, text, polished, gateText))
    .catch((error) => log.error("voice-typing: recovery failed", { error: String(error) }));
  return deliveryChain;
}

/**
 * Undo's delivery: the clipboard and the history, never a paste — seconds
 * have passed, the caret may have moved, and the click that asked for it
 * landed on the overlay. Polished first unless the polish pass already ran to
 * its end, so it reads as it would have; when that pass breaks, the overlay
 * says the text went out as dictated, as `deliver` does. Runs on
 * `deliveryChain`. An explicit copy, so Rust calls off any clipboard restore
 * still pending from an earlier insert: the recovered text stays.
 */
async function deliverRecovered(
  g: number,
  text: string,
  polished: boolean,
  gateText: string,
): Promise<void> {
  let out = text;
  let outcome: PolishOutcome = "off";
  let polishStyle: PolishedStyle | undefined;
  if (text && !polished) {
    ({
      text: out,
      outcome,
      polishStyle,
    } = await polishForPaste(text, g, { recovering: true, gateText }));
  }
  if (out) {
    try {
      await ipc.copyToClipboard({ text: out });
    } catch (e) {
      log.error("voice-typing: recovered copy failed", { error: String(e) });
    }
    recordEntry(out, genAudio.get(g) ?? null, { polishStyle });
    genAudio.delete(g);
    log.info("voice-typing: recovered to clipboard", { chars: out.length });
  } else {
    dropGenAudio(g);
  }
  if (gen !== g) return;
  await emitEvent(VOICE_TYPING_SESSION_EVENT, {
    phase: "done",
    message: recoveredMessage({ text: out, outcome }),
    text: out,
    regionBlocked: outcome === "regionBlocked",
  });
  scheduleHide(outcome === "regionBlocked" ? REGION_NOTICE_EXTRA_MS : 0);
}

/** The Undo offer ran out: the text goes nowhere but the history, and the
 *  overlay comes down unless a newer dictation owns it. */
function expireCancel(): void {
  const dropped = cancels.expire();
  if (!dropped) return;
  log.info("voice-typing: cancelled dictation discarded", { reason: "undo window closed" });
  if (dropped.settled) keepDiscarded(dropped.text, dropped.gen);
  if (gen === dropped.gen) {
    hideOverlay().catch((error) =>
      log.warn("voice-typing: cancel hide failed", { error: String(error) }),
    );
  }
}

/** A new press withdraws the Undo offer (see startSession). */
function dropCancel(): void {
  clearTimeout(cancelTimer);
  const dropped = cancels.supersede();
  if (dropped) {
    log.info("voice-typing: cancelled dictation discarded", { reason: "new press" });
    // One still settling arrives through holdCancelled's "discard".
    if (dropped.settled) keepDiscarded(dropped.text, dropped.gen);
  }
}

/**
 * A cancelled dictation nobody brought back still reaches the history (#640).
 *
 * Nothing is delivered — no paste, no clipboard, the Undo is over — but the
 * history line is then the only copy of what was said, and losing six minutes
 * of speech to a stray Esc is worse than a line the user can delete. Recorded
 * as dictated: polish is a model call for text the user did not ask to keep,
 * and the entry's `cancelled` flag already says it never left Parley.
 *
 * Fire-and-forget like the delivered append, and silent on empty text, so a
 * cancel that heard nothing writes nothing.
 */
function keepDiscarded(text: string, g: number): void {
  if (!text.trim()) {
    dropGenAudio(g);
    return;
  }
  recordEntry(text, genAudio.get(g) ?? null, { outcome: "cancelled" });
  genAudio.delete(g);
  log.info("voice-typing: discarded dictation kept", { chars: text.length });
}

/** Generation `g` ended with no line: its recording goes. */
function dropGenAudio(g: number): void {
  const audioId = genAudio.get(g);
  genAudio.delete(g);
  if (audioId) releaseAudio(audioId, true);
}

// ── Learn from an in-place correction ───────────────────────────────────────
//
// We pasted; the user fixed a word we got wrong; Rust — watching only that one
// field, only for a minute — reports the settled value. The diff is computed
// here, offered once in the overlay, and forgotten unless the user says yes.

/** Corrections already counted toward silent learning, per dictation
 *  (`gen` + pair). Bounded: cleared past 200, which only forgets old gens. */
const countedCorrections = new Set<string>();

/** The observation the current dictation owns. `rearmsLeft` lets a rejected
 *  candidate re-arm with a fresh baseline — a target app that transforms the
 *  paste (smart quotes, autocapitalize) or an unrelated multi-word edit would
 *  otherwise spend the single Rust event and go deaf to the real correction. */
let observation: { insertedText: string; sessionGen: number; rearmsLeft: number } | null = null;

/**
 * Ask Rust to watch the field we just pasted into. Each armed observation
 * reports AT MOST ONE candidate; `sessionGen` pins the dictation it belongs
 * to: a new one starting while the setup is in flight makes this stale.
 */
async function observePastedField(text: string, sessionGen: number): Promise<void> {
  // 3 re-arms, not fewer: in Chromium-family fields the paste itself lands as
  // a replace (never matching Rust's splice check), so the first candidate of
  // EVERY dictation is a rejected paste-landing that costs one re-arm.
  observation = { insertedText: text, sessionGen, rearmsLeft: 3 };
  await armObservation();
}

async function armObservation(): Promise<void> {
  stopObserving();
  if (!observation || gen !== observation.sessionGen) return;
  let started = false;
  try {
    started = await ipc.observePastedField({
      insertedText: observation.insertedText,
    });
  } catch (e) {
    log.warn("voice-typing: observe_pasted_field failed", { error: String(e) });
    return;
  }
  if (!started) {
    // Rust already logged why (no AX trust, no foreground app, UI Automation
    // unavailable). Note it here too so the TS log tells the whole story.
    log.info("voice-typing: field observation not armed");
    return;
  }
  if (gen !== observation.sessionGen) return;
  const un = await listenEvent<CorrectionCandidatePayload>(CORRECTION_CANDIDATE_EVENT, (e) => {
    stopObserving(); // one candidate per observation, then we're done listening
    onCorrectionCandidate(e.payload).catch((error) =>
      log.warn("voice-typing: correction candidate failed", { error: String(error) }),
    );
  });
  // listen() resolves asynchronously — a dictation that started meanwhile owns
  // the overlay now, so drop this subscription instead of leaking it.
  if (observation && gen === observation.sessionGen) correctionUnlisten = un;
  else un();
}

function stopObserving(): void {
  correctionUnlisten?.();
  correctionUnlisten = null;
}

async function onCorrectionCandidate(p: CorrectionCandidatePayload): Promise<void> {
  // A candidate from a dictation the user has already moved past must not
  // hijack the overlay — it may be showing the NEXT dictation's live text
  // right now. Rust's generation guard covers most of this, but a candidate
  // emitted just before the next paste can still arrive after startSession.
  if (!observation || gen !== observation.sessionGen) {
    log.info("voice-typing: correction candidate dropped (stale dictation)");
    return;
  }
  // The ignore counter (and the write that may follow) only mean something once
  // this window has read the dictionary file.
  await whenDictionaryReady();
  // Anchored to the user's known terms, so a one-character fix inside a name
  // is learned as the whole name (see detectCorrection).
  const hit = detectCorrection(
    p.baseline,
    p.current,
    p.insertedText,
    recognitionTerms(useStore.getState().settings),
  );
  if (!hit) {
    log.info("voice-typing: correction candidate rejected by diff", {
      baselineChars: p.baseline.length,
      currentChars: p.current.length,
      insertedChars: p.insertedText.length,
    });
    // Watch again from the field's CURRENT state — the change we just rejected
    // becomes part of the new baseline, so a real one-word fix can still land.
    if (observation && gen === observation.sessionGen && observation.rearmsLeft > 0) {
      observation.rearmsLeft -= 1;
      await armObservation();
    }
    return;
  }
  // Declined twice already — the answer isn't going to change.
  if (isIgnoredTwice(hit.from, hit.to)) {
    log.info("voice-typing: correction candidate suppressed (ignored twice)");
    return;
  }
  // Counted once per dictation: the field watcher re-arms within one
  // dictation, and an app that rewrites pasted text itself (autocorrect,
  // smart quotes) would otherwise "repeat" the same correction there.
  const pairKey = `${observation.sessionGen}\u0000${hit.from}\u0000${hit.to}`;
  if (countedCorrections.has(pairKey)) {
    log.info("voice-typing: correction candidate already counted for this dictation");
    return;
  }
  countedCorrections.add(pairKey);
  if (countedCorrections.size > 200) countedCorrections.clear();
  // The same fix a second time, never declined: learn it without asking.
  if (noteCorrection(hit.from, hit.to) === "learn") {
    await learnSilently(hit);
    return;
  }
  log.info("voice-typing: correction candidate", { chars: hit.from.length });
  await showSuggestion(hit);
}

/** Add a correction the user has now made twice, and say so quietly: the
 *  overlay comes back with the "added" confirmation and its undo, never the
 *  question. */
async function learnSilently(hit: { from: string; to: string }): Promise<void> {
  cancelSuggestion();
  clearTimeout(hideTimer);
  const added = addEntry({ phrase: hit.to, variants: [hit.from], source: "correction" });
  if (!added) return;
  lastAdd = added;
  log.info("voice-typing: correction learned without asking", { chars: hit.from.length });
  suggestActionUnlisten = await listenEvent<SuggestActionPayload>(SUGGEST_ACTION_EVENT, (e) =>
    onSuggestAction(e.payload.action),
  );
  await showOverlay();
  await emitEvent(SUGGEST_EVENT, { ...hit, learned: true } satisfies SuggestPayload);
  suggestTimer = setTimeout(() => {
    hideSuggestion().catch((error) =>
      log.warn("voice-typing: learned dwell hide failed", { error: String(error) }),
    );
  }, SUGGEST_ADDED_MS);
}

/** Bring the overlay back with the question bubble, and give the user 8 s. */
async function showSuggestion(hit: { from: string; to: string }): Promise<void> {
  cancelSuggestion();
  // A candidate can settle before the last dictation's overlay has been ordered
  // out — that pending hide would take the question down with it.
  clearTimeout(hideTimer);
  suggestion = hit;
  lastAdd = null;
  suggestActionUnlisten = await listenEvent<SuggestActionPayload>(SUGGEST_ACTION_EVENT, (e) =>
    onSuggestAction(e.payload.action),
  );
  await showOverlay();
  await emitEvent(SUGGEST_EVENT, hit);
  await register(SUGGEST_SHORTCUT, (event) => {
    if (event.state === "Pressed") onSuggestAction("add");
  })
    .then(() => {
      suggestShortcutOn = true;
    })
    .catch((error) =>
      // Another app owns ⌥↩ — the buttons still work.
      log.warn("voice-typing: suggest shortcut register failed", { error: String(error) }),
    );
  suggestTimer = setTimeout(() => {
    // Silence is not an answer: hide, but never count it as an ignore.
    hideSuggestion().catch((error) =>
      log.warn("voice-typing: suggest timeout hide failed", { error: String(error) }),
    );
  }, SUGGEST_TIMEOUT_MS);
}

function onSuggestAction(action: SuggestActionPayload["action"]): void {
  if (action === "add") {
    acceptSuggestion();
    return;
  }
  if (action === "ignore" && suggestion) {
    // Only an explicit dismissal counts — twice and we stop offering this pair.
    recordIgnore(suggestion.from, suggestion.to);
  }
  if (action === "undo" && lastAdd) {
    if (lastAdd.kind === "entry") removeEntry(lastAdd.entryId);
    else removeVariant(lastAdd.entryId, lastAdd.variant);
    lastAdd = null;
  }
  hideSuggestion().catch((error) =>
    log.warn("voice-typing: suggest hide failed", { action, error: String(error) }),
  );
}

/** Write the correction, then hold the confirmation (with undo) for a beat. */
function acceptSuggestion(): void {
  if (!suggestion) return;
  const { from, to } = suggestion;
  suggestion = null;
  lastAdd = addEntry({ phrase: to, variants: [from], source: "correction" });
  clearTimeout(suggestTimer);
  // ⌥↩ has done its job; the undo is a click.
  void unregisterSuggestShortcut();
  emitEvent(SUGGEST_STATE_EVENT, { state: "added" }).catch((error) =>
    log.warn("voice-typing: suggest added emit failed", { error: String(error) }),
  );
  suggestTimer = setTimeout(() => {
    hideSuggestion().catch((error) =>
      log.warn("voice-typing: suggest dwell hide failed", { error: String(error) }),
    );
  }, SUGGEST_ADDED_MS);
}

/** Take the bubble away and put the overlay back to sleep. */
async function hideSuggestion(): Promise<void> {
  cancelSuggestion();
  await emitEvent(SUGGEST_STATE_EVENT, { state: "hidden" }).catch((error) =>
    log.warn("voice-typing: suggest hidden emit failed", { error: String(error) }),
  );
  await hideOverlay();
}

/** Drop every side effect the bubble owns — timers, the global shortcut, the
 *  action listener — without touching the overlay window itself. */
function cancelSuggestion(): void {
  clearTimeout(suggestTimer);
  suggestTimer = undefined;
  suggestion = null;
  lastAdd = null;
  suggestActionUnlisten?.();
  suggestActionUnlisten = null;
  void unregisterSuggestShortcut();
}

async function unregisterSuggestShortcut(): Promise<void> {
  if (!suggestShortcutOn) return;
  suggestShortcutOn = false;
  await unregister(SUGGEST_SHORTCUT).catch((error) =>
    log.warn("voice-typing: suggest shortcut unregister failed", { error: String(error) }),
  );
}
