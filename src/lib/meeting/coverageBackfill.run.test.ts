import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptSegment } from "../types";

// The automatic backfill end to end, with the IPC, the batch lane and the
// history store faked (parley-internal#109): which audio goes to STT for which
// transcript, and what ends up saved. The pure planning, mapping and merging
// are pinned in coverageBackfill.test.ts and gapBackfillShared.test.ts.

const h = vi.hoisted(() => {
  const storage = new Map<string, string>();
  return {
    storage,
    entries: new Map<string, { meta: Record<string, unknown>; audioPath: string | null }>(),
    readHistoryEntry: vi.fn(),
    extractAudioRanges: vi.fn(),
    measureAudioLevels: vi.fn(),
    discardUploadParts: vi.fn(async () => {}),
    transcribeRecording: vi.fn(),
    pushToCloud: vi.fn(async () => {}),
    saved: [] as { id: string; meta: Record<string, unknown> }[],
    log: { info: vi.fn(), warn: vi.fn() },
  };
});

vi.stubGlobal("localStorage", {
  getItem: (k: string) => h.storage.get(k) ?? null,
  setItem: (k: string, v: string) => void h.storage.set(k, v),
  removeItem: (k: string) => void h.storage.delete(k),
});
vi.mock("../store", () => ({
  useStore: {
    getState: () => ({ settings: { transcriptionProvider: "parley" }, postSaveDiarizingId: null, loadedHistoryId: null }),
  },
  hasSpokenSegment: (segs: { text: string }[]) => segs.some((s) => s.text.trim() !== ""),
}));
vi.mock("../cloud/client", () => ({ cloudToken: () => "t" }));
vi.mock("../tauriEvents", () => ({ isTauri: () => true }));
vi.mock("../log", () => ({ log: h.log }));
vi.mock("../ipc/commands", () => ({
  readHistoryEntry: h.readHistoryEntry,
  extractAudioRanges: h.extractAudioRanges,
  measureAudioLevels: h.measureAudioLevels,
  discardUploadParts: h.discardUploadParts,
}));
vi.mock("../replay/ingest", () => ({ transcribeRecording: h.transcribeRecording }));
vi.mock("../replay/retranscribe", () => ({
  retranscribedEntry: (m: Record<string, unknown>, fresh: { segments: unknown[]; durationMs: number }) => ({
    ...m,
    segments: fresh.segments,
    durationMs: fresh.durationMs,
  }),
}));
vi.mock("../history/entryStore", () => ({
  rewriteEntry: async (id: string, change: (m: Record<string, unknown>) => Record<string, unknown> | null) => {
    const entry = h.entries.get(id)!;
    const next = change(entry.meta);
    if (!next) return null;
    entry.meta = next;
    h.saved.push({ id, meta: next });
    return next;
  },
  emitHistoryUpdated: async () => {},
}));
vi.mock("../history/cloudPush", () => ({ pushToCloud: h.pushToCloud }));
vi.mock("../history/open", () => ({ loadHistoryEntry: vi.fn(async () => {}) }));

const { drainCoverageBackfills, queueCoverageBackfill, pendingBackfills } = await import("./coverageBackfill");

const line = (id: string, startMs: number, endMs: number, over: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id,
  source: "mix",
  speaker: 1,
  text: id,
  isFinal: true,
  startMs,
  endMs,
  ...over,
});

function save(id: string, segments: TranscriptSegment[], durationMs: number) {
  h.entries.set(id, { meta: { id, segments, durationMs, speakerNames: { "mix:1": "Ann" } }, audioPath: `/rec/${id}.ogg` });
}

async function run(id: string) {
  queueCoverageBackfill(id);
  // The queue chains its drain on a microtask; wait for it, then drain again
  // to be sure nothing is left running.
  await Promise.resolve();
  await drainCoverageBackfills();
}

beforeEach(() => {
  h.storage.clear();
  h.entries.clear();
  h.saved.length = 0;
  vi.clearAllMocks();
  h.readHistoryEntry.mockImplementation(async ({ id }: { id: string }) => h.entries.get(id));
  // Speech everywhere unless a test says otherwise.
  h.measureAudioLevels.mockImplementation(async ({ ranges }: { ranges: [number, number][] }) =>
    ranges.map(([s, e]) => frames([[-20, e - s]])),
  );
});

