import { afterEach, describe, it, expect, vi } from "vitest";

// history.ts pulls in `log` (whose Tauri-less path touches `window`); we only
// exercise the pure `buildSummary` here, so stub the side-channel to a no-op.
vi.mock("../log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  agendaField,
  applyCorrectedSpeakers,
  buildSummary,
  leaveStoppedCockpit,
  mergeAnalysisSnapshot,
  mergeStageOutputs,
  recordingImportEntry,
  replaySessionFor,
  shouldKeepLiveRecording,
  snapshotAnalysis,
  snapshotLiveMeeting,
  type AnalysisSnapshot,
} from "./history";
import { speakerKey, useLiveStore, useStore } from "../store";
import { setNotifier } from "../notify";

const toast = { message: vi.fn(), success: vi.fn(), error: vi.fn() };
setNotifier(toast);
import type { HistoryEntry } from "./types";
import type { DeliveryAssessment } from "../types";
import { seg } from "../test/fixtures";

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "h1",
    title: "Negotiation",
    source: "live",
    createdAt: 1000,
    durationMs: 5000,
    segments: [],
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

describe("buildSummary", () => {
  it("mirrors the analyzed flag onto the summary card (absent stays absent)", () => {
    expect(buildSummary(entry({ analyzed: true })).analyzed).toBe(true);
    expect(buildSummary(entry({ analyzed: false })).analyzed).toBe(false);
    expect(buildSummary(entry()).analyzed).toBeUndefined();
  });

  it("counts distinct speakers by source+speaker, ignoring empty-text turns", () => {
    const s = buildSummary(
      entry({
        segments: [
          seg({ id: "a", source: "them", speaker: 1, text: "hi", startMs: 100 }),
          seg({ id: "b", source: "them", speaker: 2, text: "yo", startMs: 200 }),
          seg({ id: "c", source: "me", speaker: 1, text: "", startMs: 50 }), // empty → ignored
        ],
      }),
    );
    expect(s.speakerCount).toBe(2);
  });

  it("derives the snippet from the earliest spoken final segment", () => {
    const s = buildSummary(
      entry({
        segments: [
          seg({ id: "c", source: "me", speaker: 1, text: "", startMs: 50 }),
          seg({ id: "a", source: "them", speaker: 1, text: "opening line", startMs: 100 }),
          seg({ id: "b", source: "them", speaker: 1, text: "later line", startMs: 200 }),
        ],
      }),
    );
    expect(s.snippet).toBe("opening line");
  });

  it("truncates a long snippet to 90 chars + ellipsis", () => {
    const long = "x".repeat(120);
    const s = buildSummary(entry({ segments: [seg({ text: long, startMs: 0 })] }));
    expect(s.snippet).toHaveLength(91);
    expect(s.snippet.endsWith("…")).toBe(true);
  });

  it("mirrors findings count, audio presence, and passthrough fields", () => {
    const withAudio = buildSummary(
      entry({
        findings: [
          { id: "f1", atMs: 0, side: "me", severity: "warn", source: "extra", title: "t", detail: "d" },
        ],
      }),
    );
    expect(withAudio.findingsCount).toBe(1);
    expect(withAudio.hasAudio).toBe(true);
    expect(withAudio.title).toBe("Negotiation");
    expect(withAudio.source).toBe("live");

    const noAudio = buildSummary(entry({ audio: null }));
    expect(noAudio.hasAudio).toBe(false);
  });

  it("passes folderId through, defaulting to null when absent", () => {
    expect(buildSummary(entry({ folderId: "fld-1" })).folderId).toBe("fld-1");
    expect(buildSummary(entry()).folderId).toBeNull();
  });
});

const finding = { id: "f1", atMs: 0, side: "me", severity: "warn", source: "extra", title: "t", detail: "d" } as const;
const delivery: DeliveryAssessment = {
  tone: "firm",
  toneEvidence: "",
  fillers: { level: "ok", examples: [], note: "" },
  pace: "comfortable",
  summary: "ok",
};

