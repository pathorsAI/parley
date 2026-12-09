// The frontend half of the extension host: saving what extensions import,
// tracking the live sources they add, and reporting the app's own events
// (a recording saved or analyzed, a draft about to start, a button pressed)
// to the extensions that subscribed. The backend (src-tauri/src/extensions*)
// runs the processes and checks every permission; this side only owns what
// the library and the screens own.

import { toast } from "sonner";
import * as ipc from "../ipc/commands";
import {
  EXTENSIONS_CHANGED_EVENT,
  EXTENSION_IMPORT_EVENT,
  EXTENSION_LIVE_ERROR_EVENT,
  EXTENSION_LIVE_EVENT,
  MEETING_STATUS_EVENT,
  listenIfTauri,
  type ExtensionImportBody,
  type UnlistenFn,
} from "../ipc/events";
import type { HistoryEntry, HistoryEntrySummary } from "../history/types";
import type { TranscriptSegment } from "../types";
import type { MeetingDraft } from "../store/prep";
import { useStore } from "../store";
import { translate } from "../../i18n/messages";
import { log } from "../log";
import { extensionName, localized, useExtensions } from "./store";

/** What `recordings.import` answers. */
export interface ImportResult {
  id: string;
  source: "extension";
  extensionId: string;
  /** True when this extension had already imported that `externalId`: the
   *  earlier recording is returned and nothing new is saved. */
  duplicate: boolean;
}

/**
 * The import body as a transcript save: speakers become numbered voices of
 * the extension's own source (`ext:<id>`), named as the extension named them.
 * Pure + exported for testing.
 */
export function importBodyToSave(
  extensionId: string,
  body: ExtensionImportBody,
  now: number,
  fallbackTitle: string,
): {
  title: string;
  segments: TranscriptSegment[];
  speakerNames: Record<string, string>;
  durationMs: number;
  createdAt: number;
  externalId: string | null;
} {
  const source = `ext:${extensionId}` as const;
  const numbers = new Map<string, number>();
  const speakerNames: Record<string, string> = {};
  const segments: TranscriptSegment[] = [];
  for (const seg of body.segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const name = seg.speaker?.trim() ?? "";
    let speaker = 0;
    if (name) {
      speaker = numbers.get(name) ?? numbers.size + 1;
      if (!numbers.has(name)) {
        numbers.set(name, speaker);
        speakerNames[`${source}-${speaker}`] = name;
      }
    }
    segments.push({
      id: `${source}-${segments.length}`,
      source,
      speaker,
      text,
      isFinal: true,
      startMs: seg.startMs,
      endMs: Math.max(seg.endMs, seg.startMs),
    });
  }
  segments.sort((a, b) => a.startMs - b.startMs);
  const lastEnd = segments.reduce((m, s) => Math.max(m, s.endMs), 0);
  const startedAt = body.startedAt ? Date.parse(body.startedAt) : Number.NaN;
  return {
    title: body.title?.trim() || fallbackTitle,
    segments,
    speakerNames,
    durationMs: body.durationMs && body.durationMs > 0 ? Math.max(body.durationMs, lastEnd) : lastEnd,
    createdAt: Number.isFinite(startedAt) ? startedAt : now,
    externalId: body.externalId?.trim() || null,
  };
}

/** The recording this extension already imported under `externalId`, if any. */
export function findImported(
  summaries: readonly HistoryEntrySummary[],
  extensionId: string,
  externalId: string | null,
): HistoryEntrySummary | null {
  if (!externalId) return null;
  return summaries.find((s) => s.extensionId === extensionId && s.externalId === externalId) ?? null;
}

// Imports run one at a time, so two pushes of the same meeting cannot both
// miss the dedupe check and save twice.
let importQueue: Promise<unknown> = Promise.resolve();

async function saveImport(extensionId: string, body: ExtensionImportBody): Promise<ImportResult> {
  const { listHistory } = await import("../history/entryStore");
  const { saveTranscriptToHistory } = await import("../history/history");
  const language = useStore.getState().settings.language;
  const name = extensionName(useExtensions.getState().extensions, extensionId, language);
  const save = importBodyToSave(
    extensionId,
    body,
    Date.now(),
    translate(language, "extensions.import.defaultTitle", { name }),
  );
  if (!save.segments.length) throw new Error("every segment is empty");
  const existing = findImported(await listHistory(), extensionId, save.externalId);
  if (existing) return { id: existing.id, source: "extension", extensionId, duplicate: true };
  const folderId = body.folderId ? await knownFolder(body.folderId) : null;
  const id = await saveTranscriptToHistory({
    title: save.title,
    segments: save.segments,
    speakerNames: save.speakerNames,
    durationMs: save.durationMs,
    createdAt: save.createdAt,
    folderId,
    extension: { id: extensionId, externalId: save.externalId },
  });
  if (!id) throw new Error("the library is not available");
  log.info("extensions: recording imported", { extensionId, id, segments: save.segments.length });
  toast.success(translate(language, "extensions.import.saved", { name, title: save.title }));
  return { id, source: "extension", extensionId, duplicate: false };
}

/** `folderId` when it names a personal folder, else null (the root). */
async function knownFolder(folderId: string): Promise<string | null> {
  const { listFoldersFresh } = await import("../history/folders");
  const folders = await listFoldersFresh().catch(() => []);
  return folders.some((f) => f.id === folderId && !f.archivedAt) ? folderId : null;
}

/**
 * Subscribe the main window to the extension host: the installed list, imports
 * to save, live sources joining and leaving. Returns one unlisten for all.
 */
