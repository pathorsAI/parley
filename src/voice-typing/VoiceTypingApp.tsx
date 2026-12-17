import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AudioLines, Check, Loader2, Mic, Sparkles, WifiOff, X } from "lucide-react";
import { preloadZhConverter } from "../lib/zhConvert";
import { normalizeTranscriptText } from "../lib/textNormalize";
import { useI18n } from "../i18n";
import { failureMessageKey } from "../lib/transcription/errors";
import { useThemePreference } from "../lib/theme";
import { formatChordLabel, modChordCap } from "../lib/commands/format";
import { log } from "../lib/log";
import { isTauri } from "../lib/platform";
import { sameHitRects, toHitRects, type HitRect } from "../lib/voiceTyping/hitRegions";
import { SessionTranscript } from "../lib/voiceTyping/transcript";
import { donePill, formatCountdown, REGION_NOTICE_EXTRA_MS } from "../lib/voiceTyping/overlay";
import {
  CANCEL_ACTION_EVENT,
  CANCEL_UNDO_MS,
  type CancelActionPayload,
} from "../lib/voiceTyping/cancel";
import {
  SUGGEST_ACTION_EVENT,
  SUGGEST_EVENT,
  SUGGEST_STATE_EVENT,
  type SuggestActionPayload,
  type SuggestPayload,
  type SuggestStatePayload,
} from "../lib/voiceTyping/suggestEvents";
import * as ipc from "../lib/ipc/commands";
import {
  AUDIO_LEVEL_EVENT,
  TRANSCRIPT_SEGMENT_EVENT,
  VOICE_TYPING_SESSION_EVENT,
  createListenerScope,
  emitEvent,
  listenEvent,
} from "../lib/ipc/events";

const BAR_COUNT = 20;
const BAR_FLOOR = 0.05;
/** Perceptual gain on the mic level before it drives the bars. `level` is a raw
 *  peak ratio (peak / 32767) that sits low for normal speech, so without a lift
 *  the bars barely leave the floor. Applied on top of the sqrt curve. */
const LEVEL_GAIN = 1.7;
/** Tallest a bar can draw, in px (the pill grows to fit — see the bars row). */
const BAR_MAX_PX = 22;
const WAVE_PROFILE = [
  0.28, 0.44, 0.62, 0.38, 0.72, 0.5, 0.86, 0.64, 0.95, 0.74, 0.74, 0.95, 0.64, 0.86, 0.5, 0.72,
  0.38, 0.62, 0.44, 0.28,
];

/** Once delivered, hold the confirmation fully visible this long, then fade out
 *  over FADE_MS. The sum must land at/before the host's HIDE_DELAY_MS so the
 *  window is already invisible when it's ordered out (no abrupt pop). */
const DONE_DWELL_MS = 2150;
const FADE_MS = 450;

/** listening = recording; finalizing = waiting for the STT's answer to the
 *  release; cancelled = Esc called it off, and Undo is on offer until the host
 *  takes the overlay down (see cancel.ts); done = delivered (or nothing was
 *  heard — see `verdict`). */
/** `polishing` is a second, longer wait after `finalizing`: the transcript has
 *  settled and is being cleaned up by the model before it is pasted. It gets
 *  its own phase rather than reusing `finalizing` because it is the only part
 *  of the pipeline the user waits a noticeable beat for, and a spinner that
 *  does not say why reads as a hang. */
type Phase = "listening" | "finalizing" | "polishing" | "retranscribing" | "cancelled" | "done";

/** Report a bubble button back to the host, which owns every decision. */
function suggestAct(action: SuggestActionPayload["action"]): void {
  emitEvent(SUGGEST_ACTION_EVENT, { action } satisfies SuggestActionPayload).catch((error) =>
    log.warn("voice typing overlay: suggest action emit failed", {
      action,
      error: String(error),
    }),
  );
}

/** Report the cancelled pill's Undo to the host, which owns every decision. */
function cancelAct(action: CancelActionPayload["action"]): void {
  emitEvent(CANCEL_ACTION_EVENT, { action } satisfies CancelActionPayload).catch((error) =>
    log.warn("voice typing overlay: cancel action emit failed", {
      action,
      error: String(error),
    }),
  );
}

/** This load of the page, and its running count of hit reports. The native
 *  command is async, so two reports a frame apart can be stored in either
 *  order; the count lets it drop the older one, and the page id tells it a
 *  reload started counting over (HitReport in voice_typing.rs). Without them
 *  a stale layout could stick: an unchanged layout is never sent again. */