describe("mergeStageOutputs (one stage's result onto a saved entry)", () => {
  it("moves only the stage's own fields", () => {
    const saved = entry({ brief: "old brief", deliveryAssessment: delivery, title: "Kept" });
    const next = mergeStageOutputs(saved, { findings: [finding], meetingKind: "sales" });
    expect(next.findings).toEqual([finding]);
    expect(next.meetingKind).toBe("sales");
    expect(next.brief).toBe("old brief");
    expect(next.deliveryAssessment).toEqual(delivery);
    expect(next.title).toBe("Kept");
    // The findings pass alone never claims the pipeline completed.
    expect(next.analyzed).toBeUndefined();
  });

  it("action items land with the findings they ran on and mark the pipeline complete", () => {
    const next = mergeStageOutputs(entry(), {
      findings: [finding],
      actionItems: [{ id: "a", text: "x", done: false, linkedEventId: null, atMs: null }],
      analyzed: true,
      meetingKind: null,
    });
    expect(next.analyzed).toBe(true);
    expect(next.actionItems).toHaveLength(1);
  });

  it("never erases a saved kind or brief with an empty value", () => {
    const saved = entry({ meetingKind: "pricing", brief: "good brief" });
    const next = mergeStageOutputs(saved, { meetingKind: null, brief: "" });
    expect(next.meetingKind).toBe("pricing");
    expect(next.brief).toBe("good brief");
  });

  it("records a brief failure, and a later brief clears it", () => {
    const failed = mergeStageOutputs(entry(), { briefFailed: true });
    expect(failed.briefFailed).toBe(true);
    const ok = mergeStageOutputs(failed, { brief: "# Brief", briefFailed: false });
    expect(ok.brief).toBe("# Brief");
    expect(ok.briefFailed).toBe(false);
  });

  it("copies a null filing suggestion authoritatively (the pass had nothing to propose)", () => {
    const saved = entry({ filingSuggestion: { title: "Old", folders: [] } });
    const next = mergeStageOutputs(saved, { filingSuggestion: null, filingSuggested: true });
    expect(next.filingSuggestion).toBeNull();
    expect(next.filingSuggested).toBe(true);
  });
});

describe("snapshotAnalysis — filing fields", () => {
  const pending = { title: "T", folders: [{ folderId: "f", name: "F", reason: "" }] };
  afterEach(() => useStore.setState({ filingStatus: "idle", filingSuggestion: null }));

  it("asserts filingSuggested only while a suggestion is pending", () => {
    useStore.setState({ filingStatus: "done", filingSuggestion: pending });
    expect(snapshotAnalysis().filingSuggested).toBe(true);
  });

  it("never persists an empty pass (or an answered one) as suggested — disk decides", () => {
    // An empty pass is done in memory only, so another device can still try;
    // an answered one was already written by persistFilingSuggestion.
    useStore.setState({ filingStatus: "done", filingSuggestion: null });
    expect(snapshotAnalysis().filingSuggested).toBe(false);
    const saved = entry({ filingSuggestion: null, filingSuggested: true });
    expect(mergeAnalysisSnapshot(saved, snapshotAnalysis()).filingSuggested).toBe(true);
    expect(mergeAnalysisSnapshot(entry(), snapshotAnalysis()).filingSuggested).toBeUndefined();
  });
});

describe("mergeAnalysisSnapshot (the completed-pipeline overwrite)", () => {
  function snap(over: Partial<AnalysisSnapshot> = {}): AnalysisSnapshot {
    return {
      segments: [],
      speakerNames: {},
      speakerAliases: {},
      selfSpeaker: null,
      findings: [finding],
      actionItems: [],
      analyzed: true,
      meetingContext: "",
      meetingBatna: "",
      meetingTarget: "",
      meetingFloor: "",
      deliveryAssessment: null,
      speechRateHz: null,
      brief: null,
      briefFailed: false,
      filingSuggestion: null,
      filingSuggested: false,
      meetingKind: null,
      ...over,
    };
  }

  it("a sibling stage still generating at snapshot time can't erase what it saved since", () => {
    const saved = entry({
      deliveryAssessment: delivery,
      brief: "landed brief",
      meetingKind: "sales",
      filingSuggestion: { title: "T", folders: [] },
      filingSuggested: true,
    });
    const next = mergeAnalysisSnapshot(saved, snap());
    expect(next.findings).toEqual([finding]);
    expect(next.analyzed).toBe(true);
    expect(next.deliveryAssessment).toEqual(delivery);
    expect(next.brief).toBe("landed brief");
    expect(next.meetingKind).toBe("sales");
    expect(next.filingSuggested).toBe(true);
    expect(next.filingSuggestion).toEqual({ title: "T", folders: [] });
  });

  it("a snapshot carrying a pending suggestion overwrites the saved one", () => {
    const saved = entry({ filingSuggestion: { title: "T", folders: [] }, filingSuggested: true });
    const pending = { title: "U", folders: [{ folderId: "f", name: "F", reason: "" }] };
    const next = mergeAnalysisSnapshot(saved, snap({ filingSuggested: true, filingSuggestion: pending }));
    expect(next.filingSuggestion).toEqual(pending);
  });

  it("keeps a recorded brief failure unless a brief is now present", () => {
    expect(mergeAnalysisSnapshot(entry({ briefFailed: true }), snap()).briefFailed).toBe(true);
    expect(mergeAnalysisSnapshot(entry({ briefFailed: true }), snap({ brief: "b" })).briefFailed).toBe(false);
  });
});

