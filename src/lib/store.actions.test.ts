import { describe, it, expect, beforeEach, vi } from "vitest";

// The store calls `log.*`, whose Tauri-less path touches `window`. We don't test
// logging — it's a side-channel boundary — so stub the module to a no-op.
vi.mock("./log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));

import { useLiveStore, useStore, meetingElapsedMs, restoredStudyStatuses } from "./store";
import { beginLiveSession, cancelLiveSession } from "./meeting/liveSession";
import { runRegistry } from "./analysis/runRegistry";
import { seg, replaySession } from "./test/fixtures";
import type { TimelineEvent } from "./types";
import type { HistoryEntry } from "./history/types";

// Snapshot the pristine initial state once, then restore before every test so
// each case drives the store from a known baseline (the store is a singleton).
const INITIAL = useStore.getState();
const INITIAL_LIVE = useLiveStore.getState();
function resetStore() {
  useStore.setState(INITIAL, true);
  useLiveStore.setState(INITIAL_LIVE, true);
}

function makeFinding(id: string): TimelineEvent {
  return {
    id,
    atMs: 1000,
    side: "them",
    severity: "warn",
    source: "extra",
    title: "moment",
    detail: "something happened",
  };
}

beforeEach(() => {
  resetStore();
});

describe("enterReplay / exitReplay", () => {
  it("enterReplay loads the session and resets analysis slices", () => {
    // Seed some live-mode cruft that entering replay must clear.
    useStore.setState({
      findings: [makeFinding("old")],
      selectedFindingId: "old",
      analysisStatus: "done",
      actionItems: [
        { id: "ai", text: "x", done: false, linkedEventId: null, atMs: null },
      ],
    });

    const session = replaySession(
      [seg({ id: "s1", text: "hi", startMs: 0, endMs: 1000 })],
      { speakerNames: { "them-1": "Alice" } }
    );
    useStore.getState().enterReplay(session);

    const s = useStore.getState();
    expect(s.appMode).toBe("study");
    expect(s.replay).toBe(session);
    expect(s.segments).toEqual(session.segments);
    expect(s.speakerNames).toEqual({ "them-1": "Alice" });
    // A recording is not a meeting: the meeting status (the live store's
    // business) is left alone.
    expect(s.meetingStatus).toBe("idle");
    expect(s.replayPlayheadMs).toBe(0);
    expect(s.replayTrim).toBeNull();
    // analysis slices fully reset
    expect(s.findings).toEqual([]);
    expect(s.selectedFindingId).toBeNull();
    expect(s.analysisStatus).toBe("idle");
    expect(s.actionItems).toEqual([]);
  });

  it("exitReplay returns to a clean live/idle state", () => {
    const session = replaySession([seg({ id: "s1" })]);
    useStore.getState().enterReplay(session);
    // Simulate having run analysis + a post-call delivery pass.
    useStore.setState({
      findings: [makeFinding("f1")],
      deliveryAssessment: {
        tone: "firm",
        toneEvidence: "we need this by Friday",
        fillers: { level: "ok", examples: [], note: "" },
        pace: "comfortable",
        summary: "Clear and direct.",
      },
      deliveryStatus: "done",
    });

    useStore.getState().exitReplay();

    const s = useStore.getState();
    expect(s.appMode).toBe("home");
    expect(s.replay).toBeNull();
    expect(s.segments).toEqual([]);
    expect(s.speakerNames).toEqual({});
    expect(s.meetingStatus).toBe("idle");
    expect(s.findings).toEqual([]);
    expect(s.replayTrim).toBeNull();
    // Delivery slice must not leak into the next LIVE session.
    expect(s.deliveryAssessment).toBeNull();
    expect(s.deliveryStatus).toBe("idle");
  });

  it("exitReplay drops the recording's context so the next meeting does not inherit it", () => {
    useStore.getState().enterReplay(replaySession([seg({ id: "s1" })]));
    // What loadHistory writes from the opened recording.
    useStore.setState({
      meetingContext: "Avis playbook",
      meetingFolderId: "folder-a",
      meetingBatna: "b",
      meetingTarget: "t",
      meetingFloor: "f",
    });

    useStore.getState().exitReplay();

    const s = useStore.getState();
    expect(s.meetingContext).toBe("");
    expect(s.meetingFolderId).toBeNull();
    expect([s.meetingBatna, s.meetingTarget, s.meetingFloor]).toEqual(["", "", ""]);
  });

  it("exitReplay leaves the prep alone while a draft is open", () => {
    useStore.getState().enterReplay(replaySession([seg({ id: "s1" })]));
    useStore.setState({ draftOpen: true, meetingContext: "typed into the draft" });

    useStore.getState().exitReplay();

    expect(useStore.getState().meetingContext).toBe("typed into the draft");
  });
});

describe("loadHistory", () => {
  it("loads a saved entry into replay and RESTORES its analysis (no re-run)", () => {
    const session = replaySession([seg({ id: "s1", text: "saved line" })], {
      id: "hist-1",
      name: "即時會議 · 2026",
      speakerNames: { "them-1": "Bob" },
    });
    const entry = {
      id: "hist-1",
      title: "即時會議 · 2026",
      source: "live" as const,
      createdAt: 123,
      durationMs: 60_000,
      segments: session.segments,
      speakerNames: { "them-1": "Bob" },
      findings: [makeFinding("f1"), makeFinding("f2")],
      actionItems: [
        { id: "ai", text: "follow up", done: false, linkedEventId: null, atMs: null },
      ],
      meetingContext: "context here",
      meetingBatna: "batna",
      meetingTarget: "target",
      meetingFloor: "floor",
      audio: "audio.ogg",
    };

    useStore.getState().loadHistory(entry, session);

    const s = useStore.getState();
    expect(s.appMode).toBe("study");
    expect(s.replay).toBe(session);
    expect(s.segments).toEqual(session.segments);
    expect(s.speakerNames).toEqual({ "them-1": "Bob" });
    expect(s.meetingStatus).toBe("idle");
    // Analysis restored verbatim and marked done so the study pipeline won't re-run.
    expect(s.findings).toHaveLength(2);
    expect(s.analysisStatus).toBe("done");
    expect(s.actionItems).toHaveLength(1);
    expect(s.actionItemsStatus).toBe("done");
    // Per-meeting context + negotiation setup restored.
    expect(s.meetingContext).toBe("context here");
    expect(s.meetingBatna).toBe("batna");
    expect(s.meetingTarget).toBe("target");
    expect(s.meetingFloor).toBe("floor");
    // A non-stale eval signature so findings aren't flagged stale.
    expect(s.analyzedEvalSig).not.toBe("");
  });

  // Minimal saved entry for the status-restore cases; override per test.
  function histEntry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
    return {
      id: "hist-1",
      title: "entry",
      source: "live",
      createdAt: 123,
      durationMs: 60_000,
      segments: [seg({ id: "s1", text: "saved line" })],
      speakerNames: {},
      findings: [],
      actionItems: [],
      meetingContext: "",
      meetingBatna: "",
      meetingTarget: "",
      meetingFloor: "",
      audio: "audio.ogg",
      ...overrides,
    };
  }

  it("restores an analyzed-but-EMPTY entry as done — a clean meeting must not re-run on reopen", () => {
    const session = replaySession([seg({ id: "s1", text: "short clean meeting" })], {
      id: "hist-2",
    });
    useStore.getState().loadHistory(histEntry({ id: "hist-2", analyzed: true }), session);

    const s = useStore.getState();
    expect(s.findings).toEqual([]);
    expect(s.actionItems).toEqual([]);
    // Both "done": the study pipeline dispatches nothing, so no model re-spend.
    expect(s.analysisStatus).toBe("done");
    expect(s.actionItemsStatus).toBe("done");
  });

  it("restores a too-long transcription refusal, and exitReplay clears it", () => {
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-4" });
    useStore.getState().loadHistory(histEntry({ id: "hist-4", transcriptionRefused: "too-long" }), session);
    expect(useStore.getState().replayTranscriptionRefused).toBe("too-long");

    useStore.getState().exitReplay();
    expect(useStore.getState().replayTranscriptionRefused).toBeNull();

    useStore.getState().loadHistory(histEntry({ id: "hist-5" }), replaySession([seg({ id: "s1" })], { id: "hist-5" }));
    expect(useStore.getState().replayTranscriptionRefused).toBeNull();
  });

  it("falls back to content inference for entries predating `analyzed`", () => {
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-3" });

    // Legacy empty entry: can't tell "clean" from "never ran" → idle, so the
    // pipeline generates once on open (and the persist writes the flag).
    useStore.getState().loadHistory(histEntry({ id: "hist-3" }), session);
    expect(useStore.getState().analysisStatus).toBe("idle");
    expect(useStore.getState().actionItemsStatus).toBe("idle");

    // Legacy entry with BOTH outputs restores done, exactly as before the flag.
    useStore.getState().loadHistory(
      histEntry({
        id: "hist-3",
        findings: [makeFinding("f1")],
        actionItems: [{ id: "a1", text: "x", done: false, linkedEventId: null, atMs: null }],
      }),
      session,
    );
    expect(useStore.getState().analysisStatus).toBe("done");
    expect(useStore.getState().actionItemsStatus).toBe("done");
  });

  it("decides findings and action items SEPARATELY — saved findings alone still get their action items", () => {
    // The shape a findings pass that landed before the user left writes (or an
    // upload whose action items errored): findings saved, no action items, not
    // `analyzed`. Coupling the two used to mark it complete forever.
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-4" });
    useStore
      .getState()
      .loadHistory(
        histEntry({ id: "hist-4", analyzed: false, findings: [makeFinding("f1")] }),
        session,
      );
    expect(useStore.getState().analysisStatus).toBe("done");
    expect(useStore.getState().actionItemsStatus).toBe("idle");
    // The findings themselves are restored, not regenerated.
    expect(useStore.getState().findings).toHaveLength(1);
  });

  it("a brief that failed last time restores as error (no silent re-run); a saved brief wins", () => {
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-5" });
    useStore.getState().loadHistory(histEntry({ id: "hist-5", analyzed: true, briefFailed: true }), session);
    expect(useStore.getState().briefStatus).toBe("error");

    useStore
      .getState()
      .loadHistory(histEntry({ id: "hist-5", analyzed: true, brief: "# Brief", briefFailed: true }), session);
    expect(useStore.getState().briefStatus).toBe("done");
    expect(useStore.getState().brief).toBe("# Brief");

    // An empty saved brief is no brief: it generates (idle), never renders "done".
    useStore.getState().loadHistory(histEntry({ id: "hist-5", analyzed: true, brief: "" }), session);
    expect(useStore.getState().briefStatus).toBe("idle");
    expect(useStore.getState().brief).toBeNull();
  });

  it("a stage still in flight for the entry restores as running, so it is not dispatched twice", () => {
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-6" });
    runRegistry.add("hist-6", "actions", 1);
    try {
      useStore
        .getState()
        .loadHistory(histEntry({ id: "hist-6", findings: [makeFinding("f1")] }), session);
      expect(useStore.getState().analysisStatus).toBe("done");
      expect(useStore.getState().actionItemsStatus).toBe("running");
      expect(useStore.getState().briefStatus).toBe("idle");
    } finally {
      runRegistry.remove("hist-6", "actions", 1);
    }
    // Once it has landed, a reopen restores from the entry as usual.
    useStore
      .getState()
      .loadHistory(histEntry({ id: "hist-6", findings: [makeFinding("f1")] }), session);
    expect(useStore.getState().actionItemsStatus).toBe("idle");
  });

  it("the post-save speaker-correction gate survives leaving and reopening the recording", () => {
    // saveLiveToHistory raises it before the report opens; the background pass
    // drops it. Nothing in between — exit, reopen, another recording — may.
    useStore.setState({ postSaveDiarizingId: "hist-9" });
    const session = replaySession([seg({ id: "s1", text: "hi" })], { id: "hist-9" });
    useStore.getState().loadHistory(histEntry({ id: "hist-9" }), session);
    expect(useStore.getState().postSaveDiarizingId).toBe("hist-9");
    useStore.getState().exitReplay();
    expect(useStore.getState().postSaveDiarizingId).toBe("hist-9");
    useStore
      .getState()
      .loadHistory(histEntry({ id: "other" }), replaySession([seg()], { id: "other" }));
    expect(useStore.getState().postSaveDiarizingId).toBe("hist-9");
  });
});

