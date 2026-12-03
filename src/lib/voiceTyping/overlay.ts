//! Lifecycle for the floating voice-typing overlay window: a transparent,
//! always-on-top, non-focusing panel pinned to the bottom-centre of the display
//! the mouse pointer sits on. Created once (hidden) and shown/repositioned per
//! dictation. Only what it draws catches clicks; the transparent rest of the
//! window passes them to the app behind (macOS — see hitRegions.ts).

import { isTauri } from "../tauriEvents";
import { log } from "../log";
import type { TranslationKey } from "../../i18n/messages";
import type { PolishOutcome } from "./polish";

const LABEL = "voice-typing";
const WIDTH = 460;
/**
 * The overlay's content is a bottom-anchored stack (VoiceTypingApp), and this
 * is its budget. With 16 px of bottom padding and 8 px gaps, the common states
 * fit: done with a full three-line transcript is 16 + 36 pill + 22.5 note +
 * 84 transcript + 2 × 8 = 174.5 px, polishing 172.5 px, a two-line dictionary
 * suggestion about 138 px. Only the rare hosted-cap note overflows; the
 * transcript bubble (overflow-hidden) then gives up about a line — it is
 * still pasted whole. There used to be a "Parley" wordmark under the pill;
 * its 30 px squeezed every done state, so it went.
 */
const HEIGHT = 180;
/** Gap above the bottom of the WORK AREA (sits low, just clearing the Dock). */
const BOTTOM_MARGIN = 64;

let ensuring: Promise<void> | null = null;

/**
 * Pre-create the overlay (hidden) at startup so its webview is mounted and
 * already subscribed to the session/transcript events before the first key
 * press — otherwise the first dictation races the window load.
 */
export async function prewarmOverlay(): Promise<void> {
  await ensureOverlay();
}

/** Create the overlay window once (hidden). Idempotent. */
async function ensureOverlay(): Promise<void> {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  if (await WebviewWindow.getByLabel(LABEL)) return;
  if (ensuring) return ensuring;
  ensuring = (async () => {
    const win = new WebviewWindow(LABEL, {
      url: "index.html#voice-typing",
      title: "Parley Voice Typing",
      width: WIDTH,
      height: HEIGHT,
      transparent: true,
      decorations: false,
      // NOTE: no `alwaysOnTop` — Tauri's implementation re-manages the window
      // level/collection-behaviour and fights our native present_voice_overlay
      // (which sets a screen-saver level + canJoinAllSpaces|fullScreenAuxiliary
      // so the overlay floats over full-screen apps).
      skipTaskbar: true,
      shadow: false,
      resizable: false,
      // Don't steal focus from the app the user is typing into.
      focus: false,
      // Windows: WS_EX_NOACTIVATE from creation, which tao then keeps through
      // its own style rewrites. macOS: it only shapes the TaoWindow, and
      // present_voice_overlay swaps that class for NSPanel anyway. NEVER call
      // setFocusable (or any other window-flag setter) on this window at
      // runtime: after the swap tao would read an ivar NSPanel does not have,
      // and on Windows the setter hides the window and strips its ex-styles
      // (see imp::present_overlay in voice_typing.rs).
      focusable: false,
      // The panel never activates Parley (voice_typing.rs, prevent_activation),
      // so every click on it is a first mouse in a non-key window of an
      // inactive app — and WKWebView drops those unless it accepts first
      // mouse. Without this the suggestion buttons stop receiving pointerdown.
      acceptFirstMouse: true,
      visible: false,
    });
    await new Promise<void>((resolve) => {
      win.once("tauri://created", () => resolve());
      win.once("tauri://error", (e) => {
        log.error("voice-typing: overlay create error", { error: String(e) });
        resolve();
      });
    });
  })();
  try {
    await ensuring;
  } finally {
    ensuring = null;
  }
}

/** The bits of Tauri's `Monitor` the geometry needs (physical px + scale). */
export type MonitorGeometry = {
  position: { x: number; y: number };
  size: { width: number; height: number };
  /**
   * Tauri's `Monitor.workArea` (@tauri-apps/api 2.11): the display minus the
   * taskbar / Dock / menu bar, in physical px. Optional because callers that
   * only hold raw display bounds are still valid input — see
   * bottomCenterPhysical for what happens then.
   */
  workArea?: {
    position: { x: number; y: number };
    size: { width: number; height: number };
  };
  scaleFactor: number;
};

/**
 * Bottom-centre of `mon`'s WORK AREA for the WIDTH×HEIGHT (logical px) overlay,
 * returned in PHYSICAL px.
 *
 * Physical rather than logical because Tauri converts a logical position using
 * the window's CURRENT scale factor — which is still the old display's while
 * the overlay is being moved onto another one. On a mixed-DPI setup (Retina +
 * external 1x) that lands it at double/half the intended offset. Monitor
 * geometry is already physical, so doing the whole calculation there sidesteps
 * the conversion.
 *
 * The work area, not the full display: BOTTOM_MARGIN clears a default Windows
 * taskbar but not a taller one, nor one stacked two rows deep, so measuring
 * from the screen bottom could leave the pill behind it. Displays that report
 * no work area fall back to their full bounds — the old behaviour — rather than
 * having a taskbar height guessed for them.
 */
