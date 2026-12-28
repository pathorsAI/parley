import { isTauri } from "../platform";
import { log } from "../log";
import { isMeetingActive, useLiveStore, useStore } from "../store";
import type { ParleyState } from "../store/types";
import { emitEvent, listenEvent, type UnlistenFn } from "../ipc/events";
import { floatingFrame, FLOATING_SIZE } from "./floatingWindow";
import { cancelActiveMeeting, endMeeting, toggleMeetingMicMute, toggleMeetingPause } from "./controls";
import { endSilentMeeting, keepRecording } from "./silenceGuard";
import {
  applySegmentSync,
  encodeSegments,
  headOf,
  initialReceiver,
  initialSender,
  isBehind,
  type SegmentHead,
  type SegmentSync,
} from "./segmentSync";

// The meeting window: a separate OS window that floats over the call while
// the main window stays the whole app. The MAIN window still records — it owns
// the capture, the transcript and the save — and is the source of truth: its
// LIVE store (useLiveStore), never the useStore its own screens show. The
// meeting window mirrors that live state into its own useStore over these
// events (same field names) and sends edits and commands back, which land in
// the live store. Same shape as the finding-solution window (findingSolutionSync).
export const MEETING_WINDOW_LABEL = "meeting";
const STATE = "meeting-window://state"; // main → window: the mirrored keys
const HELLO = "meeting-window://hello"; // window → main: "I'm up, push me state"
const RESYNC = "meeting-window://resync"; // window → main: "I missed a transcript delta, send it all"
const PATCH = "meeting-window://patch"; // window → main: fields edited there
const COMMAND = "meeting-window://command"; // window → main: run a meeting action
const TOGGLE_TODO = "meeting-window://toggle-todo"; // window → main: an agenda item clicked

/** Store keys the meeting window mirrors from the main window's live store. */
const MIRRORED = [
  "meetingStatus",
  "meetingStartedAt",
  "meetingPausedAt",
  "meetingPausedTotalMs",
  // The mic mute: switched in the main window (toggleMicMute), shown here.
  "meetingMicMuted",
  "isFinalizingMeeting",
  "liveMeetingId",
  // The transcript travels incrementally (segmentSync.ts), not as a field.
  "segments",
  "speakerNames",
  "speakerAliases",
  "findings",
  "analysisStatus",
  "systemAudioWarning",
  "systemAudioCallDeviceWarning",
  "microphoneWarning",
  "transcriptionLink",
  "transcriptionNoAudioSources",
  "silencePromptAt",
  "meetingTitle",
  "meetingNotes",
  "meetingContext",
  "meetingBatna",
  "meetingTarget",
  "meetingFloor",
  "meetingFolderId",
  "meetingOrgShare",
  // The agenda and the drafted end time: the agenda bar and its end-of-meeting
  // reminder (meeting/agenda.ts). The agenda is not EDITABLE — the AI ticks it
  // in the main window while the user clicks it here, and a whole-list patch
  // would undo one or the other — so a click travels as toggleMeetingTodo.
  "todos",
  "meetingEndAt",
  // The playbook, shown read-only in the window's meeting draft panel. Not
  // EDITABLE: the meeting's copy is set up in the draft before it starts.
  "meetingPlaybook",
  "autoAnalyze",
  "autoAnalyzeSec",
  // The live suggestion on screen (meeting/liveSuggestRun.ts): made in the
  // main window, shown here, with this meeting's switch and the draft it
  // came from — no draft, no 建議 tab and no switch.
  "liveSuggestion",
  "meetingLiveSuggest",
  "meetingDraftId",
  // Every suggestion shown this meeting: the 教練 tab's running list.
  "liveSuggestLog",
] as const satisfies readonly (keyof ParleyState)[];

/** Of those, the ones the meeting window edits; they travel back as patches. */
const EDITABLE = [
  "meetingTitle",
  "meetingNotes",
  "meetingContext",
  "meetingBatna",
  "meetingTarget",
  "meetingFloor",
  "meetingFolderId",
  "meetingOrgShare",
  "autoAnalyze",
  "autoAnalyzeSec",
  "systemAudioWarning",
  "systemAudioCallDeviceWarning",
  // A speaker renamed in the meeting window must not be undone by the next
  // mirror of the main window's names.
  "speakerNames",
  "speakerAliases",
] as const satisfies readonly (typeof MIRRORED)[number][];

type Mirrored = Pick<ParleyState, (typeof MIRRORED)[number]>;
/** Every mirrored key but the transcript, which is sent as deltas. */
const FIELDS = MIRRORED.filter((k): k is Exclude<(typeof MIRRORED)[number], "segments"> => k !== "segments");
type MirroredFields = Pick<ParleyState, (typeof FIELDS)[number]>;

/** One mirror push: the plain fields, and what changed in the transcript (if anything). */
interface StatePayload {
  fields: MirroredFields;
  segments?: SegmentSync;
  /** The sender's transcript sequence after this push. */
  segmentsHead: SegmentHead | null;
}

export type MeetingCommand =
  | "togglePause"
  | "toggleMicMute"
  | "end"
  | "cancel"
  | "analyze"
  | "keepRecording"
  | "endSilent"
  | "toggleLiveSuggest";

