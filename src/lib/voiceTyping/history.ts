//! Voice-typing history: a lightweight JSONL log of past dictations (the final
//! Traditional-Chinese text + timestamp). The Rust side just appends/reads/writes
//! the file; filtering for delete/clear happens here.

import { isTauri } from "../tauriEvents";
import { log } from "../log";
import type { VoiceTypingPolishStyle } from "../types";
import * as ipc from "../ipc/commands";
import { emitEvent, listenEvent, type UnlistenFn } from "../ipc/events";
import { addTombstones, clearTombstones, inFlightRecordings } from "./recordingState";

/** A style that produced text — never `off`, which produces none. */
export type PolishedStyle = Exclude<VoiceTypingPolishStyle, "off">;

/** How a dictation ended, when it never reached a field. Absent on an
 *  ordinary insert, on an Undo's clipboard copy, and on every line written
 *  before the field existed.
 *
 *  - `cancelled`: Esc, and no Undo brought it back.
 *  - `failed`: neither the live stream nor its recording could be
 *    transcribed (offline, the service refused). `text` holds whatever the
 *    stream had heard, possibly nothing; the recording (`audioId`) is what a
 *    retry transcribes.
 *  - `unsent`: the app quit or crashed mid-dictation; found at the next launch
 *    as a recording with no line (audioStore.ts). Never transcribed. */
export type VoiceEntryOutcome = "cancelled" | "failed" | "unsent";

/** Outcomes whose line is waiting on a retry from its recording. */
export function awaitsRetry(entry: Pick<VoiceEntry, "outcome" | "audioId">): boolean {
  return !!entry.audioId && (entry.outcome === "failed" || entry.outcome === "unsent");
}

export interface VoiceEntry {
  id: string;
  text: string;
  /** Epoch milliseconds. */
  ts: number;
  /** Bundle id of the app the text was pasted into ("com.apple.Notes"), when
   *  the paste reported one. Older lines predate the field. */
  appBundleId?: string | null;
  /** The polish style that produced `text`, when it is the AI polish. Absent
   *  for a raw paste and for lines written before the style choice existed. */
  polishStyle?: PolishedStyle;
  /** Set when the text never left Parley: Esc cancelled the dictation and no
   *  Undo brought it back, so this line is the only copy of it. */
  outcome?: VoiceEntryOutcome;
  /** The dictation's recording (voice_typing/audio.rs), while it is kept:
   *  what "transcribe again" runs on. The file may already have been pruned
   *  (audioStore.ts); the list checks before offering it. */
  audioId?: string;
  /** How long the recording is, when known. */
  durationMs?: number;
}

/** What a line carries besides its text, all optional. */
export interface VoiceEntryExtra {
  audioId?: string | null;
  durationMs?: number | null;
  /** When it was said, if not now (a dictation recovered after a crash). */
  ts?: number;
}

/**
 * Broadcast after every successful write to the history file, so an open list
 * re-reads instead of showing what it saw when it mounted. The voice-typing
 * host appends from the MAIN window while the list may be on screen in that
 * same window — Tauri delivers a JS `emit` to the emitting webview's own
 * listeners too (the library already relies on that for `history://updated`).
 * Sent only once the Rust command has returned, i.e. after the line is on disk,
 * so the read it triggers is guaranteed to see the change.
 */
export const VOICE_HISTORY_CHANGED_EVENT = "voicetyping://history-changed";

export interface VoiceHistoryChangedPayload {
  kind: "append" | "update" | "delete" | "clear";
  /** The entry that changed; absent for "clear". */
  id?: string;
}

/** Never rejects: the write itself already succeeded, and a caller such as the
 *  host's fire-and-forget append must not report a missed broadcast as a
 *  failed save. */
async function emitVoiceHistoryChanged(payload: VoiceHistoryChangedPayload): Promise<void> {
  await emitEvent(VOICE_HISTORY_CHANGED_EVENT, payload).catch((error) =>
    log.warn("voice typing history: change broadcast failed", {
      kind: payload.kind,
      error: String(error),
    }),
  );
}