describe("restoredStudyStatuses", () => {
  const base = {
    findings: [] as TimelineEvent[],
    actionItems: [] as HistoryEntry["actionItems"],
  };

  it("`analyzed` marks an empty result done for both stages", () => {
    const r = restoredStudyStatuses({ ...base, analyzed: true });
    expect(r.analysisStatus).toBe("done");
    expect(r.actionItemsStatus).toBe("done");
  });

  it("action items alone mark only the action-items stage", () => {
    const r = restoredStudyStatuses({
      ...base,
      actionItems: [{ id: "a1", text: "x", done: false, linkedEventId: null, atMs: null }],
    });
    expect(r.analysisStatus).toBe("idle");
    expect(r.actionItemsStatus).toBe("done");
  });

  it("filing runs once per recording: a saved flag or a pending suggestion means done", () => {
    // `filingSuggested` is the same key the phones write into meta.json, so a
    // recording a phone already filed comes down from the cloud as done too.
    expect(restoredStudyStatuses({ ...base, filingSuggested: true }).filingStatus).toBe("done");
    expect(
      restoredStudyStatuses({ ...base, filingSuggestion: { title: "", folders: [] } }).filingStatus
    ).toBe("done");
    expect(restoredStudyStatuses({ ...base }).filingStatus).toBe("idle");
  });

  it("in flight beats every saved state", () => {
    const r = restoredStudyStatuses(
      { ...base, analyzed: true, brief: "b", briefFailed: true, filingSuggested: true },
      new Set(["findings", "brief", "filing"] as const),
    );
    expect(r.analysisStatus).toBe("running");
    expect(r.actionItemsStatus).toBe("done");
    expect(r.briefStatus).toBe("running");
    expect(r.filingStatus).toBe("running");
  });
});