/** Levels for runs of `[dBFS, ms]`, one per 20 ms frame. */
function frames(runs: [number, number][]): number[] {
  return runs.flatMap(([db, ms]) => new Array<number>(Math.ceil(ms / 20)).fill(db));
}

describe("automatic coverage backfill", () => {
  it("only short pauses: no slice, no STT, nothing saved", async () => {
    // 3.5 s lines every 5 s: 30 % pauses trips the 10 % trigger, but no pause is 5 s.
    const segs = Array.from({ length: 10 }, (_, i) => line(`l${i}`, i * 5000, i * 5000 + 3500));
    save("a", segs, 50_000);
    await run("a");
    expect(h.extractAudioRanges).not.toHaveBeenCalled();
    expect(h.transcribeRecording).not.toHaveBeenCalled();
    expect(h.saved).toEqual([]);
    expect(pendingBackfills()).toEqual([]);
  });

  it("one 40 s hole: only the padded hole is cut and sent, and its lines are merged in", async () => {
    const live = [line("l1", 0, 50_000), line("l2", 50_500, 100_000), line("l3", 140_000, 220_000), line("l4", 220_300, 300_000)];
    save("b", live, 300_000);
    h.extractAudioRanges.mockResolvedValue({
      path: "/tmp/part-1.ogg",
      pieces: [{ srcStartMs: 98_500, outStartMs: 0, durationMs: 43_000 }],
    });
    h.transcribeRecording.mockResolvedValue({
      durationMs: 43_000,
      segments: [
        line("b0", 0, 1_200, { text: "edge repeat", speaker: 2 }),
        line("b1", 2_000, 20_000, { text: "gap alpha", speaker: 2 }),
        line("b2", 20_500, 40_000, { text: "gap bravo", speaker: 1 }),
      ],
    });
    await run("b");

    expect(h.extractAudioRanges).toHaveBeenCalledWith({ path: "/rec/b.ogg", ranges: [[98_500, 141_500]] });
    expect(h.transcribeRecording).toHaveBeenCalledTimes(1);
    expect(h.transcribeRecording.mock.calls[0][1]).toBe("/tmp/part-1.ogg");
    expect(h.discardUploadParts).toHaveBeenCalledWith({ paths: ["/tmp/part-1.ogg"] });

    expect(h.saved).toHaveLength(1);
    const meta = h.saved[0].meta as { segments: TranscriptSegment[]; durationMs: number; speakerNames: unknown };
    expect(meta.segments.map((s) => s.text)).toEqual(["l1", "l2", "gap alpha", "gap bravo", "l3", "l4"]);
    for (const l of live) expect(meta.segments).toContainEqual(l);
    const gap = meta.segments.filter((s) => s.id.startsWith("gapfill-"));
    expect(gap.map((s) => [s.startMs, s.endMs, s.speaker])).toEqual([
      [100_500, 118_500, 0],
      [119_000, 138_500, 0],
    ]);
    // The recording's own length and the live speakers' names stay.
    expect(meta.durationMs).toBe(300_000);
    expect(meta.speakerNames).toEqual({ "mix:1": "Ann" });
    expect(h.pushToCloud).toHaveBeenCalledWith("b");
    expect(pendingBackfills()).toEqual([]);
  });

  it("holes at the start, middle and end are sent as one slice of three ranges", async () => {
    save("c", [line("l1", 8_000, 50_000), line("l2", 60_000, 100_000)], 120_000);
    h.extractAudioRanges.mockResolvedValue({ path: "/tmp/part-2.ogg", pieces: [] });
    h.transcribeRecording.mockResolvedValue({ durationMs: 0, segments: [] });
    await run("c");
    expect(h.extractAudioRanges).toHaveBeenCalledWith({
      path: "/rec/c.ogg",
      ranges: [
        [0, 9_500],
        [48_500, 61_500],
        [98_500, 120_000],
      ],
    });
    // Nothing heard in the gaps: the live transcript is kept as it is.
    expect(h.saved).toEqual([]);
    expect(h.discardUploadParts).toHaveBeenCalledWith({ paths: ["/tmp/part-2.ogg"] });
  });

  it("no live transcript: the whole file goes to STT and replaces the transcript", async () => {
    save("d", [], 90_000);
    h.transcribeRecording.mockResolvedValue({ durationMs: 90_000, segments: [line("w1", 1_000, 80_000, { text: "whole" })] });
    await run("d");
    expect(h.extractAudioRanges).not.toHaveBeenCalled();
    expect(h.transcribeRecording.mock.calls[0][1]).toBe("/rec/d.ogg");
    expect((h.saved[0].meta.segments as TranscriptSegment[]).map((s) => s.text)).toEqual(["whole"]);
  });

  it("a cut that fails falls back to the whole file", async () => {
    save("e", [line("l1", 0, 50_000), line("l2", 90_000, 120_000)], 120_000);
    h.extractAudioRanges.mockRejectedValue(new Error("decode failed"));
    h.transcribeRecording.mockResolvedValue({
      durationMs: 120_000,
      segments: [line("w1", 0, 50_000, { text: "one" }), line("w2", 50_000, 120_000, { text: "two" })],
    });
    await run("e");
    expect(h.extractAudioRanges).toHaveBeenCalledTimes(1);
    expect(h.transcribeRecording.mock.calls[0][1]).toBe("/rec/e.ogg");
    expect((h.saved[0].meta.segments as TranscriptSegment[]).map((s) => s.text)).toEqual(["one", "two"]);
  });

  it("a silent hole: its level is measured, nothing is cut or sent, and the queue drains", async () => {
    const live = [line("l1", 0, 50_000), line("l2", 50_500, 100_000), line("l3", 140_000, 220_000), line("l4", 220_300, 300_000)];
    save("f", live, 300_000);
    h.measureAudioLevels.mockResolvedValue([frames([[-22, 1_500], [-100, 40_000], [-22, 1_500]])]);
    await run("f");
    expect(h.measureAudioLevels).toHaveBeenCalledWith({ path: "/rec/f.ogg", ranges: [[98_500, 141_500]] });
    expect(h.extractAudioRanges).not.toHaveBeenCalled();
    expect(h.transcribeRecording).not.toHaveBeenCalled();
    expect(h.saved).toEqual([]);
    expect(pendingBackfills()).toEqual([]);
  });

  it("a partly silent hole: only its speech, padded, is cut", async () => {
    const live = [line("l1", 0, 50_000), line("l2", 50_500, 100_000), line("l3", 140_000, 220_000), line("l4", 220_300, 300_000)];
    save("g", live, 300_000);
    // 100–110 s talk the live transcript missed, then 30 s of -62 dBFS room tone.
    h.measureAudioLevels.mockResolvedValue([frames([[-22, 1_500], [-25, 10_000], [-62, 30_000], [-22, 1_500]])]);
    h.extractAudioRanges.mockResolvedValue({ path: "/tmp/part-3.ogg", pieces: [] });
    h.transcribeRecording.mockResolvedValue({ durationMs: 0, segments: [] });
    await run("g");
    expect(h.extractAudioRanges).toHaveBeenCalledWith({ path: "/rec/g.ogg", ranges: [[98_500, 111_500]] });
  });

  it("levels that cannot be read: the planned ranges are sent unchanged, with a warning", async () => {
    save("h", [line("l1", 8_000, 50_000), line("l2", 60_000, 100_000)], 120_000);
    h.measureAudioLevels.mockRejectedValue(new Error("decode failed"));
    h.extractAudioRanges.mockResolvedValue({ path: "/tmp/part-4.ogg", pieces: [] });
    h.transcribeRecording.mockResolvedValue({ durationMs: 0, segments: [] });
    await run("h");
    expect(h.extractAudioRanges).toHaveBeenCalledWith({
      path: "/rec/h.ogg",
      ranges: [
        [0, 9_500],
        [48_500, 61_500],
        [98_500, 120_000],
      ],
    });
    expect(h.log.warn).toHaveBeenCalledWith(
      "backfill: could not measure the gaps' audio level, sending them whole",
      expect.objectContaining({ id: "h" }),
    );
  });

  it("no live transcript: no level is measured, the whole file goes as before", async () => {
    save("i", [], 60_000);
    h.transcribeRecording.mockResolvedValue({ durationMs: 60_000, segments: [] });
    await run("i");
    expect(h.measureAudioLevels).not.toHaveBeenCalled();
    expect(h.transcribeRecording.mock.calls[0][1]).toBe("/rec/i.ogg");
  });
});