const HIT_PAGE = Math.floor(Math.random() * 2 ** 32);
let hitSeq = 0;

/** Tell the native side which parts of this window catch clicks (see
 *  hitRegions.ts); everywhere else passes them through to the app behind.
 *  Outside Tauri (`bun run dev` in a browser) there is no window to make
 *  click-through, so nothing is sent. */
function sendHitRects(rects: HitRect[]): void {
  if (!isTauri()) return;
  hitSeq += 1;
  ipc.setVoiceOverlayHitRects({ rects, page: HIT_PAGE, seq: hitSeq }).catch((error) =>
    log.warn("voice typing overlay: hit rects report failed", {
      count: rects.length,
      error: String(error),
    }),
  );
}

/** Every bar already rests on the floor: nothing left to decay. */
function barsSettled(bars: readonly number[]): boolean {
  return bars.every((b) => b <= BAR_FLOOR);
}

/** Decay the waveform bars toward the floor (extracted to keep nesting shallow).
 *  Returns the SAME array once every bar is on the floor, so a settled
 *  waveform costs no re-render. */
function decayBars(bars: number[]): number[] {
  if (barsSettled(bars)) return bars;
  return bars.map((b) => Math.max(BAR_FLOOR, b * 0.8));
}

/** Convert the current mic level into a full instantaneous waveform, not history. */
function instantWaveform(level: number): number[] {
  const energy = Math.min(1, Math.sqrt(Math.max(0, level)) * LEVEL_GAIN);
  const lift = BAR_FLOOR + energy * (1 - BAR_FLOOR);

  return WAVE_PROFILE.map((shape, index) => {
    const ripple = 0.08 * Math.sin(energy * Math.PI * 2 + index * 1.7);
    return Math.max(BAR_FLOOR, Math.min(1, lift * (0.24 + shape * 0.76 + ripple)));
  });
}

function bubbleText(
  error: string | null,
  showRegionNotice: boolean,
  text: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  // The host's start blocks ("no-key", …) and the backend's failure codes
  // share this channel; anything else gets the generic line.
  if (error) return t(failureMessageKey("voiceTyping", error));
  if (showRegionNotice) return t("ai.error.regionBlocked");
  return text;
}

function bubbleClassName(error: string | null, showRegionNotice: boolean): string {
  if (error) return "bg-destructive text-white";
  if (showRegionNotice) return "bg-warning text-warning-foreground";
  return "bg-foreground text-background";
}

function iconForPhase(phase: Phase) {
  if (phase === "polishing") return <Sparkles className="size-2.5 animate-pulse" />;
  if (phase === "finalizing") return <Loader2 className="size-2.5 animate-spin" />;
  if (phase === "retranscribing") return <AudioLines className="size-2.5 animate-pulse" />;
  if (phase === "cancelled") return <X className="size-2.5" strokeWidth={3} />;
  if (phase === "done") return <Check className="size-2.5" strokeWidth={3} />;
  return <Mic className="size-2.5" />;
}

/**
 * The floating dictation overlay. Listens to the same realtime transcription
 * events as a meeting (tagged source "voice-typing") and normalizes them for
 * display (Simplified → Traditional, then the user's phrase dictionary). It is
 * display only: the host keeps its own transcript of the same events and
 * delivers from that, then tells this window what it delivered on `done` —
 * the text, polished or not, and a verdict. From then on the pill is frozen on
 * exactly that. A waveform tracks the live mic level while listening.
 *
 * It also renders the "add this correction to the dictionary?" bubble the host
 * pushes here after the user fixes a word in the app they pasted into.
 */
