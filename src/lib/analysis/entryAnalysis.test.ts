import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The model calls and the disk are the boundaries; the stage order, the
// patches written and the in-flight bookkeeping are what is under test.
const ai = vi.hoisted(() => ({
  detectMeetingKind: vi.fn(),
  analyzeTimeline: vi.fn(),
  generateActionItems: vi.fn(),
  generatePostMeetingReport: vi.fn(),
  persistStageOutputs: vi.fn(async (_target: unknown, _patch: unknown, _opts?: unknown) => {}),
  readEntry: vi.fn(),
}));
vi.mock("../ai/meetingKind", () => ({ detectMeetingKind: ai.detectMeetingKind }));
vi.mock("../ai/timeline", () => ({ analyzeTimeline: ai.analyzeTimeline }));
vi.mock("../ai/actionItems", () => ({ generateActionItems: ai.generateActionItems }));
vi.mock("../ai/report", () => ({ generatePostMeetingReport: ai.generatePostMeetingReport }));
vi.mock("../ai/settings", () => ({ hasProviderKey: () => true }));
vi.mock("./errorMessage", () => ({
  studyErrorMessage: async (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("../history/history", () => ({ persistStageOutputs: ai.persistStageOutputs }));
vi.mock("../history/entryStore", () => ({
  readEntry: ai.readEntry,
  entryWritesSettled: async () => {},
}));

import { analyzeSavedEntry } from "./entryAnalysis";
import { inFlightStagesFor } from "./runRegistry";
import { useStore } from "../store";
import { seg } from "../test/fixtures";

const INITIAL = useStore.getState();
const ENTRY_ID = "entry-1";
const FINDING = { id: "x1", atMs: 0, severity: "info", title: "Opening", detail: "d" };
const ITEM = { id: "a1", text: "Send the quote", done: false };

function entry(over: Record<string, unknown> = {}) {
  return {
    id: ENTRY_ID,
    title: "Call",
    segments: [seg({ id: "s1", text: "Let's talk price" })],
    speakerNames: { "them-1": "Alice" },
    meetingContext: "Renewal",
    meetingBatna: "",
    meetingTarget: "",
    meetingFloor: "",
    meetingKind: null,
    ...over,
  };
}

/** The patches persisted onto the entry, in order. */
function patches(): unknown[] {
  return ai.persistStageOutputs.mock.calls.map((c) => c[1]);
}

beforeEach(() => {
  useStore.setState(INITIAL, true);
  for (const fn of Object.values(ai)) fn.mockReset();
  ai.persistStageOutputs.mockImplementation(async () => {});
  ai.readEntry.mockResolvedValue({ meta: entry() });
  ai.detectMeetingKind.mockResolvedValue("sales");
  ai.analyzeTimeline.mockResolvedValue([FINDING]);
  ai.generateActionItems.mockResolvedValue([ITEM]);
  ai.generatePostMeetingReport.mockResolvedValue("## Summary");
});

describe("analyzeSavedEntry", () => {
  it("runs findings → action items → brief over the saved transcript and persists each", async () => {
    const result = await analyzeSavedEntry(ENTRY_ID);

    expect(result).toEqual({ analyzed: true, brief: true, meetingKind: "sales", error: null });
    expect(ai.analyzeTimeline).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "replay",
        lens: "opportunity",
        meetingContext: "Renewal",
        names: { "them-1": "Alice" },
      }),
    );
    expect(ai.generateActionItems).toHaveBeenCalledWith(expect.objectContaining({ findings: [FINDING] }));
    expect(ai.generatePostMeetingReport).toHaveBeenCalledWith(
      expect.objectContaining({ todos: [{ id: "a1", text: "Send the quote", done: false }] }),
    );
    expect(patches()).toEqual([
      { findings: [FINDING], meetingKind: "sales" },
      { findings: [FINDING], actionItems: [ITEM], analyzed: true, meetingKind: "sales" },
      { brief: "## Summary", briefFailed: false },
    ]);
    expect(ai.persistStageOutputs.mock.calls.every((c) => (c[0] as { entryId: string }).entryId === ENTRY_ID)).toBe(true);
    // Nothing left "in flight" to fool a later open of the recording.
    expect(inFlightStagesFor(ENTRY_ID).size).toBe(0);
    // Off screen: the window's store is untouched.
    expect(useStore.getState().findings).toEqual([]);
  });

  it("keeps a kind already on the entry instead of detecting one", async () => {
    ai.readEntry.mockResolvedValue({ meta: entry({ meetingKind: "internal" }) });
    const result = await analyzeSavedEntry(ENTRY_ID);
    expect(ai.detectMeetingKind).not.toHaveBeenCalled();
    expect(result.meetingKind).toBe("internal");
  });

  it("stops after a failed findings pass, saving nothing for the pipeline to retry on open", async () => {
    ai.analyzeTimeline.mockRejectedValue(new Error("rate limited"));
    const result = await analyzeSavedEntry(ENTRY_ID);
    expect(result).toEqual({ analyzed: false, brief: false, meetingKind: "sales", error: "rate limited" });
    expect(ai.generateActionItems).not.toHaveBeenCalled();
    expect(ai.generatePostMeetingReport).not.toHaveBeenCalled();
    expect(patches()).toEqual([]);
    expect(inFlightStagesFor(ENTRY_ID).size).toBe(0);
  });

  it("still writes the brief after an action-items failure, and saves a failed brief as failed", async () => {
    ai.generateActionItems.mockRejectedValue(new Error("items broke"));
    ai.generatePostMeetingReport.mockRejectedValue(new Error("empty brief"));
    const result = await analyzeSavedEntry(ENTRY_ID);
    expect(result).toEqual({ analyzed: false, brief: false, meetingKind: "sales", error: "items broke" });
    expect(ai.generatePostMeetingReport).toHaveBeenCalledWith(expect.objectContaining({ todos: [] }));
    expect(patches()).toEqual([{ findings: [FINDING], meetingKind: "sales" }, { briefFailed: true }]);
  });

  it("leaves a recording that is open in the app to the on-screen pipeline", async () => {
    useStore.setState({ loadedHistoryId: ENTRY_ID });
    const result = await analyzeSavedEntry(ENTRY_ID);
    expect(result.analyzed).toBe(false);
    expect(result.error).toMatch(/open in the app/);
    expect(ai.readEntry).not.toHaveBeenCalled();
  });

  it("declines a transcript with no speech", async () => {
    ai.readEntry.mockResolvedValue({ meta: entry({ segments: [seg({ text: " " })] }) });
    const result = await analyzeSavedEntry(ENTRY_ID);
    expect(result.error).toMatch(/no spoken transcript/);
    expect(ai.analyzeTimeline).not.toHaveBeenCalled();
  });

  it("lands on screen too when the recording is opened mid-pass", async () => {
    ai.analyzeTimeline.mockImplementation(async () => {
      useStore.setState({ loadedHistoryId: ENTRY_ID, replayReadOnly: false });
      return [FINDING];
    });
    await analyzeSavedEntry(ENTRY_ID);
    const s = useStore.getState();
    expect(s.findings).toEqual([FINDING]);
    expect(s.actionItems).toEqual([ITEM]);
    expect(s.brief).toBe("## Summary");
    expect(s.briefStatus).toBe("done");
  });
});
