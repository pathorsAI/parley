// The headless audio/video import — the MCP `import_recording` door.
//
// Runs the same work the ingest wizard (components/IngestWizard.tsx) does
// after "Start", with the wizard's defaults standing in for its questions:
//
//   gate     the upload STT gate + the pick-time probe     (assertUploadTranscribable, decideImport)
//   transcribe  batch transcription, the configured provider (transcribeRecording)
//   trim     none — the wizard's default
//   diarize  voice clustering, speaker count auto unless given (speakers/diarize clusterVoices)
//   names    none typed — names saved earlier for this file come back (restoredSpeakerNames)
//   template "auto": the kind is detected by the analysis pass
//   analyze  the same gate as the wizard's Confirm (uploadAnalysisGate)
//
// and nothing touches the main window's store: the entry is saved straight to
// disk (saveRecordingImportToHistory) and analyzed there
// (analysis/entryAnalysis), so an agent importing a file never moves the user
// off what they have open. Video containers work because the backend decodes
// only the audio track (replay_audio.rs).

import type { Settings, TranscriptSegment } from "../types";
import type { AudioProbe } from "../ipc/commands";
import type { ReplaySession } from "./types";
import type { RecordingImportSave } from "../history/history";
import type { EntryAnalysisResult } from "../analysis/entryAnalysis";
import { applyVoiceSpeakers, type VoiceSpeakerMap } from "../speakers/diarize";
import { speakerKey } from "../speakers/labels";
import { AUDIO_EXTENSIONS, arbitrateImportPaths, assertUploadTranscribable, type IngestOptions } from "./ingest";
import { decideImport, formatLongDuration } from "./split";
import { dateFromFileName, titleFromFileName } from "./importTranscript";
import { hasSpokenSegment } from "./keepWindow";
import { uploadAnalysisGate, type UploadAnalysisGate } from "../analysis/uploadGate";
import { STT_BY_ID } from "../transcription/providers";
import { HOSTED_MAX_PART_SECONDS } from "../limits";
import { translate } from "../../i18n/messages";
import { log } from "../log";

/** What one import asks for, validated ({@link parseImportRecordingArgs}). */
export interface RecordingImportRequest {
  /** Absolute local path of the audio or video file. */
  path: string;
  /** Entry title; null derives it from the file name. */
  title: string | null;
  /** Epoch ms; null = a date in the file name, else the file's mtime, else now. */
  createdAt: number | null;
  /** An existing personal folder id. */
  folderId: string | null;
  /** A personal folder NAME (adopted or created, as import_transcript does). */
  folderName: string | null;
  /** Force the voice clustering to this many speakers; null = auto. */
  speakerCount: number | null;
}

/** The progress stages of one import, in order. */
export type RecordingImportStage =
  | "decoding"
  | "uploading"
  | "transcribing"
  | "diarizing"
  | "saving"
  | "analyzing";

export interface RecordingImportResult {
  id: string;
  title: string;
  createdAt: number;
  durationMs: number;
  folderId: string | null;
  /** Findings AND action items landed on the entry. */
  analyzed: boolean;
  /** The brief (summary) landed on the entry. */
  brief: boolean;
  /** Why no analysis ran: no deep-lane provider, or auto-analysis switched off. */
  analysisSkipped: Exclude<UploadAnalysisGate, "analyze"> | null;
  /** The first analysis stage that failed (the entry is kept; opening it retries). */
  analysisError: string | null;
  /** Distinct speakers in the saved transcript. */
  speakers: number;
  /** Non-fatal problems (e.g. voice diarization fell back to the provider's labels). */
  warnings: string[];
}

/** The pipeline's side effects, injectable for tests. */
export interface ImportRecordingDeps {
  settings(): Settings;
  probe(path: string): Promise<AudioProbe>;
  transcribe(settings: Settings, path: string, opts: IngestOptions): Promise<ReplaySession>;
  clusterVoices(opts: { audioPath: string; segments: TranscriptSegment[]; numSpeakers: number | null }): Promise<VoiceSpeakerMap>;
  restoredSpeakerNames(audioPath: string, segments: TranscriptSegment[]): Promise<Record<string, string>>;
  save(save: RecordingImportSave): Promise<string | null>;
  analyze(entryId: string): Promise<EntryAnalysisResult>;
}