export function bottomCenterPhysical(mon: MonitorGeometry): { x: number; y: number } {
  const scale = mon.scaleFactor || 1;
  const area = mon.workArea ?? { position: mon.position, size: mon.size };
  return {
    x: Math.round(area.position.x + (area.size.width - WIDTH * scale) / 2),
    y: Math.round(area.position.y + area.size.height - (HEIGHT + BOTTOM_MARGIN) * scale),
  };
}

/**
 * The monitor whose PHYSICAL bounds contain the physical point `(x, y)`, or
 * null when the point sits in no display's rectangle.
 *
 * We do this hit-test ourselves rather than calling Tauri's `monitorFromPoint`
 * because the two APIs speak different coordinate spaces: `cursorPosition()`
 * returns a PhysicalPosition, while `monitorFromPoint` bottoms out in
 * `CGDisplayBounds`, which is LOGICAL points. On any Retina display the
 * physical cursor position is roughly double the logical one, so it lands
 * outside every display's logical rectangle and the lookup returns null —
 * silently dropping the overlay onto the fallback (main-window) display for
 * the whole bottom-right ~3/4 of the screen. `availableMonitors()` reports
 * physical geometry, so comparing there needs no unit conversion at all.
 *
 * Exported for tests.
 */
export function monitorContaining<T extends MonitorGeometry>(
  monitors: T[],
  x: number,
  y: number,
): T | null {
  return (
    monitors.find(
      (m) =>
        x >= m.position.x &&
        x < m.position.x + m.size.width &&
        y >= m.position.y &&
        y < m.position.y + m.size.height,
    ) ?? null
  );
}

/**
 * The display the mouse pointer is on. That — not `currentMonitor()`, which
 * reports where the MAIN WINDOW happens to live — is the screen the user is
 * looking at when they start dictating. Resolved once per dictation (see
 * showOverlay), so moving the mouse mid-sentence leaves the overlay put.
 *
 * Falls back to the old main-window/primary display when the pointer can't be
 * located: a misplaced overlay still beats no overlay.
 */
async function overlayMonitor(): Promise<MonitorGeometry | null> {
  const { currentMonitor, primaryMonitor, availableMonitors, cursorPosition } = await import(
    "@tauri-apps/api/window"
  );
  try {
    const cursor = await cursorPosition();
    const mon = monitorContaining(await availableMonitors(), cursor.x, cursor.y);
    if (mon) return mon;
    log.warn("voice-typing: no monitor under cursor", { x: cursor.x, y: cursor.y });
  } catch (error) {
    log.warn("voice-typing: cursor monitor lookup failed", { error: String(error) });
  }
  return (await currentMonitor()) ?? (await primaryMonitor());
}

/** Place the overlay at the bottom-centre of the monitor under the cursor. */
async function positionBottomCenter(
  win: import("@tauri-apps/api/webviewWindow").WebviewWindow,
): Promise<void> {
  const { PhysicalPosition } = await import("@tauri-apps/api/window");
  const mon = await overlayMonitor();
  if (!mon) return;
  const { x, y } = bottomCenterPhysical(mon);
  await win.setPosition(new PhysicalPosition(x, y));
}

/** Reposition + show the overlay (creating it on first use). Shown natively via
 *  `orderFrontRegardless` so it floats above whatever app is frontmost without
 *  activating Parley or stealing keyboard focus. */
export async function showOverlay(): Promise<void> {
  if (!isTauri()) return;
  await ensureOverlay();
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const win = await WebviewWindow.getByLabel(LABEL);
  if (!win) return;
  await positionBottomCenter(win);
  const ipc = await import("../ipc/commands");
  await ipc.presentVoiceOverlay().catch((error) =>
    log.warn("voice-typing: present overlay failed", { error: String(error) }),
  );
}

/** Hide the overlay (kept around for the next dictation). */
export async function hideOverlay(): Promise<void> {
  if (!isTauri()) return;
  const ipc = await import("../ipc/commands");
  await ipc.dismissVoiceOverlay().catch((error) =>
    log.warn("voice-typing: dismiss overlay failed", { error: String(error) }),
  );
}

