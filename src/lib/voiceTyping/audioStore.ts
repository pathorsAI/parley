//! Every dictation's recording, from the host's side: transcribing one from
//! its file, keeping the files that matter and pruning the rest, and finding
//! the dictations a quit or crash left with a recording and no history line.
//!
//! The recording itself is made in Rust (src-tauri/src/voice_typing/audio.rs)
//! from the press to the cut, whatever happens to the live stream. That is the
//! copy a dictation falls back on when its stream fails: the user does not say
//! it again, the file is transcribed instead — at once when it can be, and from
//! the history line it leaves when it cannot (offline).

import type { Settings, VoiceTypingKeepRecordings } from "../types";
import { clearTombstones, inFlightRecordings, tombstones } from "./recordingState";
import { STT_BY_ID } from "../transcription/providers";
import { prepareTranscription } from "../transcription/prepare";
import { normalizeTranscriptText } from "../textNormalize";
import { recordUsage } from "../usage/log";
import { sttCostUsd } from "../usage/pricing";
import { log } from "../log";
import * as ipc from "../ipc/commands";
import { applyReplacements, profileTerms, vocabularyTerms } from "../dictionary";
import {
  appendVoiceEntry,
  awaitsRetry,
  listVoiceEntries,
  resolveVoiceEntry,
  type VoiceEntry,
} from "./history";
import { polishTranscriptOutcome } from "./polish";
import { appCategory } from "./appContext";
import { resolvePolishStyle } from "./appStyle";
import { applySpokenPunctuation } from "./spokenPunctuation";

/** Ordinary dictations keep their recording this long (the default
 *  "7 days" retention)… */
export const KEEP_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** How long an ordinary (delivered) dictation's recording is kept, per the
 *  retention setting. `off` keeps none: the host deletes it right after the
 *  delivery, and the housekeeping catches any that slipped through. */
export function keepRecentMs(keep: VoiceTypingKeepRecordings): number {
  if (keep === "off") return 0;
  if (keep === "24h") return 24 * 60 * 60 * 1000;
  return KEEP_RECENT_MS;
}
/** …and only this many of the newest do. Enough to "transcribe that again"
 *  after a misheard one, without a folder that grows for as long as someone
 *  dictates (about 16 KB per minute of speech). */
export const KEEP_RECENT_COUNT = 30;
/** A dictation waiting on a retry keeps its recording this long: it is the
 *  only copy of what was said. */
export const KEEP_PENDING_MS = 30 * 24 * 60 * 60 * 1000;
/** A recording with no history line younger than this may still be the
 *  dictation in flight (or one whose line is being written); leave it. */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;
/** Shorter than this, a recovered recording was an accidental press. */
export const MIN_RECOVER_MS = 1000;

/** Why a recording could not be transcribed: no provider that takes files,
 *  no credential / model, or the request itself failed. */
export type RetranscribeFailure = "unsupported" | "blocked" | "failed";

export type RetranscribeResult =
  | { ok: true; text: string; durationMs: number }
  | { ok: false; reason: RetranscribeFailure; error?: string };

/** Whether the selected provider can transcribe a file at all (Gemini cannot
 *  yet, see the STT registry). */
export function canRetranscribe(settings: Settings): boolean {
  return STT_BY_ID[settings.transcriptionProvider]?.supportsFileUpload === true;
}

/**
 * Transcribe one dictation's recording through the selected provider's batch
 * API — the same door an uploaded recording goes through — and return its
 * text as the live path would have shown it (Simplified → Traditional, the
 * dictionary). Never throws. `fresh` skips the per-file cache: a retry the
 * user asked for wants a new answer, not the one already rejected.
 *
 * Billed as voice typing: it is the dictation's own transcription, just from
 * the file.
 */
export async function transcribeDictationAudio(
  path: string,
  settings: Settings,
  opts: { fresh?: boolean } = {},
): Promise<RetranscribeResult> {
  if (!canRetranscribe(settings)) return { ok: false, reason: "unsupported" };
  const prepared = await prepareTranscription("upload", settings);
  if (!prepared.ok) return { ok: false, reason: "blocked", error: prepared.code };
  const { request } = prepared;
  const startedAt = performance.now();
  try {
    const result = await ipc.transcribeFile({
      path,
      provider: request.provider,
      apiKey: request.apiKey.trim(),
      model: request.model,
      languageHints: request.languageHints,
      vocabulary: request.vocabulary,
      diarization: false,
      batchUrl: request.batchUrl ?? null,
      fresh: opts.fresh ?? false,
    });
    const parts = await Promise.all(
      [...result.segments]
        .sort((a, b) => a.startMs - b.startMs)
        .map((s) => normalizeTranscriptText(s.text)),
    );
    // The same spoken-punctuation pass the live path runs (transcript.ts).
    const text = applySpokenPunctuation(joinSegments(parts));
    log.info("voice-typing: recording transcribed", {
      ms: Math.round(performance.now() - startedAt),
      segments: result.segments.length,
      chars: text.length,
      cached: result.cached,
    });
    if (!result.cached && result.durationMs > 0) {
      const seconds = result.durationMs / 1000;
      void recordUsage({
        kind: "stt",
        category: "voice-typing",
        provider: request.provider,
        model: "",
        seconds,
        costUsd: sttCostUsd(request.provider, seconds),
      });
    }
    return { ok: true, text, durationMs: result.durationMs };
  } catch (error) {
    log.warn("voice-typing: recording transcription failed", {
      ms: Math.round(performance.now() - startedAt),
      error: String(error),
    });
    return { ok: false, reason: "failed", error: String(error) };
  }
}