/** History-list listener: re-read after a dictation is recorded, edited,
 *  deleted or cleared. A no-op outside Tauri. */
export async function listenForVoiceHistoryChanged(
  onChanged: (payload: VoiceHistoryChangedPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listenEvent<VoiceHistoryChangedPayload>(VOICE_HISTORY_CHANGED_EVENT, (e) => onChanged(e.payload));
}

/** The line {@link appendVoiceEntry} writes, or null when there is nothing to
 *  keep: empty text, unless it is a dictation waiting on a retry from its
 *  recording — then the recording is the dictation, and the line is the only
 *  way back to it. Exported for tests. */
export function buildVoiceEntry(
  text: string,
  appBundleId?: string | null,
  polishStyle?: PolishedStyle,
  outcome?: VoiceEntryOutcome,
  extra: VoiceEntryExtra = {},
  now: number = extra.ts ?? Date.now(),
): VoiceEntry | null {
  const entry: VoiceEntry = { id: crypto.randomUUID(), text, ts: now };
  // Only carry the key when we actually know the target app, so lines written
  // by an older build and lines from a blocked paste look the same.
  if (appBundleId) entry.appBundleId = appBundleId;
  if (polishStyle) entry.polishStyle = polishStyle;
  if (outcome) entry.outcome = outcome;
  if (extra.audioId) entry.audioId = extra.audioId;
  if (extra.durationMs) entry.durationMs = Math.round(extra.durationMs);
  if (!text.trim() && !awaitsRetry(entry)) return null;
  return entry;
}

/**
 * What {@link appendVoiceEntry} did. The two "no line" cases must not be
 * confused: `empty` means there was nothing to keep, so the caller may let
 * the recording go; `failed` means the write itself failed, and the recording
 * may be the only copy of what was said — it must stay on disk, where the
 * launch-time recovery claims it (audioStore.ts, maintainRecordings).
 */
export type AppendResult =
  | { kind: "written"; id: string }
  | { kind: "empty" }
  | { kind: "failed" };

/** Record one dictation (no-op for an empty one with nothing to retry). */
export async function appendVoiceEntry(
  text: string,
  appBundleId?: string | null,
  polishStyle?: PolishedStyle,
  outcome?: VoiceEntryOutcome,
  extra: VoiceEntryExtra = {},
): Promise<AppendResult> {
  const entry = buildVoiceEntry(text, appBundleId, polishStyle, outcome, extra, extra.ts);
  if (!entry) return { kind: "empty" };
  // Nothing persists outside Tauri; "failed" keeps any caller from deleting.
  if (!isTauri()) return { kind: "failed" };
  try {
    await ipc.appendVoiceHistory({ line: JSON.stringify(entry) });
  } catch (error) {
    log.warn("voice typing history: append failed", { id: entry.id, error: String(error) });
    return { kind: "failed" };
  }
  await emitVoiceHistoryChanged({ kind: "append", id: entry.id });
  return { kind: "written", id: entry.id };
}

/** A retry from the recording came back: the line now holds that text and is
 *  no longer waiting (its outcome goes), keeping its id, time and recording. */
export async function resolveVoiceEntry(
  id: string,
  text: string,
  polishStyle?: PolishedStyle,
): Promise<void> {
  if (!isTauri()) return;
  const entries = await listVoiceEntries();
  if (!entries.some((e) => e.id === id)) return;
  const next = entries.map((e) => {
    if (e.id !== id) return e;
    const { outcome: _outcome, polishStyle: _style, ...rest } = e;
    return polishStyle ? { ...rest, text, polishStyle } : { ...rest, text };
  });
  if (await writeAll(next)) await emitVoiceHistoryChanged({ kind: "update", id });
}

/** All entries, newest first. */
export async function listVoiceEntries(): Promise<VoiceEntry[]> {
  if (!isTauri()) return [];
  try {
    const raw = await ipc.readVoiceHistory();
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as VoiceEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is VoiceEntry => !!e && typeof e.text === "string" && typeof e.ts === "number")
      .sort((a, b) => b.ts - a.ts);
  } catch {
    return [];
  }
}

