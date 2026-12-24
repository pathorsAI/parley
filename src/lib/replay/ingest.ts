// Recording upload + batch transcription.
//
// Lets the user pick an audio file, sends it through the selected provider's
// batch transcription API (diarized where the provider supports it, with
// word/segment timestamps), and returns a `ReplaySession` the replay UI can play
// and scrub. Which providers are eligible is gated by `supportsFileUpload` in the
// STT registry — the backend dispatch (`replay.rs::transcribe_file`) must
// implement each one before its flag flips on. Today every provider but Gemini
// qualifies, including hosted Parley Cloud, which batch-transcribes through its
// own endpoint (`sttBatchUrl`) on the signed-in session rather than an API key.

import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

import type { Settings, TranscriptSegment } from "../types";
import { useStore } from "../store";
import type { ReplaySession } from "./types";
import { STT_BY_ID, usesLocalModel } from "../transcription/providers";
import { localFailureCode } from "../transcription/localModels";
import { prepareTranscription, uploadPickBlock } from "../transcription/prepare";
import { blockMessageKey, failureMessageKey, type SurfaceBlock } from "../transcription/errors";
import { normalizeTranscriptText } from "../textNormalize";
import { log } from "../log";
import { recordUsage } from "../usage/log";
import { sttCostUsd } from "../usage/pricing";
import { translate, type TranslationKey } from "../../i18n/messages";
import * as ipc from "../ipc/commands";

/** Coarse progress stages surfaced to the UI while a recording is ingested. */
export type IngestStage = "decoding" | "uploading" | "transcribing";

export interface IngestProgress {
  stage: IngestStage;
}

export interface IngestOptions {
  /** Called as the ingest moves through its stages. */
  onProgress?: (p: IngestProgress) => void;
  /** Ignore a cached transcription of this file and ask the provider again —
   *  re-transcribing a saved recording, where the cached result may be the
   *  very transcript being replaced. */
  fresh?: boolean;
  /** The saved recording this transcribes (its history entry id), sent to
   *  Parley Cloud so the batch job can be tied to it. Absent for a new file. */
  recordingId?: string;
}

/** Audio and video extensions offered in the native file picker. A video goes
 *  through the same path: the backend reads its audio track. */
const AUDIO_EXTENSIONS = [
  "mp3",
  "m4a",
  "wav",
  "aac",
  "flac",
  "ogg",
  "oga",
  "opus",
  "wma",
  "webm",
  "mp4",
  "mov",
  "m4v",
];

/** Plain-text transcript extensions (issue #130's text-ingest path). */
const TRANSCRIPT_EXTENSIONS = ["txt"];

/** Whether a picked/dropped path is a text transcript rather than audio. */
export function isTranscriptPath(path: string): boolean {
  return /\.txt$/i.test(path);
}

const AUDIO_RE = new RegExp(String.raw`\.(${AUDIO_EXTENSIONS.join("|")})$`, "i");

/** Whether a picked/dropped path is an audio recording we can transcribe. */
export function isAudioPath(path: string): boolean {
  return AUDIO_RE.test(path);
}

/**
 * The message for an upload start block. The missing-credential wording
 * ("no-key") covers both hosted Parley (which rides the signed-in session, no
 * key field) and the BYOK providers (a key in Settings) — it names both ways
 * out, so a hosted user is never sent hunting for a key box that doesn't
 * exist. Shared by the pick-time gate and {@link transcribeRecording}, which
 * check the credential at two different moments (before the picker, and again
 * at invoke time). "no-upload" names the provider: naming a specific
 * replacement would go stale the moment the registry changes (it already did
 * once); every other provider handles uploads today.
 */
function uploadBlockMessage(settings: Settings, code: SurfaceBlock<"upload">): string {
  const vars = code === "no-upload" ? { provider: STT_BY_ID[settings.transcriptionProvider].label } : undefined;
  return translate(settings.language, blockMessageKey("upload", code), vars);
}

/** Throw (with the actionable message) unless the configured STT provider can
 *  batch-transcribe an uploaded file. Only audio needs this — text transcripts
 *  import without any provider. Exported for the unit test that pins both
 *  refusal messages. */
export function assertUploadTranscribable(settings: Settings): void {
  const provider = settings.transcriptionProvider;
  const code = uploadPickBlock(settings);
  if (!code) return;
  if (code === "no-upload") log.warn("ingest: rejected, provider has no file-upload support", { provider });
  else log.warn("ingest: missing stt credential", { provider });
  throw new Error(uploadBlockMessage(settings, code));
}

/** What the combined History "+ Import" picker resolved to: one audio file for
 *  the transcribe wizard, or text transcript(s) for the direct import dialog. */
export type ImportPick =
  | { kind: "audio"; path: string }
  | { kind: "transcript"; paths: string[] };

/**
 * The one audio-vs-transcript arbitration rule, shared by the picker
 * ({@link pickImportFiles}) and the window drag-drop ({@link importDroppedPaths})
 * so it literally cannot drift: audio wins when the set mixes kinds (a
 * transcription run takes one file), an only-.txt set imports ALL of them, and
 * anything else is ignored.
 */