function pick<K extends keyof ParleyState>(s: ParleyState, keys: readonly K[]): Pick<ParleyState, K> {
  const out = {} as Pick<ParleyState, K>;
  for (const k of keys) out[k] = s[k];
  return out;
}

/** True in the meeting window itself. */
export function isMeetingWindow(): boolean {
  return document.documentElement.dataset.appWindow === MEETING_WINDOW_LABEL;
}

/**
 * Run a meeting action from wherever the user pressed it: directly in the main
 * window (it records), as a command from the meeting window.
 */
export function meetingCommand(cmd: MeetingCommand): void {
  if (isMeetingWindow()) {
    void emitEvent(COMMAND, { cmd }).catch((error) =>
      log.warn("meeting-window: command failed to send", { cmd, error: String(error) }),
    );
    return;
  }
  runCommand(cmd);
}

/**
 * The user ticked or unticked an agenda item in a view of the running meeting.
 * In the meeting window it is shown at once and sent to the main window, whose
 * live store owns the agenda (its echo then confirms it); in the main window it
 * lands there directly.
 */
export function toggleMeetingTodo(id: string): void {
  if (isMeetingWindow()) {
    useStore.getState().toggleTodo(id);
    emitEvent(TOGGLE_TODO, { id }).catch((error) =>
      log.warn("meeting-window: agenda toggle failed to send", { error: String(error) }),
    );
    return;
  }
  useLiveStore.getState().toggleTodo(id);
}

function runCommand(cmd: MeetingCommand): void {
  const fail = (error: unknown) => log.error("meeting-window: command failed", { cmd, error: String(error) });
  switch (cmd) {
    case "togglePause":
      toggleMeetingPause();
      break;
    case "toggleMicMute":
      toggleMeetingMicMute();
      break;
    case "end":
      endMeeting().catch(fail);
      break;
    case "cancel":
      cancelActiveMeeting().catch(fail);
      break;
    case "analyze":
      void import("../analysis/engine").then((m) => m.runAnalysis({ mode: "live" })).catch(fail);
      break;
    case "keepRecording":
      keepRecording();
      break;
    case "endSilent":
      endSilentMeeting("confirmed").catch(fail);
      break;
    case "toggleLiveSuggest": {
      // This meeting's switch, in the live store the meeting window mirrors.
      // Only a meeting from a draft has one.
      const s = useLiveStore.getState();
      if (s.meetingDraftId) useLiveStore.setState({ meetingLiveSuggest: !s.meetingLiveSuggest });
      break;
    }
  }
}

// ── Main window (host) ──────────────────────────────────────────────────────

async function openMeetingWindow(): Promise<void> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel(MEETING_WINDOW_LABEL);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const { currentMonitor } = await import("@tauri-apps/api/window");
  const monitor = await currentMonitor();
  const area = monitor?.workArea;
  const frame =
    monitor && area
      ? floatingFrame(
          { width: area.size.width / monitor.scaleFactor, height: area.size.height / monitor.scaleFactor },
          { x: area.position.x / monitor.scaleFactor, y: area.position.y / monitor.scaleFactor },
        )
      : { ...FLOATING_SIZE, x: 40, y: 40 };
  log.info("meeting-window: open", frame);
  const win = new WebviewWindow(MEETING_WINDOW_LABEL, {
    url: "index.html#meeting",
    title: "Parley",
    ...frame,
    minWidth: 300,
    minHeight: 48,
    decorations: false,
    transparent: true,
    shadow: true,
    alwaysOnTop: true,
    resizable: true,
    focus: true,
  });
  win.once("tauri://error", (e) => log.error("meeting-window: window error", { error: String(e) }));
}

async function closeMeetingWindow(): Promise<void> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const win = await WebviewWindow.getByLabel(MEETING_WINDOW_LABEL);
  if (!win) return;
  log.info("meeting-window: close");
  await win.destroy();
}

/** Bring the meeting window to the front (the main title bar's recording pill). */
export async function focusMeetingWindow(): Promise<void> {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const win = await WebviewWindow.getByLabel(MEETING_WINDOW_LABEL);
  if (win) {
    await win.show();
    await win.setFocus();
  } else {
    await openMeetingWindow();
  }
}

/**
 * Main window only: open the meeting window while a meeting records (and
 * until its save hands over to the report), keep it mirrored, and act on what
 * it sends back. Returns its teardown.
 */
