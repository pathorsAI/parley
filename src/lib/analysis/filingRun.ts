import { useStore, isTrimmed, hasSpokenSegment } from "../store";
import { hasProviderKey } from "../ai/settings";
import { folderExamples, suggestFiling } from "../ai/filing";
import { filingChoices, listLocalFolders } from "../history/folders";
import { landStage, makeRunGuard, type RunHandle } from "./runGuard";
import { runRegistry } from "./runRegistry";
import { isSampleEntry } from "../onboarding/sample";
import type { FilingSuggestion, TranscriptSegment } from "../types";
import type { HistoryEntry } from "../history/types";
import { log } from "../log";

/**
 * Name the loaded recording (the title is applied at once — see
 * applySuggestedTitle) and propose the folders it could be
 * filed under, into the store and onto the loaded entry. The ONE entry point for
 * both the study pipeline (which dispatches it as soon as there is a transcript
 * — it depends on nothing upstream) and a manual regenerate (`force`
 * re-runs over a done/error state; the pipeline never forces). A run that
 * outlives its recording being on screen still saves its suggestion onto that
 * entry; a superseded run is discarded (runGuard).
 *
 * Unlike the report artifacts this rides the cheap REALTIME lane, so a user who
 * only configured that provider still gets the suggestion.
 *
 * ONCE per recording, across devices: a recording whose entry says the pass
 * already ran (`filingSuggested`, or a suggestion still pending — including one a
 * phone wrote and the cloud brought down) restores with filingStatus "done"
 * (store.restoredStudyStatuses), and this runner declines anything not "idle".
 * A second pass would only produce a second, different title for the same
 * recording.
 */
const guard = makeRunGuard("filing");

/** Cancel the filing pass running for the recording on screen. */
export function cancelFilingSuggestion(): boolean {
  // A background pass that was naming the recording on screen counts too: a
  // regenerate must not leave it to land over the fresh run.
  const id = useStore.getState().loadedHistoryId;
  const background = id ? cancelBackgroundFiling(id) : false;
  return guard.cancel() || background;
}

// Recordings whose pass came back empty this session (replay and entry ids).
// Not persisted (see the landing below), so reopening one restores "idle" — and
// without this the same device would pay for the same empty answer on every
// open. Process-lifetime only: a restart, or another device, tries again.
const emptyThisSession = new Set<string>();
function rememberEmpty(...ids: (string | null | undefined)[]): void {
  for (const id of ids) if (id) emptyThisSession.add(id);
}

/** Whether a non-forced run should not start at all. Returns true after marking
 *  the stage done when this session already got an empty answer for it. */
function alreadyAnswered(state: ReturnType<typeof useStore.getState>): boolean {
  if (state.filingStatus !== "idle") return true;
  const key = state.loadedHistoryId ?? state.replay?.id;
  if (key && emptyThisSession.has(key)) {
    state.setFilingStatus("done");
    return true;
  }
  // Belt and braces for the once-per-recording rule above: a pending suggestion
  // on screen means the pass already ran, whatever the status says.
  return state.filingSuggestion != null;
}

/**
 * Renamed while the pass ran: the user has named it, which answers the title
 * half (the same rule renameHistoryEntry applies to a pending suggestion). Only
 * checkable while the recording is still on screen; the folders stand — and
 * with no folders left either, there is nothing to suggest.
 */
function withoutStaleTitle(
  suggestion: FilingSuggestion | null,
  titleAtStart: string,
  run: RunHandle,
): FilingSuggestion | null {
  if (!suggestion?.title || !run.alive()) return suggestion;
  if ((useStore.getState().replay?.name ?? "") === titleAtStart) return suggestion;
  return suggestion.folders.length > 0 ? { ...suggestion, title: "" } : null;
}

/**
 * A recovered recording (HistoryEntry.recovered — Parley quit, crashed or
 * lost the page mid-meeting) keeps its live name and its （已復原） mark: the
 * name is what tells the user it was cut off. So its suggestion carries the
 * folders only. Persisting it title-less (with filingSuggested) also stops
 * any other device from naming it later.
 */