/**
 * The `message` of the host's `{ phase: "done" }` event — what the overlay's
 * closing confirmation says about a finished dictation:
 *
 * - `empty`: nothing was said, so nothing was inserted.
 * - `clipboard-only`: no paste went out — the synthetic paste was refused (no
 *   Accessibility on macOS, UIPI on Windows) or would have landed nowhere
 *   (Windows' hidden tray window in front after a tray Stop) — so the text
 *   was left on the clipboard; the overlay names the paste key.
 * - `ok-unpolished`: inserted, but as dictated, because the polish pass was
 *   attempted and did not come back (timed out, or the request failed).
 * - `ok`: inserted — polished, or with no polish to expect.
 * - `ok-copied`, `ok-copied-unpolished`: the same two, and the text is on the
 *   clipboard too, ready to paste again — the default. The plain `ok`s mean
 *   the user's earlier clipboard is being put back
 *   (`voiceTypingRestoreClipboard`).
 *
 * The rest never come from {@link doneMessage}. Three are an Undo's, from
 * {@link recoveredMessage}:
 *
 * - `recovered`: an Undo of an Esc-cancelled dictation copied it to the
 *   clipboard (Undo never pastes; host.ts, deliverRecovered).
 * - `recovered-unpolished`: the same, but as dictated, because the polish the
 *   Undo ran first timed out or failed.
 * - `nothing`: that cancelled dictation had no text to bring back.
 *
 * And one is the host's when a dictation could not be transcribed at all
 * (host.ts, keepForRetry):
 *
 * - `pasted-last`: the "paste last dictation" shortcut typed the newest
 *   delivered dictation again (host.ts, onPasteLast).
 * - `saved-for-retry`: neither the live stream nor its recording came back
 *   (offline, the service refused); nothing was pasted, and the dictation is
 *   in the history with its recording, to be retried there.
 */
export type DoneMessage =
  | "empty"
  | "clipboard-only"
  | "ok-unpolished"
  | "ok"
  | "ok-copied-unpolished"
  | "ok-copied"
  | "recovered"
  | "recovered-unpolished"
  | "nothing"
  | "saved-for-retry"
  | "pasted-last";

/**
 * Pick the {@link DoneMessage} for one finalized dictation.
 *
 * Only a polish that was tried and broke gets a note. When it never ran (off,
 * too short) the user is not waiting on it; when the answer was refused by the
 * guard, the raw text is the guard working as designed. But a timeout or a
 * failed request means the "polishing…" beat the user just sat through
 * produced nothing — and pasting the raw text under a plain confirmation is
 * what kept a CORS failure that broke every hosted polish on the Mac out of
 * sight. A refused paste outranks all of it: that note tells the user to act.
 */
export function doneMessage(d: {
  text: string;
  pasted: boolean;
  /** The text stayed on the clipboard after the paste. */
  copied: boolean;
  outcome: PolishOutcome;
}): DoneMessage {
  if (!d.text) return "empty";
  if (!d.pasted) return "clipboard-only";
  if (polishBroke(d.outcome)) return d.copied ? "ok-copied-unpolished" : "ok-unpolished";
  return d.copied ? "ok-copied" : "ok";
}

/**
 * Pick the {@link DoneMessage} for an Undo that brought a cancelled dictation
 * back to the clipboard. `outcome` is the polish the Undo ran first, or `off`
 * when there was none to run (the dictation's own polish had already finished).
 * The same rule as {@link doneMessage}: an Undo can sit through "polishing…"
 * too, and when that pass times out or fails, the plain "copied" would hide it.
 */
export function recoveredMessage(d: { text: string; outcome: PolishOutcome }): DoneMessage {
  if (!d.text) return "nothing";
  return polishBroke(d.outcome) ? "recovered-unpolished" : "recovered";
}

/** A polish that was attempted and produced nothing: the user waited on
 *  "polishing…" for it, so the confirmation says the text went out as
 *  dictated. */
function polishBroke(outcome: PolishOutcome): boolean {
  return (
    outcome === "timedOut" ||
    outcome === "failed" ||
    outcome === "authRejected" ||
    outcome === "regionBlocked"
  );
}

/** Extra reading time for the full region notice before the overlay fades. */
export const REGION_NOTICE_EXTRA_MS = 4000;

/** The overlay's closing confirmation for a {@link DoneMessage}. */
export interface DonePill {
  /** What it says. `voiceTyping.pasteBlocked` takes the paste key as
   *  `{paste}`. */
  note: TranslationKey;
  /** Warning when the user has something left to do (paste by hand). */
  tone: "success" | "warning";
}

/**
 * The confirmation pill for the host's verdict, or null when there is none
 * (no verdict yet, or one with its own note: `empty`, `nothing`). An insert
 * whose clipboard is being put back says "inserted", not "copied": a note
 * that says the text is on the clipboard would send the user to ⌘V for
 * nothing.
 */
export function donePill(verdict: string | null): DonePill | null {
  switch (verdict) {
    case "ok":
      return { note: "voiceTyping.inserted", tone: "success" };
    case "ok-unpolished":
      return { note: "voiceTyping.insertedUnpolished", tone: "success" };
    case "ok-copied":
      return { note: "voiceTyping.insertedCopied", tone: "success" };
    case "ok-copied-unpolished":
      return { note: "voiceTyping.insertedCopiedUnpolished", tone: "success" };
    case "clipboard-only":
      return { note: "voiceTyping.pasteBlocked", tone: "warning" };
    case "recovered":
      return { note: "voiceTyping.copied", tone: "success" };
    case "recovered-unpolished":
      return { note: "voiceTyping.copiedUnpolished", tone: "success" };
    case "saved-for-retry":
      return { note: "voiceTyping.savedForRetry", tone: "warning" };
    case "pasted-last":
      return { note: "voiceTyping.pastedLast", tone: "success" };
    default:
      return null;
  }
}


/** "0:42": the hosted cap's countdown label, rounded up so it never reads
 *  0:00 while the dictation is still recording. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
