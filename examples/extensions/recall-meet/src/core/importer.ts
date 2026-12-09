// Post-meeting import. The transport is behind `ImportSink`; the desktop host
// implements it as a `recordings.import` request over stdio.

import type { ImportBody, ImportResult } from "./parley.ts";
import { idempotencyKey } from "./parley.ts";
import { buildImportBody, type ImportContext } from "./convert.ts";
import type { RecallBot, RecallClient } from "./recall.ts";

export interface ImportSink {
  importRecording(body: ImportBody, idempotencyKey: string): Promise<ImportResult>;
}

export type ImportOutcome =
  | { kind: "imported"; recordingId: string; segments: number; audioUploaded: boolean }
  | { kind: "not-ready"; reason: string };

export interface ImportOptions extends ImportContext {
  fetch?: typeof fetch;
}

export async function importBot(
  recall: RecallClient,
  sink: ImportSink,
  bot: RecallBot,
  opts: ImportOptions = {},
): Promise<ImportOutcome> {
  const blocks = await recall.fetchTranscript(bot);
  // An import always carries a transcript.
  if (!blocks) return { kind: "not-ready", reason: "transcript not available yet" };

  const audioUrl = opts.withAudio === false ? null : await recall.audioDownloadUrl(bot).catch(() => null);
  const body = buildImportBody(bot, blocks, { ...opts, withAudio: Boolean(audioUrl) });
  if (body.segments.length === 0) return { kind: "not-ready", reason: "transcript is empty" };

  const result = await sink.importRecording(body, idempotencyKey(bot.id));

  let audioUploaded = false;
  if (audioUrl && result.audioUpload?.url) {
    const audio = await recall.downloadAudio(audioUrl);
    await uploadAudio(result.audioUpload.url, audio, opts.fetch ?? fetch);
    audioUploaded = true;
  }
  return { kind: "imported", recordingId: result.id, segments: body.segments.length, audioUploaded };
}

/**
 * Upload audio to the URL Parley returned. Multipart upload is not defined yet,
 * so we stream a single PUT, which works for a presigned single-part URL.
 */
export async function uploadAudio(url: string, audio: Response, fetchImpl: typeof fetch): Promise<void> {
  const res = await fetchImpl(url, {
    method: "PUT",
    headers: { "Content-Type": audio.headers.get("Content-Type") ?? "audio/mpeg" },
    body: audio.body,
    // Required by Node's fetch for streamed bodies; ignored by Workers.
    duplex: "half",
  } as RequestInit);
  if (!res.ok) throw new Error(`audio upload failed: ${res.status}`);
}