/** Glue batch segments back into one dictation: CJK runs touch, Latin runs
 *  get a space. Exported for tests. */
export function joinSegments(parts: string[]): string {
  let out = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (out && /[A-Za-z0-9.,!?;:]$/.test(out) && /^[A-Za-z0-9]/.test(part)) out += " ";
    out += part;
  }
  return out;
}

/**
 * Which recordings to delete, given every kept recording and the history.
 * Pure, for tests.
 *
 * - A recording a line awaiting a retry points at stays {@link KEEP_PENDING_MS}.
 * - Other recordings a line points at: the {@link KEEP_RECENT_COUNT} newest,
 *   for as long as the retention setting says ({@link keepRecentMs}).
 * - A recording no line points at is an orphan: left alone while it may still
 *   be in flight ({@link ORPHAN_GRACE_MS}, or named in `inFlight`), and past
 *   that it is the recovery's to claim ({@link findOrphans}) — so it is never
 *   deleted here.
 */
export function recordingsToPrune(
  audio: ipc.VoiceAudio[],
  entries: VoiceEntry[],
  now: number,
  keep: VoiceTypingKeepRecordings = "7d",
): string[] {
  const keepMs = keepRecentMs(keep);
  const byAudio = new Map<string, VoiceEntry>();
  for (const e of entries) if (e.audioId) byAudio.set(e.audioId, e);
  const doomed: string[] = [];
  const recent = audio
    .filter((a) => {
      const e = byAudio.get(a.id);
      return e && !awaitsRetry(e);
    })
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
  recent.forEach((a, i) => {
    if (i >= KEEP_RECENT_COUNT || now - a.startedAtMs >= keepMs) doomed.push(a.id);
  });
  for (const a of audio) {
    const e = byAudio.get(a.id);
    if (e && awaitsRetry(e) && now - a.startedAtMs > KEEP_PENDING_MS) doomed.push(a.id);
  }
  return doomed;
}

/** Recordings no history line points at, old enough not to be in flight.
 *  Pure, for tests. */
export function findOrphans(
  audio: ipc.VoiceAudio[],
  entries: VoiceEntry[],
  inFlight: ReadonlySet<string>,
  now: number,
): ipc.VoiceAudio[] {
  const referenced = new Set(entries.map((e) => e.audioId).filter(Boolean));
  return audio.filter(
    (a) => !referenced.has(a.id) && !inFlight.has(a.id) && now - a.startedAtMs > ORPHAN_GRACE_MS,
  );
}

/** The ids of every recording still on disk. Never throws (empty on error). */
export async function keptRecordings(): Promise<Map<string, ipc.VoiceAudio>> {
  try {
    const list = await ipc.voiceAudioList();
    return new Map(list.map((a) => [a.id, a]));
  } catch (error) {
    log.warn("voice-typing: listing recordings failed", { error: String(error) });
    return new Map();
  }
}

/** Delete these recordings. Resolves to the ids still on disk afterwards
 *  (all of them when the call itself failed). Never throws. */
export async function deleteRecordings(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  try {
    const left = await ipc.voiceAudioDelete({ ids });
    log.info("voice-typing: recordings deleted", { count: ids.length - left.length });
    return left;
  } catch (error) {
    log.warn("voice-typing: deleting recordings failed", { error: String(error) });
    return ids;
  }
}

/**
 * The launch-time (and occasional) housekeeping: give every orphaned
 * recording a history line, then prune.
 *
 * An orphan is a dictation the app never finished — it quit, crashed or was
 * force-quit with the mic open, or between the cut and the history write.
 * Every delivery either writes a line naming its recording or deletes it (the
 * host), so a recording with no line past {@link ORPHAN_GRACE_MS} is one of
 * those. Its file may have been cut off mid-page; it is repaired first, then
 * listed as `unsent` — never transcribed behind the user's back: a recording
 * found days later is theirs to retry, or delete.
 *
 * A recording the user DELETED is never one of those: its tombstone
 * (recordingState.ts) says so, and it is deleted again here instead of being
 * recovered. Leftover `.repair` files from a failed repair are swept first.
 *
 * `inFlight` names the recordings still in use; `keep` is the retention
 * setting. Never throws.
 */
