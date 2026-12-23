import { log } from "../log";
import { isTauri } from "../platform";

/**
 * How small and how large the main window may get.
 *
 * The minimum follows the page zoom: a zoomed page has fewer CSS px to lay out
 * in (at 180% a 900 px window leaves it 500), and below MIN_VIEWPORT the
 * layout stops fitting. The maximum is the screen the window is on.
 */

export type Size = { width: number; height: number };

/** The smallest main window at normal zoom (tauri.conf.json), logical px. */
export const MAIN_MIN: Size = { width: 900, height: 600 };

/** The smallest page, in CSS px, the main window's layout fits. */
export const MIN_VIEWPORT: Size = { width: 640, height: 440 };

/** Pure: the limits at page zoom `zoom` on a screen of `screen` logical px.
 *  The minimum never exceeds the screen. */
export function sizeLimits(zoom: number, screen: Size): { min: Size; max: Size } {
  const side = (key: keyof Size) =>
    Math.min(screen[key], Math.max(MAIN_MIN[key], Math.ceil(MIN_VIEWPORT[key] * zoom)));
  return {
    min: { width: side("width"), height: side("height") },
    max: { width: Math.floor(screen.width), height: Math.floor(screen.height) },
  };
}

let zoom = 1;
let started = false;
/** The limits last set, so a window being dragged doesn't set them again. */
let applied = "";

async function apply(): Promise<void> {
  try {
    const { currentMonitor, getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
    const monitor = await currentMonitor();
    if (!monitor) return;
    const f = monitor.scaleFactor;
    const { min, max } = sizeLimits(zoom, { width: monitor.size.width / f, height: monitor.size.height / f });
    const key = JSON.stringify([min, max]);
    if (key === applied) return;
    applied = key;
    const win = getCurrentWindow();
    await win.setMaxSize(new LogicalSize(max.width, max.height));
    await win.setMinSize(new LogicalSize(min.width, min.height));
  } catch (error) {
    applied = "";
    log.warn("window: setting the size limits failed", { error: String(error) });
  }
}

/** The page zoom changed (lib/zoom.ts). Only the main window, which called
 *  {@link startSizeLimits}, acts on it. */
export function limitsZoomChanged(next: number): void {
  zoom = next;
  if (started) void apply();
}

/** How long the window rests after a move before its screen is read. */
const SETTLE_MS = 150;

/** Hold the main window to its limits from now on, on whichever screen it is
 *  moved to. Idempotent; no-op off Tauri. */
export async function startSizeLimits(): Promise<void> {
  if (started || !isTauri()) return;
  started = true;
  await apply();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void apply(), SETTLE_MS);
  };
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  await win.onMoved(later);
  await win.onScaleChanged(later);
}