export async function listenForExtensions(): Promise<UnlistenFn> {
  const store = useExtensions.getState();
  store.refresh().catch(() => {});
  const unlisteners = await Promise.all([
    listenIfTauri(EXTENSIONS_CHANGED_EVENT, () => {
      useExtensions.getState().refresh().catch(() => {});
    }),
    listenIfTauri(EXTENSION_IMPORT_EVENT, (event) => {
      const { requestId, extensionId, body } = event.payload;
      const run = importQueue.then(() => saveImport(extensionId, body));
      importQueue = run.catch(() => {});
      run
        .then((data) => ipc.extensionReply({ requestId, ok: true, data }))
        .catch((error) => {
          log.warn("extensions: import failed", { extensionId, error: String(error) });
          return ipc.extensionReply({ requestId, ok: false, error: String(error) });
        })
        .catch(() => {});
    }),
    listenIfTauri(EXTENSION_LIVE_EVENT, (event) => {
      const p = event.payload;
      useExtensions.getState().setLiveSource(
        p.source,
        p.state === "attached"
          ? { extensionId: p.extensionId, streamId: p.streamId, kind: p.kind, label: p.label }
          : null,
      );
    }),
    listenIfTauri(EXTENSION_LIVE_ERROR_EVENT, (event) => {
      const p = event.payload;
      const language = useStore.getState().settings.language;
      const id = p.source.startsWith("ext:") ? p.source.slice(4) : p.source;
      const name = extensionName(useExtensions.getState().extensions, id, language);
      log.warn("extensions: live audio failed", { source: p.source, code: p.code, message: p.message });
      toast.error(translate(language, "extensions.live.audioFailed", { name }));
    }),
    // A new meeting starts with no extension sources.
    listenIfTauri(MEETING_STATUS_EVENT, (event) => {
      if (event.payload === "recording") useExtensions.getState().clearLiveSources();
    }),
  ]);
  return () => unlisteners.forEach((u) => u());
}

// ── The app's events, reported to subscribed extensions ─────────────────────

function dispatch(kind: ipc.ExtensionAppEvent, data: unknown): void {
  // Only when an enabled extension subscribed. Before the list has loaded no
  // extension process is up to hear it either (both start with the app).
  const installed = useExtensions.getState().extensions;
  if (!installed?.some((e) => e.enabled && e.state === "running" && e.events.includes(kind))) return;
  ipc.extensionDispatchEvent({ kind, data }).catch((error) =>
    log.warn("extensions: event dispatch failed", { kind, error: String(error) }),
  );
}

/** `recording.saved`: a meeting or an import landed in the library. */
export function notifyRecordingSaved(entry: Pick<HistoryEntry, "id" | "title" | "createdAt" | "durationMs" | "source" | "extensionId">): void {
  dispatch("recording.saved", {
    recordingId: entry.id,
    title: entry.title,
    startedAt: new Date(entry.createdAt).toISOString(),
    durationMs: entry.durationMs,
    source: entry.source,
    ...(entry.extensionId ? { extensionId: entry.extensionId } : {}),
  });
}

/** `recording.analyzed`: a recording's analysis finished. */
export function notifyRecordingAnalyzed(recordingId: string, title: string): void {
  dispatch("recording.analyzed", { recordingId, title });
}

/** The draft fields extensions see (`drafts:read`). */
export interface DraftForExtension {
  id: string;
  title: string;
  startsAt: string | null;
  endsAt?: string | null;
  /** The first video-call link in the draft's notes, if any. */
  meetingUrl?: string | null;
  attendees?: string[];
}

/** Video-call links Parley recognizes in a draft's notes (an invite pasted
 *  into the context), for extensions that join the call. One simple pattern per
 *  provider, so each stays readable and none can backtrack badly. */
const MEETING_LINKS: readonly RegExp[] = [
  /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i,
  /https:\/\/(?:[\w-]+\.)?zoom\.us\/(?:j|my|w)\/[^\s<>"')]+/i,
  /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"')]+/i,
  /https:\/\/teams\.live\.com\/meet\/[^\s<>"')]+/i,
  /https:\/\/[\w-]+\.webex\.com\/[^\s<>"')]+/i,
];

/** The first video-call link in `text`, if any. Pure + exported for testing. */
export function meetingUrlIn(text: string): string | null {
  let first: RegExpExecArray | null = null;
  for (const pattern of MEETING_LINKS) {
    const match = pattern.exec(text);
    if (match && (first === null || match.index < first.index)) first = match;
  }
  return first?.[0] ?? null;
}

/** A saved draft as extensions see it. */
export function draftForExtension(draft: Pick<MeetingDraft, "id" | "title" | "meetingAt" | "meetingEndAt" | "meetingContext">): DraftForExtension {
  return {
    id: draft.id,
    title: draft.title,
    startsAt: draft.meetingAt == null ? null : new Date(draft.meetingAt).toISOString(),
    endsAt: draft.meetingEndAt == null ? null : new Date(draft.meetingEndAt).toISOString(),
    meetingUrl: meetingUrlIn(draft.meetingContext),
  };
}

/** `draft.upcoming`: a scheduled meeting is about to start. */
export function notifyDraftUpcoming(draft: DraftForExtension): void {
  dispatch("draft.upcoming", { draft });
}

/** A manifest-declared button was pressed. */
export async function invokeExtensionAction(
  extensionId: string,
  actionId: string,
  context: { on: ipc.ExtensionActionPlace; draft?: DraftForExtension; recordingId?: string; meetingId?: string },
): Promise<void> {
  const language = useStore.getState().settings.language;
  const ext = useExtensions.getState().extensions?.find((e) => e.id === extensionId);
  try {
    await ipc.extensionInvokeAction({ extensionId, actionId, context });
  } catch (error) {
    log.warn("extensions: action failed", { extensionId, actionId, error: String(error) });
    toast.error(
      translate(language, "extensions.action.failed", { name: ext ? localized(ext.name, language) : extensionId }),
    );
  }
}
