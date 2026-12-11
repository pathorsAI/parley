import { useStore, isTrimmed, type ReplayTrim } from "../store";
import type { TranscriptSegment } from "../types";
import { log } from "../log";
import * as ipc from "../ipc/commands";

/** What one voice-clustering pass found: segment id → new speaker number. */
export interface VoiceSpeakerMap {
  idToSpeaker: Map<string, number>;
  /** How many final, spoken, untrimmed lines were sent to the model. */
  total: number;
  /** The highest speaker number assigned (= distinct speakers found). */
  speakers: number;
}

/**
 * Cluster the voices of `audioPath` into speakers for the given transcript
 * lines — the store-free core of {@link runVoiceDiarize}, shared with the
 * headless import (replay/importRecording.ts), which has no loaded recording.
 * Only final, spoken lines outside the trim window are embedded; `offsetMs`
 * maps a 0-based (trimmed) timeline back onto the original file.
 */
export async function clusterVoices(opts: {
  audioPath: string;
  segments: TranscriptSegment[];
  numSpeakers: number | null;
  trim?: ReplayTrim | null;
  offsetMs?: number;
}): Promise<VoiceSpeakerMap> {
  // Exclude trimmed (intro/post-meeting) audio so it can't spawn spurious speakers.
  const finalSegs = opts.segments
    .filter((s) => s.isFinal && s.text.trim() && !isTrimmed(s, opts.trim ?? null))
    .sort((a, b) => a.startMs - b.startMs);
  log.info("diarize: start", {
    segs: finalSegs.length,
    numSpeakers: opts.numSpeakers,
  });
  if (finalSegs.length === 0) {
    throw new Error("No transcript to diarize.");
  }

  // A trim is non-destructive to the audio file: the segments are on a 0-based
  // timeline, but the audio path is still the original recording. Shift the
  // spans back by the trim offset so we embed the right slices of that file.
  const offsetMs = opts.offsetMs ?? 0;
  const spans = finalSegs.map((s) => ({
    id: s.id,
    startMs: Math.max(0, Math.round(s.startMs + offsetMs)),
    endMs: Math.max(0, Math.round(s.endMs + offsetMs)),
  }));

  const result = await ipc.diarizeAudio({
    audioPath: opts.audioPath,
    segments: spans,
    numSpeakers: opts.numSpeakers,
  });

  const idToSpeaker = new Map<string, number>();
  let speakers = 0;
  for (const r of result) {
    idToSpeaker.set(r.id, r.speaker);
    if (r.speaker > speakers) speakers = r.speaker;
  }
  return { idToSpeaker, total: finalSegs.length, speakers };
}

/** Rewrite each segment's speaker from a clustering pass (others untouched). */
export function applyVoiceSpeakers(
  segments: TranscriptSegment[],
  idToSpeaker: Map<string, number>,
): TranscriptSegment[] {
  return segments.map((s) => {
    const sp = idToSpeaker.get(s.id);
    return sp ? { ...s, speaker: sp } : s;
  });
}

/**
 * Speaker names saved for THIS file + speaker count. Clustering is
 * deterministic per recording (cached on disk), so names given on an earlier
 * import still line up — a re-upload lands pre-named. Empty the first time.
 */
export async function restoredSpeakerNames(
  audioPath: string,
  segments: TranscriptSegment[],
): Promise<Record<string, string>> {
  const { readSpeakerNames, speakerCountOf } = await import("./namesCache");
  return readSpeakerNames(audioPath, speakerCountOf(segments)) ?? {};
}

/**
 * Re-derive speakers from the AUDIO of the loaded recording (not the STT's
 * diarization, not the LLM). Slices the audio by the existing segment timestamps,
 * embeds each slice with a local voice model, and clusters the embeddings into
 * speakers — solving reversed sides / over-splitting that text-based methods can't.
 *
 * `numSpeakers = null` auto-detects the count; a number forces exactly that many.
 * Applies straight to the store by rewriting each segment's `speaker` number, so
 * the transcript, the speaker roster, and every analysis update at once. Speaker
 * names are left as defaults (Speaker 1, 2, …) for the user to rename inline.
 *
 * Returns how many lines were assigned and how many speakers were found.
 */
export async function runVoiceDiarize(opts: {
  numSpeakers: number | null;
}): Promise<{ assigned: number; total: number; speakers: number }> {
  const { replay, segments, replayTrim } = useStore.getState();
  if (!replay?.audioPath) {
    log.warn("diarize: no recording loaded");
    throw new Error("No recording loaded to diarize.");
  }

  const { idToSpeaker, total, speakers } = await clusterVoices({
    audioPath: replay.audioPath,
    segments,
    numSpeakers: opts.numSpeakers,
    trim: replayTrim,
    offsetMs: replay.audioOffsetMs ?? 0,
  });

  // Rewrite over the FULL, current segment list.
  const updated = applyVoiceSpeakers(useStore.getState().segments, idToSpeaker);
  // Clustering reshuffles speaker NUMBERS, so any in-memory speaker→name mapping
  // no longer matches these voices — restore the names saved for this file + count.
  const restored = await restoredSpeakerNames(replay.audioPath, updated);
  useStore.getState().applyDiarizedSpeakers(updated, restored);

  log.info("diarize: applied", {
    assigned: idToSpeaker.size,
    speakers,
    restoredNames: Object.keys(restored).length,
  });
  return { assigned: idToSpeaker.size, total, speakers };
}

/**
 * Pre-download the speaker-diarization model (~27 MB) so the first real
 * diarization is instant and works offline. Idempotent — a no-op if the model is
 * already cached. Emits `diarize://progress` (stage "downloading-model") for a
 * progress bar. Invoked from onboarding.
 */
export async function prefetchDiarizeModel(): Promise<void> {
  await ipc.downloadDiarizeModel();
}

/** Presence of the on-device speaker model, mirroring Rust `DiarizeModelStatus`. */
export interface DiarizeModelStatus {
  /** True once the model is downloaded and the expected size. */
  present: boolean;
  /** Bytes on disk (0 if absent). */
  sizeBytes: number;
  /** Expected size of the complete model. */
  expectedBytes: number;
}

/**
 * Check whether the speaker-diarization model is already downloaded. Cheap
 * (existence + size, no hashing). Used by Settings to show a present/missing
 * indicator and offer a manual download when onboarding was skipped.
 */
export async function diarizeModelStatus(): Promise<DiarizeModelStatus> {
  return ipc.diarizeModelStatus();
}