describe("ingest wizard", () => {
  it("openIngestWizard sets step/path (the OPEN dialog itself defers auto-analysis)", () => {
    useStore.getState().openIngestWizard("/tmp/rec.wav");

    const s = useStore.getState();
    expect(s.ingestWizardOpen).toBe(true);
    expect(s.ingestWizardStep).toBe("count");
    expect(s.ingestWizardError).toBeNull();
    expect(s.ingestAudioPath).toBe("/tmp/rec.wav");
  });

  it("setIngestWizardStep records the step and optional error", () => {
    useStore.getState().setIngestWizardStep("error", "boom");
    let s = useStore.getState();
    expect(s.ingestWizardStep).toBe("error");
    expect(s.ingestWizardError).toBe("boom");

    // step change without an error clears the prior error
    useStore.getState().setIngestWizardStep("transcribing");
    s = useStore.getState();
    expect(s.ingestWizardStep).toBe("transcribing");
    expect(s.ingestWizardError).toBeNull();
  });

  it("closeIngestWizard closes the dialog and clears the picked path", () => {
    useStore.getState().openIngestWizard("/tmp/rec.wav");
    useStore.getState().closeIngestWizard();
    const s = useStore.getState();
    expect(s.ingestWizardOpen).toBe(false);
    expect(s.ingestAudioPath).toBeNull();
  });
});