async function withoutTitleIfRecovered(
  suggestion: FilingSuggestion | null,
  entryId: string | null | undefined,
): Promise<FilingSuggestion | null> {
  if (!suggestion?.title || !entryId) return suggestion;
  try {
    const { readEntry } = await import("../history/entryStore");
    const { meta } = await readEntry(entryId);
    if (!meta.recovered) return suggestion;
  } catch (e) {
    // Unreadable: keep the suggestion as it is, the rename re-checks the title.
    log.warn("filing: reading the entry failed", { entryId, error: String(e) });
    return suggestion;
  }
  return suggestion.folders.length > 0 ? { ...suggestion, title: "" } : null;
}

/**
 * Name the recording with the suggested title, right away. The title is not a
 * suggestion any more (only the folder is): a recording called
 * "即時會議 · <date>" helps nobody, and the user can still rename it. Goes
 * through the user's rename path (renameHistoryEntry), which also clears the
 * suggestion's title on disk and in the store, then flags the name as
 * Parley's for the page header's "auto-named" tag — until anyone renames it.
 *
 * Only while the recording still carries the name it had when the pass
 * started: a rename in the meantime is the user's answer. On screen that was
 * already checked (withoutStaleTitle blanks the title); off screen the saved
 * entry's own title is checked. Read-only recordings never get here — the
 * runner declines them, and they have no entry id.
 */
async function applySuggestedTitle(
  entryId: string,
  title: string,
  titleAtStart: string,
  landedOnScreen: boolean,
): Promise<void> {
  try {
    if (!landedOnScreen) {
      const { readEntry } = await import("../history/entryStore");
      const { meta } = await readEntry(entryId);
      if ((meta.title ?? "") !== titleAtStart) return;
    }
    const history = await import("../history/history");
    await history.renameHistoryEntry(entryId, title);
    const s = useStore.getState();
    if (s.loadedHistoryId === entryId) s.renameReplay(title);
    s.setTitleAutoApplied(entryId);
  } catch (e) {
    // The suggestion keeps its title (nothing cleared it), so nothing is lost.
    log.warn("filing: applying the suggested title failed", { entryId, error: String(e) });
  }
}

/** What a filing pass reads: the recording's transcript and the context the
 *  model sees. The on-screen pass takes it from the store, the background pass
 *  from the saved entry — the SAME fields either way, so every recording gets
 *  the same answer wherever the pass ran. */
interface FilingInput {
  settings: ReturnType<typeof useStore.getState>["settings"];
  /** Already trimmed to the keep-window (a saved entry has none). */
  segments: TranscriptSegment[];
  names: Record<string, string>;
  meetingContext: string;
  /** The recording's name when the pass starts (the rename check's baseline). */
  currentTitle: string;
  /** The replay session id, when the recording is on screen (empty-answer key). */
  sessionId: string | null;
}

/**
 * The folder menu the model chooses from: every live folder with the user's
 * note and the titles of what it already holds, so a folder is judged by its
 * contents rather than its name. Archived folders are left out — the user put
 * them away, and a suggestion to file today's call into one would undo that.
 *
 * The examples come from the local library list; when it cannot be read the
 * menu falls back to names and notes, which is what the pass always had.
 */
async function filingFolders(
  entryId: string | null
): Promise<{ id: string; name: string; note?: string; recent: string[] }[]> {
  let examples = new Map<string, string[]>();
  try {
    const { listHistory } = await import("../history/history");
    examples = folderExamples(await listHistory(), entryId);
  } catch (e) {
    log.warn("filing: reading folder examples failed", { error: String(e) });
  }
  return filingChoices(listLocalFolders()).map((f) => ({
    id: f.id,
    name: f.name,
    note: f.note,
    recent: examples.get(f.id) ?? [],
  }));
}

/**
 * THE filing pass, for one recording: ask for a suggestion, keep the user's
 * answers (a rename mid-pass, a recovered recording's name), land it through
 * runGuard's landStage (store when on screen, the entry when not), then name
 * the recording. Both the on-screen runner and the background one
 * ({@link runFilingForEntry}) come through here with their own RunHandle.
 */