export async function maintainRecordings(
  inFlight: ReadonlySet<string> = inFlightRecordings,
  now: number = Date.now(),
  keep: VoiceTypingKeepRecordings = "7d",
): Promise<void> {
  await ipc.voiceAudioSweep().catch((error) =>
    log.warn("voice-typing: repair sweep failed", { error: String(error) }),
  );
  let audio: ipc.VoiceAudio[];
  try {
    audio = await ipc.voiceAudioList();
  } catch (error) {
    log.warn("voice-typing: listing recordings failed", { error: String(error) });
    return;
  }
  if (!audio.length) return;
  let entries = await listVoiceEntries();
  // Deleted by the user, but still on disk: finish the delete.
  const dead = tombstones(now);
  const onDisk = new Set(audio.map((a) => a.id));
  const undead = audio.filter((a) => dead.has(a.id) && !inFlight.has(a.id)).map((a) => a.id);
  const left = new Set(await deleteRecordings(undead));
  // Forget the tombstones of files confirmed gone (or never there now).
  clearTombstones([...dead].filter((id) => !onDisk.has(id) || (undead.includes(id) && !left.has(id))));
  audio = audio.filter((a) => !dead.has(a.id));
  const orphans = findOrphans(audio, entries, inFlight, now);
  for (const o of orphans) {
    let ms: number;
    try {
      ms = await ipc.voiceAudioRepair({ id: o.id });
    } catch (error) {
      // Left for a later launch (or a bug report): never deleted unread.
      log.warn("voice-typing: recording repair failed", { error: String(error) });
      continue;
    }
    if (ms < MIN_RECOVER_MS) {
      if (ms > 0) await deleteRecordings([o.id]);
      continue;
    }
    log.warn("voice-typing: unfinished dictation recovered", { ms });
    await appendVoiceEntry("", null, undefined, "unsent", {
      audioId: o.id,
      durationMs: ms,
      ts: o.startedAtMs || now,
    });
  }
  if (orphans.length) entries = await listVoiceEntries();
  await deleteRecordings(recordingsToPrune(audio, entries, now, keep));
}

/** What a retry from the history came to. */
export type RetryResult =
  | { kind: "done"; text: string }
  | { kind: "silent" }
  | { kind: "missing" }
  | { kind: "failed"; reason: RetranscribeFailure };

/**
 * The history's "transcribe again": the line's recording through the batch
 * API (fresh, never the cached answer), the user's polish over it as a live
 * dictation would get, and the line updated to the result. The caller copies
 * the text — seconds have passed and the field it was meant for is gone, so
 * it is never pasted. Never throws.
 */
export async function retryVoiceEntry(
  entry: VoiceEntry,
  settings: Settings,
): Promise<RetryResult> {
  if (!entry.audioId) return { kind: "missing" };
  const rec = (await keptRecordings()).get(entry.audioId);
  if (!rec) return { kind: "missing" };
  // In use while it is transcribed: a "clear all" meanwhile must not take it.
  inFlightRecordings.add(entry.audioId);
  try {
    return await retryFromRecording(entry, rec.path, settings);
  } finally {
    inFlightRecordings.delete(entry.audioId);
  }
}

async function retryFromRecording(
  entry: VoiceEntry,
  path: string,
  settings: Settings,
): Promise<RetryResult> {
  const r = await transcribeDictationAudio(path, settings, { fresh: true });
  // The app's own polish rule, as the live delivery would have used.
  settings = {
    ...settings,
    voiceTypingPolishStyle: resolvePolishStyle(
      settings.voiceTypingPolishStyle,
      settings.voiceTypingAppStyles,
      entry.appBundleId,
    ).style,
  };
  if (!r.ok) return { kind: "failed", reason: r.reason };
  const raw = r.text.trim();
  if (!raw) return { kind: "silent" };
  const polished = await polishTranscriptOutcome({
    raw,
    settings,
    protectedTerms: vocabularyTerms(),
    speakerTerms: profileTerms(settings),
    // The app it was pasted into, when the line knows it.
    appContext: appCategory(entry.appBundleId),
  });
  const style = settings.voiceTypingPolishStyle;
  const text = polished.text && style !== "off" ? applyReplacements(polished.text) : raw;
  await resolveVoiceEntry(
    entry.id,
    text,
    polished.text && style !== "off" ? style : undefined,
  );
  log.info("voice-typing: history retry done", { chars: text.length, polish: polished.outcome });
  return { kind: "done", text };
}

/** The file name a dictation's recording is saved under: when it was said, in
 *  local time ("dictation-2026-11-25-1342.ogg"). Exported for tests. */
export function dictationAudioFileName(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `dictation-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.ogg`;
}