describe("replay playhead + trim", () => {
  it("setReplayPlayhead clamps negatives to 0", () => {
    useStore.getState().setReplayPlayhead(2500);
    expect(useStore.getState().replayPlayheadMs).toBe(2500);
    useStore.getState().setReplayPlayhead(-100);
    expect(useStore.getState().replayPlayheadMs).toBe(0);
  });

  it("setReplayTrim sets and clears the keep-window", () => {
    useStore.getState().setReplayTrim({ startMs: 1000, endMs: 5000 });
    expect(useStore.getState().replayTrim).toEqual({ startMs: 1000, endMs: 5000 });
    useStore.getState().setReplayTrim(null);
    expect(useStore.getState().replayTrim).toBeNull();
  });
});

describe("findings selection invalidation", () => {
  it("setFindings replaces the list and clears selection + cached solutions", () => {
    useStore.setState({
      findings: [makeFinding("old")],
      selectedFindingId: "old",
      findingSolutions: { old: { status: "done", solution: null, error: null } },
    });

    const next = [makeFinding("new1"), makeFinding("new2")];
    useStore.getState().setFindings(next);

    const s = useStore.getState();
    expect(s.findings).toEqual(next);
    // model mints fresh ids each pass → old selection + solutions are stale
    expect(s.selectedFindingId).toBeNull();
    expect(s.findingSolutions).toEqual({});
  });

  it("keeps the selection + its solution when the finding survives (streaming partials)", () => {
    const entry = { status: "done", solution: null, error: null } as const;
    useStore.setState({
      findings: [makeFinding("a")],
      selectedFindingId: "a",
      findingSolutions: { a: { ...entry }, gone: { ...entry } },
    });

    // A later streamed partial commits a growing list with STABLE ids: "a" is
    // still present (plus a newly-completed "b"); the no-longer-present "gone" drops.
    const next = [makeFinding("a"), makeFinding("b")];
    useStore.getState().setFindings(next);

    const s = useStore.getState();
    expect(s.findings).toEqual(next);
    expect(s.selectedFindingId).toBe("a"); // survived the partial → still open
    expect(s.findingSolutions).toEqual({ a: { ...entry } }); // its solution preserved; "gone" cleared
  });

  it("addFinding inserts one finding in atMs order without replacing the list", () => {
    useStore.setState({
      findings: [
        { ...makeFinding("a"), atMs: 1000 },
        { ...makeFinding("c"), atMs: 3000 },
      ],
      selectedFindingId: "a",
      findingSolutions: { a: { status: "done", solution: null, error: null } },
    });

    useStore.getState().addFinding({ ...makeFinding("b"), atMs: 2000 });

    const s = useStore.getState();
    expect(s.findings.map((f) => f.id)).toEqual(["a", "b", "c"]); // chronological
    expect(s.selectedFindingId).toBe("a"); // existing selection untouched
    expect(s.findingSolutions.a).toBeDefined(); // existing solution untouched
  });

  it("addFinding reassigns a colliding id so the existing finding is never clobbered", () => {
    useStore.setState({ findings: [{ ...makeFinding("dup"), title: "original", atMs: 0 }] });

    useStore.getState().addFinding({ ...makeFinding("dup"), title: "incoming", atMs: 5000 });

    const s = useStore.getState();
    expect(s.findings).toHaveLength(2);
    const original = s.findings.find((f) => f.title === "original");
    const incoming = s.findings.find((f) => f.title === "incoming");
    expect(original?.id).toBe("dup"); // kept its id
    expect(incoming?.id).not.toBe("dup"); // got a fresh one
  });

  it("updateFinding patches one finding in place and never rewrites its id", () => {
    useStore.setState({ findings: [makeFinding("a"), makeFinding("b")] });

    // Patch includes an id field, which must be ignored — the keyed id stays "a".
    useStore.getState().updateFinding("a", {
      title: "edited",
      severity: "critical",
      id: "hijack",
    } as Partial<TimelineEvent>);

    const s = useStore.getState();
    const a = s.findings.find((f) => f.title === "edited");
    expect(a?.id).toBe("a");
    expect(a?.severity).toBe("critical");
    expect(a?.detail).toBe("something happened"); // untouched field preserved
    expect(s.findings.find((f) => f.id === "b")?.title).toBe("moment"); // sibling untouched
    expect(s.findings.some((f) => f.id === "hijack")).toBe(false);
  });

  it("removeFinding deletes one finding and clears its selection + solution", () => {
    const entry = { status: "done", solution: null, error: null } as const;
    useStore.setState({
      findings: [makeFinding("a"), makeFinding("b")],
      selectedFindingId: "a",
      solutionFindingId: "a",
      findingSolutions: { a: { ...entry }, b: { ...entry } },
    });

    useStore.getState().removeFinding("a");

    const s = useStore.getState();
    expect(s.findings.map((f) => f.id)).toEqual(["b"]);
    expect(s.selectedFindingId).toBeNull();
    expect(s.solutionFindingId).toBeNull();
    expect(s.findingSolutions).toEqual({ b: { ...entry } });
  });

  it("setFindingSolution merges a patch into the per-finding entry", () => {
    useStore.getState().setFindingSolution("f1", { status: "running" });
    expect(useStore.getState().findingSolutions.f1).toEqual({
      status: "running",
      solution: null,
      error: null,
    });

    useStore.getState().setFindingSolution("f1", { status: "error", error: "nope" });
    expect(useStore.getState().findingSolutions.f1).toEqual({
      status: "error",
      solution: null,
      error: "nope",
    });
  });
});