describe("applyCorrectedSpeakers (folding the background speaker correction in)", () => {
  const before = [
    seg({ id: "mix-0", source: "mix", speaker: 1, text: "hi", startMs: 0 }),
    seg({ id: "mix-1", source: "mix", speaker: 1, text: "edited by hand", startMs: 1000 }),
    seg({ id: "mix-2", source: "mix", speaker: 2, text: "yo", startMs: 2000 }),
  ];

  it("moves only the speaker number, by segment id, keeping the current text", () => {
    // The correction ran on the transcript as SAVED; the user has since edited a line.
    const corrected = [
      seg({ id: "mix-0", source: "mix", speaker: 1, text: "hi" }),
      seg({ id: "mix-1", source: "mix", speaker: 2, text: "original text" }),
      seg({ id: "mix-2", source: "mix", speaker: 2, text: "yo" }),
    ];
    const out = applyCorrectedSpeakers(before, corrected);
    expect(out.map((s) => s.speaker)).toEqual([1, 2, 2]);
    expect(out[1].text).toBe("edited by hand");
    // Untouched lines keep their identity (cheap re-render).
    expect(out[0]).toBe(before[0]);
  });

  it("names typed during the pass still resolve: the numbering is the provider's, the names map is untouched", () => {
    // Typed in the report while the correction ran, against the provider labels.
    const speakerNames = { "mix-1": "Alice", "mix-2": "Bob" };
    const corrected = before.map((s) => (s.id === "mix-1" ? { ...s, speaker: 2 } : s));
    const out = applyCorrectedSpeakers(before, corrected);
    const names = out.map((s) => speakerNames[speakerKey(s) as keyof typeof speakerNames]);
    // The mislabelled line now reads as Bob; nobody lost a name.
    expect(names).toEqual(["Alice", "Bob", "Bob"]);
  });

  it("leaves lines the correction didn't cover alone, and returns the same list when nothing moves", () => {
    const extra = [...before, seg({ id: "me-0", source: "me", speaker: 1, text: "mine" })];
    expect(applyCorrectedSpeakers(extra, before)).toBe(extra);
    const moved = applyCorrectedSpeakers(extra, [seg({ id: "mix-0", source: "mix", speaker: 3 })]);
    expect(moved.map((s) => s.speaker)).toEqual([3, 1, 2, 1]);
  });
});

describe("shouldKeepLiveRecording (the live save's keep/discard gate)", () => {
  const spoken = [seg({ id: "a", text: "hello" })];

  it("discards the accidental Start/Stop: nothing spoken, link never dropped", () => {
    expect(shouldKeepLiveRecording({ segments: [], transcriptionDropped: false })).toBe(false);
    // Interim-only or blank lines are not spoken content either.
    expect(
      shouldKeepLiveRecording({
        segments: [seg({ id: "i", text: "hel", isFinal: false }), seg({ id: "b", text: "  " })],
        transcriptionDropped: false,
      }),
    ).toBe(false);
  });

  it("keeps a meeting with a spoken transcript", () => {
    expect(shouldKeepLiveRecording({ segments: spoken, transcriptionDropped: false })).toBe(true);
    expect(shouldKeepLiveRecording({ segments: spoken, transcriptionDropped: true })).toBe(true);
  });

  it("keeps a transcript-less recording when the link dropped (#570) — it may be the only copy", () => {
    expect(shouldKeepLiveRecording({ segments: [], transcriptionDropped: true })).toBe(true);
  });
});