/** Voice clustering accepts this many speakers at most (the wizard offers 2–8). */
export const MAX_SPEAKER_COUNT = 20;

/** A Windows drive path (C:\…, C:/…) or UNC share (\\host\…), or a POSIX absolute path. */
function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/**
 * Why `path` can't be imported as a recording, or null when it can. Uses the
 * same audio-vs-transcript arbitration as the picker and drag-drop doors
 * (arbitrateImportPaths), so the accepted extensions can't drift between them.
 */
export function recordingPathError(path: string): string | null {
  if (!path.trim()) return "path is required";
  if (!isAbsolutePath(path)) return `path must be an absolute local path: ${path}`;
  const pick = arbitrateImportPaths([path]);
  if (pick?.kind === "audio") return null;
  if (pick?.kind === "transcript") {
    return "this is a text transcript — import .txt files with import_transcript instead";
  }
  const ext = /\.([^.\\/]+)$/.exec(path)?.[1];
  const kind = ext ? `".${ext}"` : "(no extension)";
  return `unsupported file type ${kind} — supported: ${AUDIO_EXTENSIONS.join(", ")}`;
}

/** An ISO 8601 string or epoch milliseconds → epoch ms; null when absent. */
export function parseCreatedAt(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) throw new Error("createdAt must be a non-negative epoch-ms number or an ISO 8601 string");
    return Math.round(v);
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    // A bare number in a string is epoch ms too ("1764979200000").
    const t = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`createdAt is not an ISO 8601 date or epoch ms: ${JSON.stringify(v)}`);
}

function optionalText(v: unknown, name: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  return v.trim() || null;
}

function parseSpeakerCount(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_SPEAKER_COUNT) {
    throw new Error(`speakerCount must be an integer from 1 to ${MAX_SPEAKER_COUNT} (omit it to auto-detect)`);
  }
  return v;
}

/** Validate the RPC arguments into a request. Throws the first problem found. */
export function parseImportRecordingArgs(a: Record<string, unknown>): RecordingImportRequest {
  const path = typeof a.path === "string" ? a.path.trim() : "";
  const pathError = recordingPathError(path);
  if (pathError) throw new Error(pathError);
  return {
    path,
    title: optionalText(a.title, "title"),
    createdAt: parseCreatedAt(a.createdAt),
    folderId: optionalText(a.folderId, "folderId"),
    folderName: optionalText(a.folder, "folder"),
    speakerCount: parseSpeakerCount(a.speakerCount),
  };
}

/** The entry's createdAt: the caller's, else a YYYY-MM-DD in the file name
 *  (cloud-drive syncs rewrite mtime), else the file's mtime, else now — the
 *  same order the transcript import uses (importFiles.ts). */
export function defaultCreatedAt(req: Pick<RecordingImportRequest, "path" | "createdAt">, modifiedMs: number | null | undefined, now = Date.now()): number {
  return req.createdAt ?? dateFromFileName(req.path) ?? modifiedMs ?? now;
}