export function arbitrateImportPaths(paths: string[]): ImportPick | null {
  const audio = paths.find(isAudioPath);
  if (audio) return { kind: "audio", path: audio };
  const transcripts = paths.filter(isTranscriptPath);
  return transcripts.length ? { kind: "transcript", paths: transcripts } : null;
}

/**
 * THE import entry point (R7): every "import a recording" affordance — Home,
 * the library header, a folder, the coach-feed empty state — runs this one
 * flow, so the accepted formats and the audio-vs-transcript arbitration can
 * never drift between doors. Doors differ only in prefill: a folder passes its
 * `folderId` so the resulting entry is filed there. Throws the STT-gate errors
 * from {@link pickImportFiles} — callers toast them.
 */
export async function startImportFlow(
  opts: { folderId?: string | null } = {},
): Promise<void> {
  const pick = await pickImportFiles(useStore.getState().settings);
  if (!pick) return;
  routeImportPick(pick, opts.folderId ?? null);
}

/**
 * The drag-drop door (no picker): same arbitration + STT gate as every picker
 * door. Throws the same errors as {@link pickImportFiles}, plus two only a drop
 * can cause: nothing in it is importable, or an import is already past its first
 * step (reopening the wizard would pull the running one out from under itself).
 * Callers toast them.
 */
export function importDroppedPaths(paths: string[]): void {
  const pick = arbitrateImportPaths(paths);
  const { settings, ingestWizardOpen, ingestWizardStep } = useStore.getState();
  if (!pick) {
    if (paths.length === 0) return;
    throw new Error(translate(settings.language, "ingest.error.unsupportedFile"));
  }
  if (pick.kind === "audio") {
    if (ingestWizardOpen && ingestWizardStep !== "count") {
      throw new Error(translate(settings.language, "ingest.error.importRunning"));
    }
    assertUploadTranscribable(settings);
  }
  routeImportPick(pick, null);
}

/** Open the right dialog for an arbitrated pick. `folderId` pre-picks the
 *  destination: audio through the meeting folder (the wizard's save snapshots
 *  it via resolveMeetingSave), transcripts by riding on the import dialog. A
 *  null folderId leaves the current pick alone rather than clearing it — both
 *  dialogs SHOW the folder they are about to file into, so an inherited pick is
 *  on screen and one click from being changed. */
function routeImportPick(pick: ImportPick, folderId: string | null): void {
  const { openIngestWizard, openTranscriptImport, setMeetingFolder } = useStore.getState();
  if (pick.kind === "audio") {
    if (folderId) setMeetingFolder(folderId);
    openIngestWizard(pick.path);
  } else {
    openTranscriptImport(pick.paths, folderId);
  }
}

/**
 * One picker for both import flavors — audio recordings AND .txt transcripts
 * (multi-select; a folder's worth of transcripts imports in one go). The STT
 * gate runs only when audio was actually chosen, so transcript import works
 * with any provider and no STT key.
 */
export async function pickImportFiles(settings: Settings): Promise<ImportPick | null> {
  const selected = await open({
    multiple: true,
    directory: false,
    title: "Choose recordings or transcripts",
    filters: [
      { name: "Recording or transcript", extensions: [...AUDIO_EXTENSIONS, ...TRANSCRIPT_EXTENSIONS] },
      { name: "Audio", extensions: AUDIO_EXTENSIONS },
      { name: "Transcript", extensions: TRANSCRIPT_EXTENSIONS },
    ],
  });
  if (selected === null) return null; // user cancelled
  const pick = arbitrateImportPaths(
    (Array.isArray(selected) ? selected : [selected]).filter(Boolean),
  );
  if (pick?.kind === "audio") assertUploadTranscribable(settings);
  return pick;
}

/** The opening words of replay.rs `UNCOMPRESSIBLE_TOO_LARGE`: the backend
 *  refused to send a file it couldn't compress because it's over the hosted
 *  upload limit. */
const UNCOMPRESSIBLE_TOO_LARGE_MARKER = "can't be compressed for upload";

/** The opening of the backend's refusal of a recording longer than hosted
 *  transcription accepts (`HOSTED_TOO_LONG` in transcription/parley.rs: its own
 *  length check, or the cloud's 413 `audio_too_long`). */
const HOSTED_TOO_LONG_MARKER = "longer than 2.5 hours";

/** The message key for a rejected cloud/BYOK `transcribe_file` we can show in
 *  the user's language, or null to keep the backend's own message. */
export function uploadFailureKey(message: string): TranslationKey | null {
  if (message.includes(UNCOMPRESSIBLE_TOO_LARGE_MARKER)) return "ingest.error.uncompressibleTooLarge";
  if (message.includes(HOSTED_TOO_LONG_MARKER)) return "ingest.error.tooLong";
  return null;
}

/** Hosted transcription refused the recording as longer than it accepts
 *  (2.5 h): the backend's own length check or the cloud's 413
 *  `audio_too_long`. Final — the same audio is refused every time, so callers
 *  show it and never retry it. The message is the import wording. */
export class HostedTooLongError extends Error {
  override name = "HostedTooLongError";
}