describe("transcript upsert (partial → final in place)", () => {
  it("appends a new segment and replaces an existing one by id", () => {
    const partial = seg({ id: "s1", text: "hel", isFinal: false });
    useStore.getState().upsertSegment(partial);
    expect(useStore.getState().segments).toEqual([partial]);

    const final = seg({ id: "s1", text: "hello", isFinal: true });
    useStore.getState().upsertSegment(final);
    // replaced in place, not appended
    expect(useStore.getState().segments).toEqual([final]);

    const second = seg({ id: "s2", text: "world" });
    useStore.getState().upsertSegment(second);
    expect(useStore.getState().segments).toEqual([final, second]);
  });

  it("drops the mic's echo of the other side, whichever track finalizes first", () => {
    const text = "我們下週三可以先做一次測試";
    const them = seg({ id: "them-1", source: "them", text, isFinal: true, startMs: 0, endMs: 3000 });
    const me = seg({ id: "me-1", source: "me", text, isFinal: true, startMs: 100, endMs: 3100 });

    useStore.getState().upsertSegment(me);
    useStore.getState().upsertSegment(them);
    expect(useStore.getState().segments).toEqual([them]);

    useStore.getState().clearTranscript();
    useStore.getState().upsertSegment(them);
    useStore.getState().upsertSegment(me);
    expect(useStore.getState().segments).toEqual([them]);
  });

  it("clearTranscript empties the segment list", () => {
    useStore.getState().upsertSegment(seg({ id: "s1" }));
    useStore.getState().clearTranscript();
    expect(useStore.getState().segments).toEqual([]);
  });
});

