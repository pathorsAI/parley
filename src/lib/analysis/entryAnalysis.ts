// The first analysis of a saved recording nobody has open — the headless
// counterpart of what the study pipeline runs over the recording on screen
// (studyPipeline.ts), for the MCP `import_recording` door, which saves the
// entry WITHOUT loading it into the main window:
//
//   findings (meeting kind detection + the timeline pass)
//     → action items (marks the entry `analyzed`)
//       → brief
//
// Same model calls, same inputs and the same entry fields as the on-screen
// runners (engine.runAnalysis, actionItems.runActionItems,
// briefRun.runBriefGeneration). Delivery and filing are not run here: delivery
// waits until the recording says which speaker is the user, and filing is
// already queued by the save (filingQueue.ts) — both run as they would for any
// saved recording.
//
// Every stage is registered in the in-flight registry for the whole pass, so
// opening the recording mid-pass restores those stages as "running" instead of
// dispatching a second, duplicate model call; each lands through landStage —
// into the store when the recording is on screen, onto the entry either way.

import { useStore, hasSpokenSegment, meetingBriefText } from "../store";
import { hasProviderKey } from "../ai/settings";
import { detectMeetingKind } from "../ai/meetingKind";
import { analyzeTimeline } from "../ai/timeline";
import { generateActionItems } from "../ai/actionItems";
import { generatePostMeetingReport } from "../ai/report";
import { analysisSignature, lensOf } from "./lens";
import { applyFindings } from "./engine";
import { landStage, type RunHandle } from "./runGuard";
import { runRegistry, type StudyStage } from "./runRegistry";
import { studyErrorMessage } from "./errorMessage";
import { log } from "../log";
import type { ActionItem, MeetingKind, TimelineEvent } from "../types";
import type { HistoryEntry } from "../history/types";

/** How the pass went. `analyzed` = findings AND action items landed (the
 *  entry's own `analyzed` flag); `error` is the first stage failure, if any. */
export interface EntryAnalysisResult {
  analyzed: boolean;
  brief: boolean;
  meetingKind: MeetingKind | null;
  error: string | null;
}

const STAGES = ["findings", "actions", "brief"] as const satisfies readonly StudyStage[];
type EntryStage = (typeof STAGES)[number];

// Registry tokens of their own (negative, like the background filing pass), so
// a flight here can never be mistaken for an on-screen run's token.
let seq = -1_000_000;

/** A RunHandle bound to a saved entry rather than to the session on screen
 *  (same shape as filingRun's background handle). */
function entryHandle(entryId: string, stage: EntryStage, token: number, signal: AbortSignal): RunHandle {
  let ended = false;
  return {
    superseded: () => signal.aborted,
    alive: () => {
      const s = useStore.getState();
      return !signal.aborted && s.loadedHistoryId === entryId && !s.replayReadOnly;
    },
    target: () => ({ entryId, readOnlyId: null }),
    end: () => {
      if (ended) return;
      ended = true;
      runRegistry.remove(entryId, stage, token);
    },
    signal,
  };
}

/** Why the pass would not start for this entry, or null to go. */
function startBlock(entryId: string): string | null {
  const s = useStore.getState();
  if (!hasProviderKey(s.settings, "deep")) return "no deep-lane AI provider is configured";
  // On screen, the study pipeline owns it.
  if (s.loadedHistoryId === entryId || runRegistry.stagesFor(entryId).size > 0) {
    return "the recording is open in the app, which analyzes it there";
  }
  return null;
}

async function readSavedEntry(entryId: string): Promise<HistoryEntry> {
  const { entryWritesSettled, readEntry } = await import("../history/entryStore");
  await entryWritesSettled(entryId);
  return (await readEntry(entryId)).meta;
}

/** A stage that will not run after all: leave the registry, and if the
 *  recording is on screen (where it was restored as "running"), put it back
 *  to idle so the on-screen pipeline can pick it up. */
async function dropStage(handle: RunHandle, stage: EntryStage): Promise<void> {
  await landStage(handle, {
    stage,
    patch: null,
    apply: () => {
      const s = useStore.getState();
      if (stage === "actions") s.setActionItemsStatus("idle");
      else if (stage === "brief") s.setBriefStatus("idle");
      else s.setAnalysisStatus("idle");
    },
  });
}

/**
 * Run findings → action items → brief over a saved entry and persist each onto
 * it. Never throws: a failed stage is reported in the result and left for the
 * study pipeline to retry when the recording is opened (findings / action items
 * unsaved, a brief failure saved as `briefFailed`, exactly as on screen).
 */