describe("leaveStoppedCockpit (a meeting that ended without a report)", () => {
  it("leaves the stopped cockpit for Home and says why", () => {
    vi.mocked(toast.message).mockClear();
    useStore.setState({ appMode: "live" });
    useLiveStore.setState({ meetingStatus: "stopped" });
    leaveStoppedCockpit("meeting.notSaved.tooShort");
    expect(useStore.getState().appMode).toBe("home");
    expect(toast.message).toHaveBeenCalledTimes(1);
  });

  it("leaves the user where they are once they moved on, and is silent over another meeting", () => {
    vi.mocked(toast.message).mockClear();
    // The meeting ran in its own window: the main window stays put, and the
    // user still hears why there is no report.
    useStore.setState({ appMode: "library" });
    useLiveStore.setState({ meetingStatus: "stopped" });
    leaveStoppedCockpit("meeting.notSaved.noTranscript");
    expect(useStore.getState().appMode).toBe("library");
    expect(toast.message).toHaveBeenCalledTimes(1);
    vi.mocked(toast.message).mockClear();

    // A newer meeting is already recording (the live store): say nothing.
    useStore.setState({ appMode: "live" });
    useLiveStore.setState({ meetingStatus: "recording" });
    leaveStoppedCockpit("meeting.notSaved.noTranscript");
    expect(useStore.getState().appMode).toBe("live");
    expect(toast.message).not.toHaveBeenCalled();
  });
});

describe("a transcript that synced with no timing (#576)", () => {
  // A phone batch transcription before the fix: every line stamped 0 → 0.
  const untimed = [
    seg({ id: "mix-0", source: "mix", speaker: 1, text: "你好，今天討論報價", startMs: 0, endMs: 0 }),
    seg({ id: "mix-1", source: "mix", speaker: 2, text: "好的，我們先看數字", startMs: 0, endMs: 0 }),
    seg({ id: "mix-2", source: "mix", speaker: 1, text: "那就這樣決定", startMs: 0, endMs: 0 }),
  ];

  it("opens with an estimated timeline spread over the recording, flagged as estimated", () => {
    const session = replaySessionFor(entry({ segments: untimed, durationMs: 90_000 }), "/a.ogg", "asset://a");
    expect(session.timingEstimated).toBe(true);
    const starts = session.segments.map((s) => s.startMs);
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThan(0);
    expect(starts[2]).toBeGreaterThan(starts[1]);
    expect(session.segments[2].endMs).toBe(90_000);
  });

  it("opens a timed transcript exactly as saved", () => {
    const timed = [seg({ id: "a", startMs: 0, endMs: 800 }), seg({ id: "b", startMs: 1000, endMs: 2000 })];
    const session = replaySessionFor(entry({ segments: timed }), "", "");
    expect(session.timingEstimated).toBeUndefined();
    expect(session.segments).toBe(timed);
  });

  it("saves the untimed transcript back, never the estimate", () => {
    const session = replaySessionFor(entry({ segments: untimed, durationMs: 90_000 }), "", "");
    useStore.setState({ replay: session, segments: session.segments });
    try {
      expect(snapshotAnalysis().segments).toEqual(untimed);
      // A transcript with real timing is saved as it is.
      const timed = [seg({ id: "a", startMs: 0, endMs: 800 }), seg({ id: "b", startMs: 1000, endMs: 2000 })];
      useStore.setState({ replay: { ...session, timingEstimated: undefined }, segments: timed });
      expect(snapshotAnalysis().segments).toBe(timed);
    } finally {
      useStore.setState({ replay: null, segments: [] });
    }
  });
});