describe("speaker names", () => {
  it("setSpeakerName assigns a trimmed name and deletes on empty", () => {
    useStore.getState().setSpeakerName("them-1", "  Alice  ");
    expect(useStore.getState().speakerNames).toEqual({ "them-1": "Alice" });

    useStore.getState().setSpeakerName("them-1", "   ");
    expect(useStore.getState().speakerNames).toEqual({});
  });
});

describe("prep slice", () => {
  /** The whole prep slice, set as if the previous meeting had just ended. */
  function seedPreviousMeeting() {
    useStore.setState({
      meetingFolderId: "fld-1",
      meetingOrgShare: { orgId: "org-1", folderId: null, mode: "copy" },
      meetingContext: "last call's background",
      meetingBatna: "walk away",
      meetingTarget: "1.2M",
      meetingFloor: "800k",
      todos: [{ id: "t1", text: "last call's agenda", done: true }],
    });
  }

  it("resetPrep is the one path that wipes the draft", () => {
    seedPreviousMeeting();

    useStore.getState().resetPrep();

    const s = useStore.getState();
    expect(s.meetingFolderId).toBeNull();
    expect(s.meetingOrgShare).toBeNull();
    expect(s.meetingContext).toBe("");
    expect(s.meetingBatna).toBe("");
    expect(s.meetingTarget).toBe("");
    expect(s.meetingFloor).toBe("");
    expect(s.todos).toEqual([]);
  });

  it("resetPrep works mid-meeting and leaves the running meeting's prep alone", () => {
    seedPreviousMeeting();
    beginLiveSession();
    seedPreviousMeeting();

    useStore.getState().resetPrep();

    expect(useStore.getState().meetingFolderId).toBeNull();
    expect(useLiveStore.getState().meetingFolderId).toBe("fld-1");
    expect(useLiveStore.getState().meetingContext).toBe("last call's background");
  });

  it("a starting meeting takes the prep; the main window's prep is free again", () => {
    seedPreviousMeeting();
    useStore.setState({ appMode: "library" });

    beginLiveSession();

    const live = useLiveStore.getState();
    expect(live.meetingStatus).toBe("recording");
    expect(live.meetingFolderId).toBe("fld-1");
    expect(live.todos).toHaveLength(1);
    const main = useStore.getState();
    expect(main.meetingFolderId).toBeNull();
    expect(main.todos).toEqual([]);
    // The main window stays where it was.
    expect(main.appMode).toBe("library");
  });

  it("keeps the prep intact when the meeting is CANCELLED: it goes back to the main window", () => {
    seedPreviousMeeting();
    useStore.setState({ appMode: "library" });
    beginLiveSession();

    cancelLiveSession();

    expect(useLiveStore.getState().meetingStatus).toBe("idle");
    const s = useStore.getState();
    expect(s.appMode).toBe("library");
    // Cancelling is "let me fix this and start again" — the setup survives.
    expect(s.meetingFolderId).toBe("fld-1");
    expect(s.meetingContext).toBe("last call's background");
  });

  it("a cancelled meeting does not overwrite a draft started meanwhile", () => {
    seedPreviousMeeting();
    beginLiveSession();
    useStore.getState().setMeetingContext("the next draft");

    cancelLiveSession();

    expect(useStore.getState().meetingContext).toBe("the next draft");
  });

  it("keeps the folder through stopMeeting so the save can still file it", () => {
    seedPreviousMeeting();
    beginLiveSession();

    useLiveStore.getState().stopMeeting();

    expect(useLiveStore.getState().meetingFolderId).toBe("fld-1");
  });
});

