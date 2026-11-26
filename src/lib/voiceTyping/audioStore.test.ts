import { describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({
  voiceAudioList: vi.fn(async () => [] as unknown[]),
  voiceAudioDelete: vi.fn(async (_a: { ids: string[] }) => [] as string[]),
  voiceAudioRepair: vi.fn(async () => 5000),
  voiceAudioSweep: vi.fn(async () => 0),
}));
const historyMock = vi.hoisted(() => ({ entries: [] as unknown[], appended: [] as unknown[] }));
vi.mock("../ipc/commands", () => ipcMock);
vi.mock("./history", async (importActual) => ({
  ...(await importActual<typeof import("./history")>()),
  listVoiceEntries: async () => historyMock.entries,
  appendVoiceEntry: async (...args: unknown[]) => {
    historyMock.appended.push(args);
    return { kind: "written", id: "x" };
  },
}));
vi.mock("../usage/log", () => ({ recordUsage: vi.fn() }));
vi.mock("../log", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./polish", () => ({ polishTranscriptOutcome: vi.fn() }));
vi.mock("../dictionary", () => ({
  applyReplacements: (s: string) => s,
  profileTerms: () => [],
  vocabularyTerms: () => [],
  recognitionTerms: () => [],
}));

import {
  maintainRecordings,
  dictationAudioFileName,
  KEEP_PENDING_MS,
  KEEP_RECENT_COUNT,
  KEEP_RECENT_MS,
  ORPHAN_GRACE_MS,
  findOrphans,
  joinSegments,
  recordingsToPrune,
} from "./audioStore";
import type { VoiceEntry } from "./history";

const NOW = 1_000_000_000_000;
const rec = (id: string, ageMs: number) => ({
  id,
  path: `/a/${id}.ogg`,
  startedAtMs: NOW - ageMs,
  bytes: 100,
});
const line = (audioId: string, outcome?: VoiceEntry["outcome"]): VoiceEntry => ({
  id: `line-${audioId}`,
  text: "x",
  ts: NOW,
  audioId,
  ...(outcome ? { outcome } : {}),
});

describe("joinSegments", () => {
  it("lets CJK runs touch and spaces Latin ones", () => {
    expect(joinSegments(["今天", "先這樣"])).toBe("今天先這樣");
    expect(joinSegments(["hello", "world"])).toBe("hello world");
    expect(joinSegments(["我用 GitHub", "commit"])).toBe("我用 GitHub commit");
    expect(joinSegments([" ", "好", ""])).toBe("好");
  });
});

describe("recordingsToPrune", () => {
  it("keeps the newest ordinary recordings and drops the rest", () => {
    const audio = Array.from({ length: KEEP_RECENT_COUNT + 2 }, (_, i) => rec(`r${i}`, i * 1000));
    const entries = audio.map((a) => line(a.id));
    expect(recordingsToPrune(audio, entries, NOW).sort()).toEqual(
      [`r${KEEP_RECENT_COUNT}`, `r${KEEP_RECENT_COUNT + 1}`].sort(),
    );
  });

  it("drops an ordinary recording past its age, keeps a pending one longer", () => {
    const audio = [rec("old", KEEP_RECENT_MS + 1), rec("pending", KEEP_RECENT_MS + 1)];
    const entries = [line("old"), line("pending", "failed")];
    expect(recordingsToPrune(audio, entries, NOW)).toEqual(["old"]);
    const stale = [rec("pending", KEEP_PENDING_MS + 1)];
    expect(recordingsToPrune(stale, [line("pending", "unsent")], NOW)).toEqual(["pending"]);
  });

  it("never deletes an orphan: that is the recovery's to claim", () => {
    expect(recordingsToPrune([rec("orphan", KEEP_PENDING_MS * 2)], [], NOW)).toEqual([]);
  });
});

describe("findOrphans", () => {
  it("names unreferenced recordings past the grace that are not in flight", () => {
    const audio = [
      rec("referenced", ORPHAN_GRACE_MS * 2),
      rec("young", 1000),
      rec("flying", ORPHAN_GRACE_MS * 2),
      rec("orphan", ORPHAN_GRACE_MS * 2),
    ];
    const ids = findOrphans(audio, [line("referenced")], new Set(["flying"]), NOW).map((a) => a.id);
    expect(ids).toEqual(["orphan"]);
  });
});

describe("dictationAudioFileName", () => {
  it("names the file after when it was said, in local time", () => {
    const ts = new Date(2026, 10, 5, 9, 7).getTime();
    expect(dictationAudioFileName(ts)).toBe("dictation-2026-11-05-0907.ogg");
  });
});

describe("retention", () => {
  const HOUR = 60 * 60 * 1000;
  it("keeps delivered recordings for the chosen time, and none with off", () => {
    const audio = [rec("fresh", HOUR), rec("day-old", 25 * HOUR)];
    const entries = [line("fresh"), line("day-old")];
    expect(recordingsToPrune(audio, entries, NOW, "7d")).toEqual([]);
    expect(recordingsToPrune(audio, entries, NOW, "24h")).toEqual(["day-old"]);
    expect(recordingsToPrune(audio, entries, NOW, "off").sort()).toEqual(["day-old", "fresh"]);
  });

  it("never prunes a recording waiting on a retry, even with off", () => {
    expect(recordingsToPrune([rec("p", HOUR)], [line("p", "failed")], NOW, "off")).toEqual([]);
  });
});

describe("maintainRecordings and deleted recordings", () => {
  it("finishes a delete instead of resurrecting a tombstoned recording", async () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    });
    const { addTombstones, tombstones } = await import("./recordingState");
    addTombstones(["deleted"], NOW);
    ipcMock.voiceAudioList.mockResolvedValue([rec("deleted", ORPHAN_GRACE_MS * 2), rec("orphan", ORPHAN_GRACE_MS * 2)]);
    historyMock.entries = [];
    historyMock.appended = [];
    await maintainRecordings(new Set(), NOW);
    expect(ipcMock.voiceAudioSweep).toHaveBeenCalled();
    expect(ipcMock.voiceAudioDelete).toHaveBeenCalledWith({ ids: ["deleted"] });
    // Only the real orphan comes back as unfinished.
    expect(historyMock.appended).toHaveLength(1);
    expect((historyMock.appended[0] as unknown[])[4]).toMatchObject({ audioId: "orphan" });
    expect(tombstones(NOW).has("deleted")).toBe(false);
    vi.unstubAllGlobals();
  });
});