/** A non-local upload failure, translated when {@link uploadFailureKey} knows it. */
function uploadError(settings: Settings, e: unknown): unknown {
  const message = e instanceof Error ? e.message : String(e);
  const key = uploadFailureKey(message);
  if (key === "ingest.error.tooLong") return new HostedTooLongError(translate(settings.language, key));
  return key ? new Error(translate(settings.language, key)) : e;
}

/** An on-device upload failure in the user's language when it is one we can
 *  explain (out of memory, model missing); anything else keeps its message. */
function localUploadError(settings: Settings, e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);
  const code = localFailureCode(message);
  log.warn("ingest: local transcription failed", { code, error: message });
  const key = failureMessageKey("upload", code);
  if (key) return new Error(translate(settings.language, key));
  return e instanceof Error ? e : new Error(message);
}

/**
 * Transcribe an already-picked recording into a `ReplaySession` (batch
 * transcription via the configured provider, diarized where it supports it).
 * Reports decoding/uploading/transcribing stages.
 */
export async function transcribeRecording(
  settings: Settings,
  audioPath: string,
  opts: IngestOptions = {},
): Promise<ReplaySession> {
  // The shared start gate: a credential, and for on-device STT a downloaded
  // model. (Batch support was checked when the file was picked.)
  const prepared = await prepareTranscription("upload", settings);
  if (!prepared.ok) {
    if (prepared.code === "no-local-model") log.warn("ingest: local model not ready", { model: settings.localSttModel });
    throw new Error(uploadBlockMessage(settings, prepared.code));
  }
  const { request } = prepared;
  const { provider } = request;

  const name = fileNameOf(audioPath);
  log.info("ingest: file selected", { name });

  reportStage(opts, { stage: "decoding" });

  // Language hints come from settings if present; empty lets the provider auto-detect.
  const { languageHints } = request;

  reportStage(opts, { stage: "uploading" });

  // The Rust command uploads the file, creates the async job, polls to
  // completion, then fetches the diarized tokens. It owns the network + secrets.
  // `batchUrl` is set only for hosted Parley, where `apiKey` is the cloud session
  // token rather than a provider key.
  reportStage(opts, { stage: "transcribing" });
  log.info("ingest: transcribe invoke", { provider, languageHints, diarization: request.diarization });
  const result = await ipc.transcribeFile({
    path: audioPath,
    provider,
    apiKey: request.apiKey.trim(),
    model: request.model,
    languageHints,
    // The user's name, company and phrase dictionary, as recognition bias —
    // the same terms voice typing feeds the live session.
    vocabulary: request.vocabulary,
    diarization: request.diarization,
    batchUrl: request.batchUrl ?? null,
    fresh: opts.fresh ?? false,
    recordingId: opts.recordingId ?? null,
  }).catch((e: unknown) => {
    throw usesLocalModel(provider) ? localUploadError(settings, e) : uploadError(settings, e);
  });
  log.info("ingest: transcription ok", {
    segments: result.segments.length,
    durationMs: result.durationMs,
    cached: result.cached,
  });

  // Providers may return Simplified for zh audio; convert to Traditional to match the
  // live transcription path (tauriEvents.ts also normalizes segments), and apply
  // the phrase dictionary so known variants read the same everywhere.
  const segments: TranscriptSegment[] = await Promise.all(
    result.segments.map(async (s) => ({
      id: s.id,
      source: "them" as const,
      speaker: s.speaker,
      text: await normalizeTranscriptText(s.text),
      isFinal: true,
      startMs: s.startMs,
      endMs: s.endMs,
    }))
  );

  const durationMs =
    result.durationMs ||
    segments.reduce((max, s) => Math.max(max, s.endMs), 0);

  // Bill the audio transcription — but only when it actually hit the provider. A
  // cache hit cost nothing, so recording it would over-count. (LLM costs for evals
  // etc. are billed separately via recordLlmUsage.)
  if (!result.cached && durationMs > 0) {
    const seconds = durationMs / 1000;
    const costUsd = sttCostUsd(provider, seconds);
    log.debug("ingest: stt usage recorded", { provider, seconds, costUsd, cached: false });
    void recordUsage({
      kind: "stt",
      category: "transcription",
      provider,
      model: "",
      seconds,
      costUsd,
    });
  } else {
    log.debug("ingest: billing skipped (cached)");
  }

  return {
    id: crypto.randomUUID(),
    name,
    audioPath,
    // Asset protocol URL — supports HTTP range requests so the <audio> element
    // can seek/scrub. Enabled via tauri.conf.json app.security.assetProtocol.
    audioSrc: convertFileSrc(audioPath),
    durationMs,
    createdAt: Date.now(),
    segments,
    speakerNames: {},
    speechRateHz: result.speechRateHz || null,
  };
}

/** Surface a progress stage to both the UI callback and the log file. */
function reportStage(opts: IngestOptions, p: IngestProgress): void {
  log.debug("ingest: stage", { stage: p.stage });
  opts.onProgress?.(p);
}

/** Last path component of an absolute file path (handles / and \\). */
export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