/** Replace one entry's text, keeping its id, timestamp and app label — the
 *  "correct & learn" edit in the history list. */
export async function updateVoiceEntryText(id: string, text: string): Promise<void> {
  if (!isTauri()) return;
  const entries = await listVoiceEntries();
  if (!entries.some((e) => e.id === id)) return;
  if (await writeAll(entries.map((e) => (e.id === id ? { ...e, text } : e)))) {
    await emitVoiceHistoryChanged({ kind: "update", id });
  }
}

/** Remove one entry by id. */
export async function deleteVoiceEntry(id: string): Promise<void> {
  if (!isTauri()) return;
  const entries = await listVoiceEntries();
  // Same guard as the edit: an id that isn't there (already gone, or a read
  // that failed and came back as []) must not rewrite the file — writing back
  // that empty read would erase every other dictation.
  if (!entries.some((e) => e.id === id)) return;
  // The recording goes FIRST, tombstoned before it is touched: a file left
  // behind (the OS refused, or the app quit in between) would otherwise read
  // as a dictation the app never finished and come back at the next launch.
  const audioId = entries.find((e) => e.id === id)?.audioId;
  if (audioId) await deleteRecordingsForGood([audioId]);
  if (await writeAll(entries.filter((e) => e.id !== id))) {
    await emitVoiceHistoryChanged({ kind: "delete", id });
  }
}

/**
 * Delete recordings the user asked to be rid of: tombstone them, delete them,
 * and forget the tombstone of each one confirmed gone. One still on disk (or
 * a failed call) keeps its tombstone, so the housekeeping finishes the job
 * instead of recovering it.
 */
async function deleteRecordingsForGood(ids: string[]): Promise<void> {
  if (!ids.length) return;
  addTombstones(ids);
  try {
    const left = new Set(await ipc.voiceAudioDelete({ ids }));
    clearTombstones(ids.filter((i) => !left.has(i)));
    if (left.size) log.warn("voice typing history: some recordings could not be deleted yet", { count: left.size });
  } catch (error) {
    log.warn("voice typing history: deleting recordings failed", { error: String(error) });
  }
}

/**
 * Remove everything, recordings first (see deleteVoiceEntry) — except the
 * recordings still in use: a dictation being recorded, delivered or retried
 * right now (`inFlightRecordings`). Deleting those would take the only copy
 * of a dictation that has not reached the history yet; it arrives as a fresh
 * line afterwards.
 */
export async function clearVoiceEntries(): Promise<void> {
  if (!isTauri()) return;
  const audio = await ipc.voiceAudioList().catch(() => []);
  await deleteRecordingsForGood(
    audio.map((a) => a.id).filter((id) => !inFlightRecordings.has(id)),
  );
  try {
    await ipc.writeVoiceHistory({ content: "" });
  } catch (error) {
    log.warn("voice typing history: clear failed", { error: String(error) });
    return;
  }
  await emitVoiceHistoryChanged({ kind: "clear" });
}

/** Persist chronological (newest last) so future appends stay in order.
 *  Resolves false when the write failed (already logged), so the callers only
 *  broadcast a change that actually reached the disk. */
async function writeAll(entries: VoiceEntry[]): Promise<boolean> {
  const content = [...entries]
    .sort((a, b) => a.ts - b.ts)
    .map((e) => JSON.stringify(e))
    .join("\n");
  try {
    await ipc.writeVoiceHistory({ content: content ? `${content}\n` : "" });
    return true;
  } catch (error) {
    log.warn("voice typing history: write failed", {
      count: entries.length,
      error: String(error),
    });
    return false;
  }
}