// The meeting lifecycle runs on the LIVE store (the main window never holds a meeting).
describe("meeting lifecycle", () => {
  it("startMeeting resets the transcript + analysis and marks recording", () => {
    useLiveStore.setState({ segments: [seg({ id: "old" })], findings: [makeFinding("f")] });

    useLiveStore.getState().startMeeting();

    const s = useLiveStore.getState();
    expect(s.meetingStatus).toBe("recording");
    expect(typeof s.meetingStartedAt).toBe("number");
    expect(s.segments).toEqual([]);
    expect(s.findings).toEqual([]);
    expect(s.speakerNames).toEqual({});
  });

  it("stopMeeting only flips the status", () => {
    useLiveStore.getState().startMeeting();
    useLiveStore.getState().stopMeeting();
    expect(useLiveStore.getState().meetingStatus).toBe("stopped");
  });

  it("pause/resume freeze elapsed time and accumulate the paused span", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      useLiveStore.getState().startMeeting();

      vi.setSystemTime(1_060_000); // 60s in
      useLiveStore.getState().pauseMeeting();
      let s = useLiveStore.getState();
      expect(s.meetingStatus).toBe("paused");
      expect(meetingElapsedMs(s, Date.now())).toBe(60_000);

      vi.setSystemTime(1_360_000); // paused 5 min — elapsed must not move
      expect(meetingElapsedMs(useLiveStore.getState(), Date.now())).toBe(60_000);

      useLiveStore.getState().resumeMeeting();
      s = useLiveStore.getState();
      expect(s.meetingStatus).toBe("recording");
      expect(s.meetingPausedAt).toBeNull();
      expect(s.meetingPausedTotalMs).toBe(300_000);

      vi.setSystemTime(1_370_000); // +10s recording after resume
      expect(meetingElapsedMs(useLiveStore.getState(), Date.now())).toBe(70_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauseMeeting is a no-op unless recording; resumeMeeting unless paused", () => {
    useLiveStore.getState().pauseMeeting();
    expect(useLiveStore.getState().meetingStatus).toBe("idle");
    useLiveStore.getState().startMeeting();
    useLiveStore.getState().resumeMeeting();
    expect(useLiveStore.getState().meetingStatus).toBe("recording");
  });

  it("startMeeting resets pause bookkeeping from a previous meeting", () => {
    useLiveStore.setState({ meetingPausedAt: 123, meetingPausedTotalMs: 456 });
    useLiveStore.getState().startMeeting();
    const s = useLiveStore.getState();
    expect(s.meetingPausedAt).toBeNull();
    expect(s.meetingPausedTotalMs).toBe(0);
  });

  it("cancelMeeting discards the session back to idle", () => {
    useLiveStore.getState().startMeeting();
    useLiveStore.setState({
      segments: [seg({ id: "s1", text: "hello" })],
      findings: [makeFinding("f")],
      speakerNames: { "them-1": "Alice" },
      brief: "brief md",
      briefStatus: "done",
    });
    useLiveStore.getState().pauseMeeting();

    useLiveStore.getState().cancelMeeting();

    const s = useLiveStore.getState();
    expect(s.meetingStatus).toBe("idle");
    expect(s.meetingStartedAt).toBeNull();
    expect(s.meetingPausedAt).toBeNull();
    expect(s.meetingPausedTotalMs).toBe(0);
    expect(s.segments).toEqual([]);
    expect(s.findings).toEqual([]);
    expect(s.speakerNames).toEqual({});
    expect(s.brief).toBeNull();
    expect(s.briefStatus).toBe("idle");
  });

  it("cancelMeeting keeps the pre-meeting setup (todos + context)", () => {
    useLiveStore.getState().addTodo("agenda item");
    useLiveStore.getState().setMeetingContext("with ACME");
    useLiveStore.getState().startMeeting();
    useLiveStore.getState().cancelMeeting();
    const s = useLiveStore.getState();
    expect(s.todos).toHaveLength(1);
    expect(s.meetingContext).toBe("with ACME");
  });
});