describe("action item sides survive save → load", () => {
  afterEach(() => useStore.setState({ actionItems: [] }));

  it("keeps side and owner through the snapshot, the JSON on disk, and the stage merge", () => {
    const items = [
      { id: "a1", text: "Send the quote", done: false, linkedEventId: null, atMs: 1000, side: "us" as const, owner: "Kevin" },
      { id: "a2", text: "Confirm the budget", done: true, linkedEventId: null, atMs: null, side: "them" as const },
    ];
    useStore.setState({ actionItems: items });
    const onDisk = JSON.parse(JSON.stringify(mergeAnalysisSnapshot(entry(), snapshotAnalysis()))) as HistoryEntry;
    expect(onDisk.actionItems).toEqual(items);
    const merged = JSON.parse(JSON.stringify(mergeStageOutputs(entry(), { actionItems: items }))) as HistoryEntry;
    expect(merged.actionItems).toEqual(items);
  });

  it("an entry saved before sides existed loads unchanged, with no side or owner", () => {
    const old = JSON.parse(
      '{"actionItems":[{"id":"o1","text":"Follow up","done":false,"linkedEventId":null,"atMs":null}]}'
    ) as Pick<HistoryEntry, "actionItems">;
    const loaded = mergeStageOutputs(entry(), { actionItems: old.actionItems });
    expect(loaded.actionItems[0].side).toBeUndefined();
    expect(loaded.actionItems[0].owner).toBeUndefined();
  });
});

describe("the agenda is kept with the recording", () => {
  const AGENDA = [
    { id: "a", text: "Confirm the budget", done: true, doneBy: "ai" as const, doneAtMs: 192_000 },
    { id: "b", text: "Agree the timeline", done: true, doneBy: "user" as const },
    { id: "c", text: "Scope the pilot", done: false, aiDismissed: true },
  ];
  afterEach(() => useLiveStore.setState({ liveMeetingId: null, todos: [] }));

  it("rides the live save's snapshot, the JSON on disk and the opened recording, ticks and all", () => {
    useLiveStore.setState({ liveMeetingId: "m1", todos: AGENDA });
    const snap = snapshotLiveMeeting();
    expect(snap?.agenda).toEqual(AGENDA);
    const saved = entry({ ...snap?.analysis, ...agendaField(snap?.agenda) });
    const onDisk = JSON.parse(JSON.stringify(saved)) as HistoryEntry;
    expect(onDisk.agenda).toEqual(AGENDA);
    expect(replaySessionFor(onDisk, "", "").agenda).toEqual(AGENDA);
  });

  it("an analysis overwrite keeps the saved agenda", () => {
    const saved = entry({ agenda: AGENDA });
    expect(mergeAnalysisSnapshot(saved, snapshotAnalysis()).agenda).toEqual(AGENDA);
  });

  it("a meeting without an agenda, and an entry saved before it existed, write and open none", () => {
    useLiveStore.setState({ liveMeetingId: "m1", todos: [] });
    expect(snapshotLiveMeeting()).not.toHaveProperty("agenda");
    expect(agendaField([])).toEqual({});
    expect(replaySessionFor(entry(), "", "")).not.toHaveProperty("agenda");
  });

  it("the snapshot is a copy: ticking the live agenda after Stop does not change the save", () => {
    useLiveStore.setState({ liveMeetingId: "m1", todos: AGENDA.map((t) => ({ ...t })) });
    const snap = snapshotLiveMeeting();
    useLiveStore.getState().toggleTodo("c");
    expect(snap?.agenda?.[2].done).toBe(false);
  });
});

// The headless MCP audio import saves without the store: everything the entry
// holds comes from the explicit save, never from whatever the window has open.
describe("recordingImportEntry", () => {
  const save = {
    title: "Pricing call",
    audioPath: "/recordings/pricing.mp4",
    segments: [seg({ id: "a", speaker: 2 })],
    speakerNames: { "them-2": "Alice" },
    durationMs: 61_000,
    createdAt: 1_764_554_400_000,
    speechRateHz: 4.1,
    folderId: "f1",
    named: false,
  };

  it("is an unanalyzed upload with compressed audio, filed where it was told", () => {
    useStore.setState({ meetingContext: "whatever is on screen", findings: [] });
    const entry = recordingImportEntry("e1", save);
    expect(entry).toEqual({
      id: "e1",
      title: "Pricing call",
      source: "upload",
      createdAt: 1_764_554_400_000,
      durationMs: 61_000,
      segments: save.segments,
      speakerNames: { "them-2": "Alice" },
      findings: [],
      actionItems: [],
      analyzed: false,
      meetingContext: "",
      meetingBatna: "",
      meetingTarget: "",
      meetingFloor: "",
      speechRateHz: 4.1,
      audio: "audio.ogg",
      folderId: "f1",
    });
  });

  it("marks a caller-named recording as filed, so the filing pass can't rename it", () => {
    expect(recordingImportEntry("e1", { ...save, named: true }).filingSuggested).toBe(true);
  });
});
