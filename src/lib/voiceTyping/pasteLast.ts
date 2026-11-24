//! "Paste last dictation": a global shortcut that types the most recent
//! dictation again, into whatever field has focus now. For when the first
//! paste landed nowhere (no field had focus), or the same text is needed in a
//! second place. Off until the user picks a key: it must never take a
//! shortcut from another app unasked.
//!
//! The shortcut is stored in the same "combo:<mods>+<code>" form as the
//! dictation trigger (caps.ts), and registered through the global-shortcut
//! plugin by the host (host.ts).

import type { VoiceEntry } from "./history";

const COMBO = "combo:";

/** The accelerator the global-shortcut plugin takes for a stored combo
 *  ("combo:super+shift+KeyV" → "super+shift+KeyV"), or null when there is
 *  none (unset, or not a combo). */
export function pasteLastAccelerator(shortcut: string | null | undefined): string | null {
  if (!shortcut?.startsWith(COMBO)) return null;
  const accel = shortcut.slice(COMBO.length).trim();
  return accel ? accel : null;
}

/**
 * The dictation "paste last" types: the newest line that actually went out —
 * not one Esc cancelled (the user threw it away), and not one still waiting
 * on a retry (its text is at best a fragment). `entries` in any order.
 */
export function lastDeliveredEntry(entries: readonly VoiceEntry[]): VoiceEntry | null {
  let best: VoiceEntry | null = null;
  for (const e of entries) {
    if (e.outcome || !e.text.trim()) continue;
    if (!best || e.ts > best.ts) best = e;
  }
  return best;
}