export const VoiceTypingApp = () => {
  const { t } = useI18n();
  useThemePreference(); // so `foreground`/`background` reflect the user's theme
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>("listening");
  // How long the Undo on a cancelled dictation stays on offer: the host sizes
  // it from the dictation's own length (undoWindowMs) and sends it with the
  // "cancelled" phase. The floor stands in until one arrives.
  const [undoMs, setUndoMs] = useState(CANCEL_UNDO_MS);
  const [error, setError] = useState<string | null>(null);
  // Set when the hosted single-dictation cap ended the session: a note shown
  // alongside the (still delivered) transcript so the abrupt stop is explained.
  const [limited, setLimited] = useState(false);
  // The live stream died while the mic stayed open: still recording, and the
  // recording is what gets transcribed. A note, not an error — the user
  // should keep talking.
  const [offline, setOffline] = useState(false);
  // Set on a `done` whose text came from the recording instead of the stream.
  const [fromRecording, setFromRecording] = useState(false);
  // When the hosted per-dictation cap will end this dictation (epoch ms), once
  // the host says it is within its last minute; null otherwise. Drives the
  // small countdown in the waveform pill.
  const [capEndsAt, setCapEndsAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Drives the graceful fade-out of the whole overlay after the closing
  // confirmation has dwelled — reset whenever a new session starts.
  const [fading, setFading] = useState(false);
  // The dictionary suggestion the host asked us to offer, and whether it has
  // been accepted (the confirmation + undo state). Null = no bubble.
  const [suggest, setSuggest] = useState<SuggestPayload | null>(null);
  const [suggestAdded, setSuggestAdded] = useState(false);
  const [bars, setBars] = useState<number[]>(() =>
    Array.from({ length: BAR_COUNT }, () => BAR_FLOOR),
  );

  // What the host said about the delivery (a DoneMessage), null until `done`.
  // It picks the closing confirmation (see donePill): "Inserted", the paste
  // key to press when no paste went out, a note when polish did not come
  // back.
  const [regionBlocked, setRegionBlocked] = useState(false);
  const [verdict, setVerdict] = useState<string | null>(null);

  const transcript = useRef(new SessionTranscript());
  // Set on `done`: the pill shows what was delivered, and a straggling
  // segment (or a conversion still in flight) must not replace it.
  const frozen = useRef(false);
  // The phase as the event handlers see it (they are bound once).
  const phaseRef = useRef<Phase>("listening");
  // Stable per-position keys for the waveform bars (values shift, positions don't).
  const barKeys = useRef(Array.from({ length: BAR_COUNT }, (_, i) => `bar-${i}`));

  // Every block marked `data-overlay-hit` under the root is reported to the
  // native side as a part of this window that catches clicks; the rest of it
  // lets them through. So anything visible the user might click, or click
  // beside, carries the attribute.
  const rootRef = useRef<HTMLDivElement>(null);
  // The last report, so an unchanged layout costs no IPC — the waveform alone
  // re-renders this window many times a second.
  const reportedHits = useRef<HitRect[] | null>(null);
  const reportHits = useRef(() => {});
  reportHits.current = () => {
    const root = rootRef.current;
    if (!root) return;
    // Fading out: nothing on screen is worth catching a click for.
    const boxes = fading
      ? []
      : Array.from(root.querySelectorAll("[data-overlay-hit]"), (el) =>
          el.getBoundingClientRect(),
        );
    const rects = toHitRects(boxes, {
      width: globalThis.innerWidth,
      height: globalThis.innerHeight,
    });
    if (reportedHits.current && sameHitRects(reportedHits.current, rects)) return;
    reportedHits.current = rects;
    sendHitRects(rects);
  };

  // After every render (no deps): a render is what moves a block — the
  // transcript grows, a note comes or goes. A layout effect, so the report
  // goes out before the frame that shows the change is painted.
  useLayoutEffect(() => {
    reportHits.current();
  });

  // …and after what moves blocks without a render: a window resize, and the
  // web font arriving (it changes every line's width).
  useEffect(() => {
    const report = () => reportHits.current();
    let live = true;
    globalThis.addEventListener("resize", report);
    void document.fonts.ready.then(() => {
      if (live) report();
    });
    return () => {
      live = false;
      globalThis.removeEventListener("resize", report);
    };
  }, []);

  // This window must be see-through; the shared stylesheet paints an opaque
  // app background, so strip it for the overlay only.
  useEffect(() => {
    const html = document.documentElement;
    const prevHtml = html.style.background;
    const prevBody = document.body.style.background;
    html.style.background = "transparent";
    document.body.style.background = "transparent";
    const root = document.getElementById("root");
    if (root) root.style.background = "transparent";
    return () => {
      html.style.background = prevHtml;
      document.body.style.background = prevBody;
    };
  }, []);

  const publish = useRef(async () => {});
  publish.current = async () => {
    const report = await transcript.current.report(normalizeTranscriptText);
    if (!report || frozen.current) return;
    setText(report.text);
  };

  // Back to a blank pill: the last dictation's text, verdict, and fade are
  // gone, whatever comes next.
  const resetPresentation = () => {
    setText("");
    setError(null);
    setLimited(false);
    setOffline(false);
    setFromRecording(false);
    setCapEndsAt(null);
    setFading(false);
    setVerdict(null);
    setRegionBlocked(false);
    setSuggest(null);
    setSuggestAdded(false);
  };

  useEffect(() => {
    // listen() resolves asynchronously, so an unmount that lands before it
    // resolves (StrictMode's dev double-mount, any overlay remount) would push
    // the unlisten into an already-drained array — a leaked duplicate listener
    // that double-fires setState for the lifetime of this long-lived window.
    // The listener scope unlistens such late arrivals immediately.
    const listeners = createListenerScope((error) =>
      log.warn("voice typing overlay: listener setup failed", { error: String(error) }),
    );
    const track = listeners.track;

    const enterPhase = (p: Phase) => {
      phaseRef.current = p;
      setPhase(p);
    };

    // Warm the S→T dictionary while the overlay is prewarmed/idle, so the
    // first dictation's publish doesn't stall on the dictionary parse.
    preloadZhConverter();

    track(
      listenEvent(TRANSCRIPT_SEGMENT_EVENT, (e) => {
        const p = e.payload;
        if (frozen.current) return;
        if (!transcript.current.accept(p)) return;
        publish.current().catch((error) =>
          log.warn("voice typing overlay: transcript publish failed", {
            segmentId: p.id,
            error: String(error),
          }),
        );
      }),
    );

    // Only while listening: Rust keeps streaming a short tail of audio after
    // the release, which would otherwise flicker the bars under "finalizing".
    track(
      listenEvent(AUDIO_LEVEL_EVENT, (e) => {
        if (phaseRef.current !== "listening") return;
        if (!transcript.current.owns(e.payload)) return;
        setBars(instantWaveform(e.payload.level));
      }),
    );

    track(
      listenEvent(VOICE_TYPING_SESSION_EVENT, (e) => {
        const ev = e.payload;
        if (ev.phase === "start") {
          transcript.current.reset(ev.session);
          frozen.current = false;
          resetPresentation();
          enterPhase("listening");
          return;
        }
        if (ev.phase === "done") {
          // The host's word on what was delivered: from here the pill shows
          // exactly that (the polished text, when polish ran) and ignores any
          // straggler — before, late tokens kept arriving under a green
          // "Copied" that no longer matched the clipboard, or had nothing on
          // it at all.
          frozen.current = true;
          if (typeof ev.text === "string") setText(ev.text);
          setVerdict(ev.message ?? null);
          setFromRecording(ev.fromRecording === true);
          setRegionBlocked(ev.regionBlocked === true);
          // Every done comes with a fresh hide on the host's side, so it is
          // shown in full again.
          setFading(false);
          enterPhase("done");
          return;
        }
        if (ev.phase === "pasted") {
          // Not a dictation: a clean confirmation of what was typed again.
          resetPresentation();
          frozen.current = true;
          setText(ev.text);
          setVerdict(ev.message);
          enterPhase("done");
          return;
        }
        if (ev.phase === "cancelled") {
          // The host re-sends it in case a "polishing" overtook it; a repeat
          // must not restart the Undo pill's fade clock.
          if (phaseRef.current === "cancelled") return;
          // Undo stays reachable even over a session that had failed.
          setError(null);
          setFading(false);
          setUndoMs(ev.undoMs ?? CANCEL_UNDO_MS);
          enterPhase("cancelled");
          return;
        }
        const { phase: p, message } = ev;
        if (p === "stop") {
          // Also an Undo clicked before the text settled, possibly as the
          // cancelled pill had started to fade.
          setFading(false);
          enterPhase("finalizing");
        } else if (p === "polishing") {
          enterPhase("polishing");
        } else if (ev.phase === "capSoon") {
          setCapEndsAt(Date.now() + ev.capInMs);
        } else if (p === "offline") {
          // Still listening: the waveform keeps moving (Rust meters the mic
          // after the stream is gone), only the note says what changed.
          setOffline(true);
        } else if (p === "retranscribing") {
          setOffline(false);
          enterPhase("retranscribing");
        } else if (p === "limit") {
          // Cap hit while the key was held: the transcript still flushes and
          // pastes; flag the note and fall through the normal settle path.
          setLimited(true);
          enterPhase("finalizing");
        } else if (p === "error") {
          resetPresentation();
          setError(message || "error");
          enterPhase("done");
        }
      }),
    );

    // The host noticed the user fixing a word in whatever they pasted into and
    // is bringing the overlay back to ask about it. The window may still be
    // showing (and fading out) the last dictation — reset that presentation so
    // the question is what's on screen.
    track(
      listenEvent<SuggestPayload>(SUGGEST_EVENT, (e) => {
        resetPresentation();
        setSuggest(e.payload);
        setSuggestAdded(e.payload.learned === true);
        enterPhase("done");
      }),
    );

    track(
      listenEvent<SuggestStatePayload>(SUGGEST_STATE_EVENT, (e) => {
        if (e.payload.state === "added") {
          setSuggestAdded(true);
        } else {
          setSuggest(null);
          setSuggestAdded(false);
        }
      }),
    );

    return listeners.dispose;
  }, []);

  // The countdown's clock: only while one is showing.
  useEffect(() => {
    if (capEndsAt === null || phase !== "listening") return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [capEndsAt, phase]);

  // Let the waveform settle back to the floor when not actively listening —
  // and stop ticking once it has: this window lives as long as the app, hidden
  // most of the time. A new burst of bars (the next dictation) restarts it.
  const settled = barsSettled(bars);
  useEffect(() => {
    if (phase === "listening" || settled) return;
    const id = setInterval(() => setBars(decayBars), 90);
    return () => clearInterval(id);
  }, [phase, settled]);

  // Once delivered, let the confirmation dwell, then fade the overlay out just
  // before the host orders the window hidden. Only a genuine delivery
  // fades: an error also lands on the "done" phase but must stay visible until
  // the session is dismissed (toggle mode has no release to hide it), so never
  // fade an error out from under the user.
  // A suggestion bubble is interactive and lives on the host's own clock — never
  // fade one out from under the user's cursor. A new verdict restarts the dwell,
  // as the host restarts its hide.
  useEffect(() => {
    if (phase !== "done" || error || suggest) return;
    const dwell = DONE_DWELL_MS + (regionBlocked ? REGION_NOTICE_EXTRA_MS : 0);
    const id = setTimeout(() => setFading(true), dwell);
    return () => clearTimeout(id);
  }, [phase, error, suggest, verdict, regionBlocked]);

  // A cancelled dictation is not "done": its Undo stays fully visible for
  // (almost) the whole offer, then fades just before the host takes the
  // overlay down at the end of that dictation's own window (undoMs).
  // Leaving "cancelled" takes that fade back, however the phase changed. The
  // Undo stays clickable until the fade starts, and the host's answer to a
  // click just before it ("polishing" for the recovery's polish, then "done")
  // lands an IPC round trip later — by then the fade may have begun, and the
  // recovery would play out at opacity 0, reading as an Undo that did nothing.
  useEffect(() => {
    if (phase !== "cancelled") return;
    const id = setTimeout(() => setFading(true), undoMs - FADE_MS - 300);
    return () => {
      clearTimeout(id);
      setFading(false);
    };
  }, [phase, undoMs]);

  const showRegionNotice = phase === "done" && regionBlocked;
  const bubble = bubbleText(error, showRegionNotice, text, t);

  // The "done" confirmation, when the verdict has one.
  const pill = phase === "done" && !error ? donePill(verdict) : null;

  let indicatorTone = "bg-primary text-primary-foreground";
  let barTone = "bg-primary";
  if (phase === "listening") {
    indicatorTone = "bg-recording text-white";
    barTone = "bg-recording";
  } else if (phase === "cancelled") {
    // Neutral: nothing is happening and nothing went wrong.
    indicatorTone = "bg-background/25 text-background";
    barTone = "bg-background/40";
  } else if (phase === "done") {
    indicatorTone = "bg-success text-success-foreground";
  }

  return (
    <div
      ref={rootRef}
      className="flex h-screen w-screen select-none flex-col items-center justify-end gap-2 pb-4"
      style={{ opacity: fading ? 0 : 1, transition: `opacity ${FADE_MS}ms ease-in` }}
    >
      {/* Hosted single-dictation cap note: shown above the transcript, which is
          still delivered (unless Esc cancels it — then the Undo is the news).
          Warning tone to read as a limit, not an error. */}
      {limited && !error && phase !== "cancelled" && (
        <div
          data-overlay-hit
          className="rounded-full border border-warning-border bg-warning px-3 py-1 text-center text-[12px] font-medium text-warning-foreground shadow-md"
        >
          {t("voiceTyping.limit")}
        </div>
      )}

      {/* Layer 1 — transcript. Inverted theme colours (foreground bg / background
          text) for high contrast against whatever's behind the overlay. */}
      {bubble && (
        <div
          data-overlay-hit
          className={`flex max-h-[84px] max-w-[420px] flex-col justify-end overflow-hidden rounded-[14px] px-3.5 py-1.5 text-center text-[14px] font-medium leading-snug shadow-md ${
            bubbleClassName(error, showRegionNotice)
          } ${phase === "cancelled" ? "opacity-50" : ""}`}
        >
          {/* Bottom-anchored + clipped: the newest words stay visible while a
              long dictation scrolls older lines off the top, so the preview
              never outgrows the fixed overlay window. */}
          <span>{bubble}</span>
        </div>
      )}

      {/* The live stream died mid-dictation. Warning tone, and no error
          bubble: nothing is lost, the recording goes on, and what to do is
          exactly what the user was doing — keep talking. */}
      {offline && phase === "listening" && !error && (
        <div
          data-overlay-hit
          className="flex max-w-[420px] items-center gap-1.5 rounded-full border border-warning-border bg-warning px-3 py-1 text-center text-[11px] font-medium text-warning-foreground shadow-md"
        >
          <WifiOff className="size-3 shrink-0" />
          {t("voiceTyping.offline")}
        </div>
      )}

      {/* The recording is being transcribed instead of the stream. */}
      {phase === "retranscribing" && !error && (
        <div
          data-overlay-hit
          className="flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground shadow-md"
        >
          <Loader2 className="size-2.5 animate-spin" />
          {t("voiceTyping.retranscribing")}
        </div>
      )}

      {/* Polishing note. The one beat in the pipeline the user actually waits
          for, so it says what it is waiting on rather than spinning silently.
          Primary: processing is what is happening now. */}
      {phase === "polishing" && !error && (
        <div
          data-overlay-hit
          className="flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground shadow-md"
        >
          <Sparkles className="size-2.5 animate-pulse" />
          {t("voiceTyping.polishing")}
        </div>
      )}

      {/* Esc called the dictation off: nothing was pasted, and Undo copies it
          to the clipboard instead. One row, so it never crowds the window.
          The panel is non-activating, so Undo acts on pointer-down rather
          than assuming a focused window's click; the host owns every
          decision. It stops catching clicks as it fades — the offer is
          closing, and a click then would silently do nothing. */}
      {phase === "cancelled" && (
        <div
          data-overlay-hit
          className={`flex items-center gap-1.5 rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background shadow-md ${
            fading ? "pointer-events-none" : ""
          }`}
        >
          <X className="size-2.5" strokeWidth={3} />
          {t("voiceTyping.cancelled")}
          <span className="opacity-60">·</span>
          <button
            type="button"
            tabIndex={-1}
            onPointerDown={(e) => {
              e.preventDefault();
              cancelAct("undo");
            }}
            className="underline underline-offset-2"
          >
            {t("voiceTyping.cancelled.undo")}
          </button>
        </div>
      )}

      {/* The closing confirmation, on the host's word about the delivery (not
          merely because there is text on screen). "Inserted and copied" — the
          text went into the field and stays on the clipboard, so a paste that
          landed nowhere (no field had focus) is one ⌘V away; just "Inserted"
          when the user has the clipboard given back. When no paste
          went out (no Accessibility on macOS, UIPI refusing an elevated
          window on Windows, or Parley's hidden tray window in front after a
          tray Stop) it turns warning and names the paste key: the
          text is on the clipboard — otherwise the user sees nothing appear
          where they were typing and assumes the dictation was lost. A
          dictation whose polish did not come back
          still reads as a success, but says it went out as dictated. One
          row, which stops catching clicks as the pill fades. */}
      {pill && (
        <div
          data-overlay-hit
          className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium shadow-md ${
            pill.tone === "warning"
              ? "border-warning-border bg-warning text-warning-foreground"
              : "border-success-border bg-success text-success-foreground"
          } ${fading ? "pointer-events-none" : ""}`}
        >
          {pill.tone === "success" && <Check className="size-2.5" strokeWidth={3} />}
          {/* Inserted from the recording after the stream broke: the one
              confirmation says so, rather than a second note stacked on it
              (the window has room for one). */}
          {fromRecording && pill.tone === "success"
            ? t("voiceTyping.fromRecording")
            : t(pill.note, { paste: modChordCap("V") })}
        </div>
      )}

      {/* Nothing was heard, so nothing was inserted: say so plainly, instead of
          an empty pill that leaves the user guessing. Neutral, not an error. */}
      {phase === "done" && !error && !suggest && verdict === "empty" && (
        <div
          data-overlay-hit
          className="rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background shadow-md"
        >
          {t("voiceTyping.empty")}
        </div>
      )}

      {/* Undo on a cancelled dictation that had no text to bring back. */}
      {phase === "done" && !error && !suggest && verdict === "nothing" && (
        <div
          data-overlay-hit
          className="rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background shadow-md"
        >
          {t("voiceTyping.cancelled.nothing")}
        </div>
      )}

      {/* Learn-from-correction bubble. Same dark pill language as the
          transcript; the panel is non-activating, so the buttons act on
          pointer-down rather than assuming a focused window's click. Every
          decision (write, undo, ignore, the timers) belongs to the host — this
          only reports which button was hit. */}
      {suggest && !suggestAdded && (
        <div
          data-overlay-hit
          className="flex max-w-[420px] flex-col items-center gap-1.5 rounded-[14px] bg-foreground px-3.5 py-2 text-background shadow-md"
        >
          <span className="text-center text-[13px] font-medium leading-snug">
            {t("dict.suggest.question", { from: suggest.from, to: suggest.to })}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onPointerDown={() => suggestAct("add")}
              className="flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground"
            >
              {t("dict.suggest.add")}
              {/* The cap for host.ts's SUGGEST_SHORTCUT ("Alt+Enter"), computed
                  rather than translated: a keycap is not prose, and as a
                  dictionary string it spelled the mac "⌥" and "↩" in BOTH
                  locales — two keys a Windows user does not have. */}
              <span className="opacity-70">{formatChordLabel({ alt: true, key: "Enter" })}</span>
            </button>
            <button
              type="button"
              onPointerDown={() => suggestAct("ignore")}
              className="rounded-full bg-background/15 px-2.5 py-0.5 text-[11px] font-medium text-background"
            >
              {t("dict.suggest.ignore")}
            </button>
          </div>
        </div>
      )}

      {/* Accepted: confirm it landed, and keep an undo within reach for a beat. */}
      {suggest && suggestAdded && (
        <div
          data-overlay-hit
          className="flex items-center gap-1.5 rounded-full border border-success-border bg-success px-2.5 py-0.5 text-[11px] font-medium text-success-foreground shadow-md"
        >
          <Check className="size-2.5" strokeWidth={3} />
          {suggest.learned
            ? t("dict.suggest.learned", { from: suggest.from, to: suggest.to })
            : t("dict.suggest.added")}
          <span className="opacity-60">·</span>
          <button
            type="button"
            onPointerDown={() => suggestAct("undo")}
            className="underline underline-offset-2"
          >
            {t("dict.suggest.undo")}
          </button>
        </div>
      )}

      {/* Layer 2 — audio waver pill: same inverted bg as the transcript, with a
          small state indicator. Recording red while dictation is live, primary
          while finalizing/polishing, success once done. */}
      <div
        data-overlay-hit
        className="flex items-center gap-2 rounded-full bg-foreground px-3 py-1.5 shadow-md"
      >
        <div
          className={`grid size-4 place-items-center rounded-full transition-colors ${indicatorTone}`}
        >
          {iconForPhase(phase)}
        </div>
        {/* The hosted cap's last minute, counted down quietly beside the
            waveform: nothing is in the way of a normal dictation, and a long
            one is not cut off without warning. */}
        {capEndsAt !== null && phase === "listening" && (
          <span
            className="text-[11px] font-medium tabular-nums text-background/80"
            title={t("voiceTyping.capCountdown", { time: formatCountdown(capEndsAt - now) })}
          >
            {formatCountdown(capEndsAt - now)}
          </span>
        )}
        <div className="flex h-6 items-center gap-[2px]">
          {bars.map((b, i) => (
            <span
              key={barKeys.current[i]}
              className={`w-[2px] rounded-full ${barTone}`}
              style={{ height: `${Math.max(2, Math.round(b * BAR_MAX_PX))}px` }}
            />
          ))}
        </div>
      </div>
    </div>
  );
};