export function initMeetingWindowHost(): () => void {
  if (!isTauri()) return () => {};
  const live = (s: ParleyState) => isMeetingActive(s.meetingStatus) || s.isFinalizingMeeting;

  // Each host run is its own sequence: a reloaded main window starts again
  // from 0, and the epoch tells the meeting window not to hold that against it.
  const instance = crypto.randomUUID();
  let sender = initialSender();
  let forceFull = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const broadcast = () => {
    clearTimeout(timer);
    timer = undefined;
    const s = useLiveStore.getState();
    // A new meeting is a new epoch: its ids restart ("mix-0", …) and the
    // window gets the whole (empty) list rather than a delta.
    const encoded = encodeSegments(sender, `${instance}/${s.liveMeetingId ?? ""}`, s.segments, forceFull);
    sender = encoded.state;
    forceFull = false;
    const payload: StatePayload = { fields: pick(s, FIELDS), segmentsHead: headOf(sender) };
    if (encoded.message) payload.segments = encoded.message;
    // A push that fails to arrive leaves a gap the window reports (RESYNC).
    emitEvent(STATE, payload).catch((error) =>
      log.warn("meeting-window: state broadcast failed", { error: String(error) }),
    );
  };
  const sendEverything = () => {
    forceFull = true;
    broadcast();
  };
  // Transcript updates arrive many times a second; one push per 120 ms is
  // live enough for a caption and keeps the bridge from flooding.
  const scheduleBroadcast = () => {
    timer ??= setTimeout(broadcast, 120);
  };

  const unsubscribe = useLiveStore.subscribe((next, prev) => {
    if (live(next) !== live(prev)) {
      void (live(next) ? openMeetingWindow() : closeMeetingWindow()).catch((error) =>
        log.warn("meeting-window: open/close failed", { error: String(error) }),
      );
    }
    if (MIRRORED.some((k) => next[k] !== prev[k])) scheduleBroadcast();
  });
  // A reload mid-meeting: the window may need opening (or closing) now.
  void (live(useLiveStore.getState()) ? openMeetingWindow() : closeMeetingWindow()).catch(() => {});

  const unlisteners: Promise<UnlistenFn>[] = [
    listenEvent(HELLO, sendEverything),
    listenEvent(RESYNC, () => {
      log.info("meeting-window: transcript resync requested");
      sendEverything();
    }),
    listenEvent<Partial<Mirrored>>(PATCH, (e) => {
      const patch: Partial<Mirrored> = {};
      for (const k of EDITABLE) if (k in e.payload) (patch as Record<string, unknown>)[k] = e.payload[k];
      useLiveStore.setState(patch);
    }),
    listenEvent<{ cmd: MeetingCommand }>(COMMAND, (e) => runCommand(e.payload.cmd)),
    listenEvent<{ id: string }>(TOGGLE_TODO, (e) => useLiveStore.getState().toggleTodo(e.payload.id)),
  ];
  return () => {
    clearTimeout(timer);
    unsubscribe();
    for (const u of unlisteners) void u.then((fn) => fn()).catch(() => {});
  };
}

// ── Meeting window (client) ────────────────────────────────────────────────

/** A field typed here wins over the main window's echo for this long, so a
 *  late echo of the previous keystroke can't eat the next one. */
const LOCAL_EDIT_HOLD_MS = 1500;
/** While waiting for the full transcript after a gap, ask again at most this often. */
const RESYNC_RETRY_MS = 1000;

/**
 * Meeting window only: mirror the main window's live state into this window's
 * store, and send this window's edits back. Returns its teardown.
 */
export function initMeetingWindowClient(): () => void {
  if (!isTauri()) return () => {};
  let applying = false;
  const editedAt: Partial<Record<(typeof EDITABLE)[number], number>> = {};

  let transcript = initialReceiver();
  let resyncAskedAt = 0;

  const unState = listenEvent<StatePayload>(STATE, (e) => {
    const now = Date.now();
    const next = { ...e.payload.fields } as Partial<Mirrored>;
    for (const k of EDITABLE) {
      if (now - (editedAt[k] ?? 0) < LOCAL_EDIT_HOLD_MS) delete next[k];
    }
    const { segments, segmentsHead } = e.payload;
    let gap = false;
    if (segments) {
      const result = applySegmentSync(transcript, segments);
      if (result.ok) {
        transcript = result.state;
        if (result.changed) next.segments = transcript.segments;
      } else gap = true;
    }
    // Also a push without transcript news: was the last delta lost?
    if (!gap && segmentsHead) gap = isBehind(transcript, segmentsHead);
    if (!gap) resyncAskedAt = 0;
    else if (now - resyncAskedAt >= RESYNC_RETRY_MS) {
      // Out of sequence: keep what is shown and ask for the whole list.
      resyncAskedAt = now;
      log.info("meeting-window: transcript gap, asking for a resync", {
        have: transcript.seq,
        head: segmentsHead?.seq,
      });
      emitEvent(RESYNC, {}).catch(() => {});
    }
    applying = true;
    useStore.setState(next);
    applying = false;
  });

  const unsubscribe = useStore.subscribe((next, prev) => {
    if (applying) return;
    const patch: Partial<Mirrored> = {};
    let any = false;
    for (const k of EDITABLE) {
      if (next[k] !== prev[k]) {
        (patch as Record<string, unknown>)[k] = next[k];
        editedAt[k] = Date.now();
        any = true;
      }
    }
    if (any) {
      void emitEvent(PATCH, patch).catch((error) =>
        log.warn("meeting-window: patch failed to send", { error: String(error) }),
      );
    }
  });

  void unState.then(() => emitEvent(HELLO, {})).catch(() => {});
  return () => {
    unsubscribe();
    void unState.then((fn) => fn()).catch(() => {});
  };
}