async function filingPass(run: RunHandle, input: FilingInput): Promise<void> {
  try {
    let suggestion = await suggestFiling({
      settings: input.settings,
      segments: input.segments,
      names: input.names,
      // The plain per-meeting context only — not the desktop-only negotiation
      // setup meetingBriefText folds in, since the phones have no such fields
      // and the model must see the same inputs on every platform.
      meetingContext: input.meetingContext,
      folders: await filingFolders(run.target().entryId ?? null),
      currentTitle: input.currentTitle,
      signal: run.signal,
    });
    suggestion = withoutStaleTitle(suggestion, input.currentTitle, run);
    suggestion = await withoutTitleIfRecovered(suggestion, run.target().entryId);
    // A null suggestion — nothing usable (the title failed the gates and no
    // folder survived) or a failed call — is done for THIS session only: the
    // stage reads "done" so the scheduler leaves it alone, but nothing is
    // persisted. Writing filingSuggested: true would sync to the cloud and stop
    // every other device from trying, over a result that offered nothing; the
    // same rule holds on iOS and Android. A usable suggestion IS persisted with
    // the flag, so the recording never pays for the pass a second time
    // (HistoryEntry.filingSuggested).
    // A cancelled pass also comes back null (suggestFiling swallows the abort),
    // but it was never answered — remembering it would make the restart that
    // cancelled it decline to run.
    if (!suggestion && !run.superseded()) rememberEmpty(input.sessionId, run.target().entryId);
    const entryId = run.target().entryId;
    let landedOnScreen = false;
    await landStage(run, {
      stage: "filing",
      apply: () => {
        landedOnScreen = true;
        useStore.getState().setFilingSuggestion(suggestion);
        useStore.getState().setFilingStatus("done");
      },
      patch: suggestion ? { filingSuggestion: suggestion, filingSuggested: true } : null,
      persistWhileLoaded: true,
    });
    // After the suggestion is on disk, so the rename's own write (which clears
    // the suggestion's title) is the one that lands last.
    const title = suggestion?.title.trim() ?? "";
    if (title && entryId && !run.superseded()) {
      await applySuggestedTitle(entryId, title, input.currentTitle, landedOnScreen);
    }
  } catch (e) {
    if (run.superseded()) log.info("filing: superseded pass ended", { error: String(e) });
    else log.error("filing: suggestion failed", { error: String(e) });
    await landStage(run, {
      stage: "filing",
      error: String(e),
      apply: () => useStore.getState().setFilingStatus("error"),
      patch: null,
    });
  } finally {
    run.end();
  }
}

export async function runFilingSuggestion(opts?: { force?: boolean }): Promise<void> {
  const state = useStore.getState();
  if (state.filingStatus === "running") return;
  // The background pass is already naming this recording (it started before
  // the user opened it): that IS the pass, still running. A manual regenerate
  // replaces it instead.
  if (backgroundYields(state.loadedHistoryId, opts?.force)) return;
  if (!opts?.force && alreadyAnswered(state)) return;
  if (!hasProviderKey(state.settings, "realtime")) return;
  // A read-only org recording can be neither renamed nor refiled, so a suggestion
  // for it would be pure spend on something the user cannot act on.
  if (state.replayReadOnly) return;
  // Honor the trim keep-window, same as the analysis + brief passes.
  const segments = state.segments.filter((s) => !isTrimmed(s, state.replayTrim));
  if (!hasSpokenSegment(segments)) return;

  const run = guard.begin();
  state.setFilingStatus("running");
  await filingPass(run, {
    settings: state.settings,
    segments,
    names: state.speakerNames,
    meetingContext: state.meetingContext,
    currentTitle: state.replay?.name ?? "",
    sessionId: state.replay?.id ?? null,
  });
}

/**
 * Whether the on-screen runner must stand down because a background pass holds
 * this recording. Unforced: it does, and the stage reads "running" until that
 * pass lands into the store. Forced (a manual regenerate): the background pass
 * is cancelled and the on-screen one takes over.
 */
function backgroundYields(entryId: string | null, force: boolean | undefined): boolean {
  if (!entryId || !background.has(entryId)) return false;
  if (force) {
    cancelBackgroundFiling(entryId);
    return false;
  }
  useStore.getState().setFilingStatus("running");
  return true;
}

// ── Background (headless) pass ───────────────────────────────────────────────
//
// The same pass for a SAVED entry nobody has opened: a meeting saved while the
// user was busy elsewhere, a recent recording that never got named. iOS
// (MeetingRecorder, after upload) and Android (FilingPass.generateInBackground)
// do the same from the stored recording. Queued by filingQueue.ts.

/** Background passes in flight, by entry id. */
const background = new Map<string, { controller: AbortController; cancelled: boolean }>();
// Registry tokens of their own (negative), so a background flight can never be
// mistaken for an on-screen run's token under the same id.
let backgroundSeq = 0;

/** Is a background pass naming this entry right now? */
export function backgroundFilingInFlight(entryId: string): boolean {
  return background.has(entryId);
}