describe("todos + action items", () => {
  it("addTodo ignores blank input and appends real items", () => {
    useStore.getState().addTodo("   ");
    expect(useStore.getState().todos).toEqual([]);

    useStore.getState().addTodo("  ask about budget ");
    const todos = useStore.getState().todos;
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ text: "ask about budget", done: false });
    expect(typeof todos[0].id).toBe("string");
  });

  it("toggleTodo flips done by id", () => {
    useStore.getState().addTodo("item");
    const id = useStore.getState().todos[0].id;
    useStore.getState().toggleTodo(id);
    expect(useStore.getState().todos[0].done).toBe(true);
    useStore.getState().toggleTodo(id);
    expect(useStore.getState().todos[0].done).toBe(false);
  });

  it("markTodosDone marks only the given ids done, as the AI's ticks with their time", () => {
    for (const text of ["a", "b", "c"]) useStore.getState().addTodo(text);
    const [a, b] = useStore.getState().todos;
    useStore.getState().markTodosDone([{ id: a.id, atMs: 3_000 }, { id: b.id }]);
    const todos = useStore.getState().todos;
    expect(todos.map((t) => t.done)).toEqual([true, true, false]);
    expect(todos[0]).toMatchObject({ doneBy: "ai", doneAtMs: 3_000 });
    expect(todos[1].doneBy).toBe("ai");
    expect(todos[1].doneAtMs).toBeUndefined();
  });

  it("unticking an AI tick dismisses it: the AI's next pass leaves it unticked", () => {
    useStore.getState().addTodo("a");
    const [a] = useStore.getState().todos;
    useStore.getState().markTodosDone([{ id: a.id, atMs: 3_000 }]);
    useStore.getState().toggleTodo(a.id);
    expect(useStore.getState().todos[0]).toMatchObject({ done: false, aiDismissed: true });
    expect(useStore.getState().todos[0].doneBy).toBeUndefined();
    expect(useStore.getState().todos[0].doneAtMs).toBeUndefined();
    useStore.getState().markTodosDone([{ id: a.id, atMs: 9_000 }]);
    expect(useStore.getState().todos[0].done).toBe(false);
  });

  it("a user's tick is the user's, with no time point", () => {
    useStore.getState().addTodo("a");
    const [a] = useStore.getState().todos;
    useStore.getState().toggleTodo(a.id);
    expect(useStore.getState().todos[0]).toMatchObject({ done: true, doneBy: "user" });
    useStore.getState().toggleTodo(a.id);
    expect(useStore.getState().todos[0].done).toBe(false);
    expect(useStore.getState().todos[0].aiDismissed).toBeUndefined();
  });

  it("toggleActionItem flips done by id", () => {
    useStore.setState({
      actionItems: [
        { id: "x", text: "follow up", done: false, linkedEventId: null, atMs: null },
      ],
    });
    useStore.getState().toggleActionItem("x");
    expect(useStore.getState().actionItems[0].done).toBe(true);
  });
});

describe("autoAnalyze interval floor", () => {
  it("setAutoAnalyzeSec clamps to a 20s minimum and defaults 0/NaN to 45", () => {
    useStore.getState().setAutoAnalyzeSec(10);
    expect(useStore.getState().autoAnalyzeSec).toBe(20);
    useStore.getState().setAutoAnalyzeSec(90);
    expect(useStore.getState().autoAnalyzeSec).toBe(90);
    useStore.getState().setAutoAnalyzeSec(0);
    expect(useStore.getState().autoAnalyzeSec).toBe(45);
  });
});