function speakerCountOf(segments: TranscriptSegment[]): number {
  return new Set(segments.filter((s) => s.text.trim()).map(speakerKey)).size;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Probe the file and refuse what the wizard's first step would refuse. A
 * recording over one hosted upload's length is refused rather than split: the
 * wizard asks before splitting, and saves the parts unanalyzed — that choice
 * stays with the user, in the app.
 */
async function gateFile(settings: Settings, path: string, deps: ImportRecordingDeps): Promise<AudioProbe> {
  let probe: AudioProbe;
  try {
    probe = await deps.probe(path);
  } catch (e) {
    log.warn("importRecording: probe failed", { error: message(e) });
    throw new Error(`cannot read ${path} — the file does not exist or is not readable`);
  }
  const hosted = STT_BY_ID[settings.transcriptionProvider]?.credential === "cloudSession";
  const decision = decideImport(probe, hosted);
  if (decision.kind === "refuse") throw new Error(translate(settings.language, decision.key));
  if (decision.kind === "split") {
    throw new Error(
      `this recording is ${formatLongDuration(decision.durationSeconds, "en")} long, over the ` +
        `${formatLongDuration(HOSTED_MAX_PART_SECONDS, "en")} one Parley Cloud upload can take — ` +
        "import it in the app (drag it onto the window), which offers to split it into parts",
    );
  }
  return probe;
}

/** Voice-diarize; on failure keep the provider's labels and say so. */
async function diarize(
  req: RecordingImportRequest,
  segments: TranscriptSegment[],
  deps: ImportRecordingDeps,
  warnings: string[],
): Promise<{ segments: TranscriptSegment[]; speakerNames: Record<string, string> }> {
  try {
    const { idToSpeaker } = await deps.clusterVoices({
      audioPath: req.path,
      segments,
      numSpeakers: req.speakerCount,
    });
    const diarized = applyVoiceSpeakers(segments, idToSpeaker);
    return { segments: diarized, speakerNames: await deps.restoredSpeakerNames(req.path, diarized) };
  } catch (e) {
    log.warn("importRecording: voice diarization failed; keeping provider labels", { error: message(e) });
    warnings.push(`voice diarization failed (${message(e)}); kept the transcription provider's speaker labels`);
    return { segments, speakerNames: {} };
  }
}

/**
 * Import one recording end to end: gate, transcribe, diarize, save, analyze.
 * `folderId` is the already-resolved destination. Throws (saving nothing) on
 * any failure before the save; once saved, an analysis failure is reported in
 * the result instead, because the transcribed entry is kept either way.
 */
export async function importRecording(
  req: RecordingImportRequest,
  folderId: string | null,
  deps: ImportRecordingDeps,
  onStage: (stage: RecordingImportStage) => void = () => {},
): Promise<RecordingImportResult> {
  const settings = deps.settings();
  // The actionable missing-credential / no-upload message the UI toasts.
  assertUploadTranscribable(settings);
  const probe = await gateFile(settings, req.path, deps);

  // transcribeRecording reports decoding → uploading → transcribing itself.
  const session = await deps.transcribe(settings, req.path, { onProgress: (p) => onStage(p.stage) });
  if (!hasSpokenSegment(session.segments)) {
    throw new Error("the transcription came back without any speech, so nothing was saved");
  }

  onStage("diarizing");
  const warnings: string[] = [];
  const { segments, speakerNames } = await diarize(req, session.segments, deps, warnings);

  onStage("saving");
  const title = req.title ?? titleFromFileName(req.path);
  const createdAt = defaultCreatedAt(req, probe.modifiedMs);
  const id = await deps.save({
    title,
    audioPath: req.path,
    segments,
    speakerNames,
    durationMs: session.durationMs,
    createdAt,
    speechRateHz: session.speechRateHz ?? null,
    folderId,
    named: req.title !== null,
  });
  if (!id) throw new Error("the recording could not be saved (the desktop app is required)");
  log.info("importRecording: saved", { id, segments: segments.length, durationMs: session.durationMs });

  const base = {
    id,
    title,
    createdAt,
    durationMs: session.durationMs,
    folderId,
    speakers: speakerCountOf(segments),
    warnings,
  };
  // Re-read: Settings is its own window and may have changed during a long run.
  const gate = uploadAnalysisGate(deps.settings());
  if (gate !== "analyze") {
    return { ...base, analyzed: false, brief: false, analysisSkipped: gate, analysisError: null };
  }
  onStage("analyzing");
  const analysis = await deps.analyze(id);
  return {
    ...base,
    analyzed: analysis.analyzed,
    brief: analysis.brief,
    analysisSkipped: null,
    analysisError: analysis.error,
  };
}

/** The real side effects: the app's settings, IPC, the history store. */
export async function defaultImportRecordingDeps(): Promise<ImportRecordingDeps> {
  const [{ useStore }, ipc, ingest, speakers, history, analysis] = await Promise.all([
    import("../store"),
    import("../ipc/commands"),
    import("./ingest"),
    import("../speakers/diarize"),
    import("../history/history"),
    import("../analysis/entryAnalysis"),
  ]);
  return {
    settings: () => useStore.getState().settings,
    probe: (path) => ipc.probeUploadAudio({ path }),
    transcribe: ingest.transcribeRecording,
    clusterVoices: speakers.clusterVoices,
    restoredSpeakerNames: speakers.restoredSpeakerNames,
    save: history.saveRecordingImportToHistory,
    analyze: analysis.analyzeSavedEntry,
  };
}
