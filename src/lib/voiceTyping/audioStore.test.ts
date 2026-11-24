import { describe, expect, it, vi } from "vitest";

vi.mock("../ipc/commands", () => ({}));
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