export async function analyzeSavedEntry(entryId: string): Promise<EntryAnalysisResult> {
  const notRun = (error: string): EntryAnalysisResult => ({ analyzed: false, brief: false, meetingKind: null, error });
  const blocked = startBlock(entryId);
  if (blocked) return notRun(blocked);

  let entry: HistoryEntry;
  try {
    entry = await readSavedEntry(entryId);
  } catch (e) {
    log.warn("entryAnalysis: could not read the entry", { entryId, error: String(e) });
    return notRun("the saved recording could not be read back");
  }
  const segments = entry.segments ?? [];
  if (!hasSpokenSegment(segments)) return notRun("the recording has no spoken transcript");

  const { settings, evaluations } = useStore.getState();
  const names = entry.speakerNames ?? {};
  const meetingContext = meetingBriefText({
    meetingContext: entry.meetingContext ?? "",
    meetingBatna: entry.meetingBatna ?? "",
    meetingTarget: entry.meetingTarget ?? "",
    meetingFloor: entry.meetingFloor ?? "",
  });

  const controller = new AbortController();
  const token = --seq;
  const handles = {} as Record<EntryStage, RunHandle>;
  for (const stage of STAGES) {
    runRegistry.add(entryId, stage, token);
    handles[stage] = entryHandle(entryId, stage, token, controller.signal);
  }
  log.info("entryAnalysis: start", { entryId, segments: segments.length });

  const errorOf = (e: unknown) => studyErrorMessage(e, settings.llmProviders.deep);
  let firstError: string | null = null;

  // ── findings ──
  let kind: MeetingKind | null = entry.meetingKind ?? null;
  let findings: TimelineEvent[] = [];
  try {
    if (kind === null && hasProviderKey(settings, "realtime")) {
      kind = await detectMeetingKind({ settings, segments, meetingContext, names, signal: controller.signal });
    }
    const evals = settings.evaluations;
    const detected = kind;
    findings = await analyzeTimeline({
      settings,
      segments,
      evals,
      meetingContext,
      names,
      mode: "replay",
      lens: lensOf(detected),
      signal: controller.signal,
    });
    const events = findings;
    await landStage(handles.findings, {
      stage: "findings",
      apply: () => applyFindings(events, detected, analysisSignature(detected, evals)),
      patch: { findings: events, meetingKind: detected },
      persistWhileLoaded: true,
      pushWhileLoaded: false,
    });
  } catch (err) {
    const message = await errorOf(err);
    log.error("entryAnalysis: findings failed", { entryId, error: String(err) });
    await landStage(handles.findings, {
      stage: "findings",
      error: message,
      apply: () => {
        useStore.getState().setAnalysisError(message);
        useStore.getState().setAnalysisStatus("error");
      },
      patch: null,
    });
    await dropStage(handles.actions, "actions");
    await dropStage(handles.brief, "brief");
    return { analyzed: false, brief: false, meetingKind: kind, error: message };
  }

  // ── action items ──
  const lens = lensOf(kind);
  let items: ActionItem[] = [];
  let analyzed = false;
  try {
    items = await generateActionItems({
      settings,
      segments,
      findings,
      meetingContext,
      names,
      lens,
      signal: controller.signal,
    });
    const landed = items;
    await landStage(handles.actions, {
      stage: "actions",
      apply: () => {
        useStore.getState().setActionItems(landed);
        useStore.getState().setActionItemsStatus("done");
      },
      patch: { findings, actionItems: landed, analyzed: true, meetingKind: kind },
      persistWhileLoaded: true,
    });
    analyzed = true;
  } catch (err) {
    const message = await errorOf(err);
    firstError ??= message;
    log.error("entryAnalysis: action items failed", { entryId, error: String(err) });
    await landStage(handles.actions, {
      stage: "actions",
      error: message,
      apply: () => {
        useStore.getState().setActionItemsError(message);
        useStore.getState().setActionItemsStatus("error");
      },
      patch: null,
    });
  }

  // ── brief (after the action items settle, as the pipeline orders it) ──
  let brief = false;
  try {
    const text = await generatePostMeetingReport({
      settings,
      segments,
      evaluations,
      todos: items.map((a) => ({ id: a.id, text: a.text, done: a.done })),
      names,
      meetingContext,
      lens,
      signal: controller.signal,
      onDelta: () => {},
    });
    await landStage(handles.brief, {
      stage: "brief",
      apply: () => {
        useStore.getState().setBrief(text);
        useStore.getState().setBriefStatus("done");
      },
      patch: { brief: text, briefFailed: false },
      persistWhileLoaded: true,
    });
    brief = true;
  } catch (err) {
    const message = await errorOf(err);
    firstError ??= message;
    log.error("entryAnalysis: brief failed", { entryId, error: String(err) });
    await landStage(handles.brief, {
      stage: "brief",
      error: message,
      apply: () => {
        useStore.getState().setBrief(null);
        useStore.getState().setBriefError(message);
        useStore.getState().setBriefStatus("error");
      },
      patch: { briefFailed: true },
      persistWhileLoaded: true,
    });
  }

  log.info("entryAnalysis: done", { entryId, analyzed, brief, kind });
  return { analyzed, brief, meetingKind: kind, error: firstError };
}