/** Cancel the background pass for one entry: its model call is aborted and
 *  whatever it still produces is dropped. Returns whether one was running. */
export function cancelBackgroundFiling(entryId: string): boolean {
  const flight = background.get(entryId);
  if (!flight) return false;
  flight.cancelled = true;
  flight.controller.abort(new DOMException("The background filing pass was cancelled", "AbortError"));
  background.delete(entryId);
  return true;
}

/**
 * A RunHandle for a background pass, so landStage lands it exactly like an
 * on-screen run: into the store while the entry is the one on screen, onto the
 * entry otherwise — and registered in the in-flight registry, so opening the
 * entry mid-pass restores filing as "running" instead of starting a second one.
 */
function backgroundHandle(entryId: string): RunHandle {
  const controller = new AbortController();
  const flight = { controller, cancelled: false };
  background.set(entryId, flight);
  const token = --backgroundSeq;
  runRegistry.add(entryId, "filing", token);
  let ended = false;
  return {
    superseded: () => flight.cancelled,
    alive: () => {
      const s = useStore.getState();
      return !flight.cancelled && s.loadedHistoryId === entryId && !s.replayReadOnly;
    },
    target: () => ({ entryId, readOnlyId: null }),
    end: () => {
      if (ended) return;
      ended = true;
      runRegistry.remove(entryId, "filing", token);
      if (background.get(entryId) === flight) background.delete(entryId);
    },
    signal: controller.signal,
  };
}

/** Why a background pass would not start for an entry already read. Null: go. */
function backgroundSkipReason(entry: HistoryEntry): string | null {
  if (entry.filingSuggested || entry.filingSuggestion != null) return "answered";
  if (!hasSpokenSegment(entry.segments)) return "no speech";
  return null;
}

/** Why a background pass would not start for this entry id, before reading it.
 *  Null: go. The same gates the on-screen pipeline applies (studyPipeline
 *  evaluateStages + runFilingSuggestion). */
function backgroundGate(entryId: string): string | null {
  const s = useStore.getState();
  if (!hasProviderKey(s.settings, "realtime")) return "no realtime key";
  // Auto-analysis off leaves recordings for an external AI over MCP; the
  // bundled sample ships its outputs prewritten.
  if (!s.settings.autoStudyAnalysis || isSampleEntry({ id: entryId })) return "auto-analysis off";
  if (emptyThisSession.has(entryId)) return "empty this session";
  if (background.has(entryId)) return "in flight";
  // On screen, the study pipeline owns it (and a read-only recording is never
  // named at all).
  if (s.loadedHistoryId === entryId || (s.replayReadOnly && s.replay?.id === entryId)) return "on screen";
  if (runRegistry.stagesFor(entryId).has("filing")) return "on-screen pass in flight";
  return null;
}

/**
 * Run the filing pass for a saved entry without loading it: read it from disk,
 * ask with the same inputs the on-screen pass sends, persist the suggestion
 * onto the entry and name it (applySuggestedTitle's off-screen branch: only
 * while the saved title is still the one the pass started with). Never throws.
 * Resolves to whether a pass ran.
 */
export async function runFilingForEntry(entryId: string): Promise<boolean> {
  const before = backgroundGate(entryId);
  if (before) {
    log.debug("filing: background pass skipped", { entryId, reason: before });
    return false;
  }
  let entry: HistoryEntry;
  try {
    const { entryWritesSettled, readEntry } = await import("../history/entryStore");
    await entryWritesSettled(entryId);
    entry = (await readEntry(entryId)).meta;
  } catch (e) {
    log.warn("filing: background pass could not read the entry", { entryId, error: String(e) });
    return false;
  }
  // Re-checked after the read: the user may have opened it meanwhile.
  const reason = backgroundGate(entryId) ?? backgroundSkipReason(entry);
  if (reason) {
    log.debug("filing: background pass skipped", { entryId, reason });
    return false;
  }
  log.info("filing: background pass", { entryId });
  await filingPass(backgroundHandle(entryId), {
    settings: useStore.getState().settings,
    // A saved entry keeps no trim window (it is screen state), so this is the
    // transcript the on-screen pass would read on first open.
    segments: entry.segments,
    names: entry.speakerNames ?? {},
    meetingContext: entry.meetingContext ?? "",
    currentTitle: entry.title ?? "",
    sessionId: null,
  });
  return true;
}
