import { beforeEach, describe, expect, it, vi } from "vitest";

// Logging is a side channel here (and its Tauri-less path touches `window`).
vi.mock("../log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));

// The analysis gate has its own test (analysis/uploadGate.test.ts); here it is a
// switch, so each case can pick the branch it exercises.
const gate = vi.hoisted(() => ({ value: "analyze" as "analyze" | "no-key" | "auto-off" }));
vi.mock("../analysis/uploadGate", () => ({ uploadAnalysisGate: () => gate.value }));

import { useStore } from "../store";
import type { Settings } from "../types";
import type { AudioProbe } from "../ipc/commands";
import type { IngestOptions } from "./ingest";
import { translate } from "../../i18n/messages";
import { seg, replaySession } from "../test/fixtures";
import {
  defaultCreatedAt,
  importRecording,
  parseCreatedAt,
  parseImportRecordingArgs,
  recordingPathError,
  type ImportRecordingDeps,
  type RecordingImportRequest,
  type RecordingImportStage,
} from "./importRecording";

const base = useStore.getState().settings;
/** A BYOK provider with a key: passes the upload STT gate without a cloud session. */
const READY: Settings = { ...base, transcriptionProvider: "soniox", sonioxApiKey: "test-key", language: "en" };

const PATH = "/recordings/Pricing call.mp4";

function request(over: Partial<RecordingImportRequest> = {}): RecordingImportRequest {
  return { path: PATH, title: null, createdAt: null, folderId: null, folderName: null, speakerCount: null, ...over };
}

const PROBE: AudioProbe = { durationMs: 3_600_000, compressible: true, bytes: 1_000, modifiedMs: 1_700_000_000_000 };

function deps(over: Partial<ImportRecordingDeps> = {}): ImportRecordingDeps {
  const segments = [
    seg({ id: "a", speaker: 1, text: "Hello", startMs: 0, endMs: 1000 }),
    seg({ id: "b", speaker: 1, text: "Hi there", startMs: 1000, endMs: 2000 }),
  ];
  return {
    settings: () => READY,
    probe: vi.fn(async () => PROBE),
    transcribe: vi.fn(async (_s: Settings, path: string, opts: IngestOptions) => {
      opts.onProgress?.({ stage: "decoding" });
      opts.onProgress?.({ stage: "uploading" });
      opts.onProgress?.({ stage: "transcribing" });
      return replaySession(segments, { audioPath: path, durationMs: 3_599_000, speechRateHz: 4.2 });
    }),
    clusterVoices: vi.fn(async () => ({ idToSpeaker: new Map([["a", 1], ["b", 2]]), total: 2, speakers: 2 })),
    restoredSpeakerNames: vi.fn(async () => ({ "them-2": "Alice" })),
    save: vi.fn(async () => "entry-1"),
    analyze: vi.fn(async () => ({ analyzed: true, brief: true, meetingKind: "sales" as const, error: null })),
    ...over,
  };
}

async function messageOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

beforeEach(() => {
  gate.value = "analyze";
  useStore.setState({ cloudAuth: null });
});

describe("recordingPathError", () => {
  it("accepts every audio and video extension the picker offers, any case", () => {
    for (const p of ["/a/call.mp4", "/a/call.webm", "/a/call.M4A", "/a/call.wav", "/a/call.opus"]) {
      expect(recordingPathError(p)).toBeNull();
    }
    expect(recordingPathError(String.raw`C:\Users\me\call.mp3`)).toBeNull();
    expect(recordingPathError(String.raw`\\nas\share\call.mp3`)).toBeNull();
  });

  it("points a .txt at import_transcript", () => {
    expect(recordingPathError("/a/notes.txt")).toMatch(/import_transcript/);
  });

  it("names the extension it refuses and lists what it takes", () => {
    const msg = recordingPathError("/a/slides.pdf");
    expect(msg).toMatch(/unsupported file type "\.pdf"/);
    expect(msg).toMatch(/mp3, m4a, wav/);
    expect(msg).toMatch(/mp4/);
    expect(recordingPathError("/a/README")).toMatch(/no extension/);
  });

  it("needs a non-empty absolute path", () => {
    expect(recordingPathError("")).toBe("path is required");
    expect(recordingPathError("call.mp4")).toMatch(/absolute/);
    expect(recordingPathError("./call.mp4")).toMatch(/absolute/);
  });
});

describe("parseCreatedAt", () => {
  it("reads ISO 8601 and epoch ms (number or digits)", () => {
    expect(parseCreatedAt("2026-12-01T10:00:00+08:00")).toBe(Date.parse("2026-12-01T10:00:00+08:00"));
    expect(parseCreatedAt(1_764_554_400_000)).toBe(1_764_554_400_000);
    expect(parseCreatedAt("1764554400000")).toBe(1_764_554_400_000);
  });

  it("treats absent as null and refuses nonsense", () => {
    expect(parseCreatedAt(undefined)).toBeNull();
    expect(parseCreatedAt(null)).toBeNull();
    expect(parseCreatedAt("")).toBeNull();
    expect(() => parseCreatedAt("last tuesday")).toThrow(/ISO 8601/);
    expect(() => parseCreatedAt(-1)).toThrow(/non-negative/);
    expect(() => parseCreatedAt({})).toThrow(/ISO 8601/);
  });
});

describe("parseImportRecordingArgs", () => {
  it("validates and normalizes every field", () => {
    expect(
      parseImportRecordingArgs({
        path: ` ${PATH} `,
        title: "  Renewal ",
        createdAt: "2026-12-01T10:00:00Z",
        folderId: "f1",
        speakerCount: 3,
        wait: false,
      }),
    ).toEqual({
      path: PATH,
      title: "Renewal",
      createdAt: Date.parse("2026-12-01T10:00:00Z"),
      folderId: "f1",
      folderName: null,
      speakerCount: 3,
    });
    expect(parseImportRecordingArgs({ path: PATH, folder: " Clients ", title: " " })).toMatchObject({
      folderName: "Clients",
      title: null,
    });
  });

  it("fails on the first bad argument, path first", () => {
    expect(() => parseImportRecordingArgs({})).toThrow("path is required");
    expect(() => parseImportRecordingArgs({ path: "/a/notes.txt" })).toThrow(/import_transcript/);
    expect(() => parseImportRecordingArgs({ path: PATH, speakerCount: 0 })).toThrow(/speakerCount/);
    expect(() => parseImportRecordingArgs({ path: PATH, speakerCount: 2.5 })).toThrow(/speakerCount/);
    expect(() => parseImportRecordingArgs({ path: PATH, speakerCount: "3" })).toThrow(/speakerCount/);
    expect(() => parseImportRecordingArgs({ path: PATH, title: 5 })).toThrow("title must be a string");
  });
});

describe("defaultCreatedAt", () => {
  it("prefers the caller, then a date in the file name, then mtime, then now", () => {
    expect(defaultCreatedAt({ path: PATH, createdAt: 5 }, 9, 1)).toBe(5);
    expect(defaultCreatedAt({ path: "/a/2026-11-03 call.mp4", createdAt: null }, 9, 1)).toBe(
      new Date(2026, 10, 3, 12).getTime(),
    );
    expect(defaultCreatedAt({ path: PATH, createdAt: null }, 9, 1)).toBe(9);
    expect(defaultCreatedAt({ path: PATH, createdAt: null }, null, 1)).toBe(1);
  });
});

describe("importRecording", () => {
  it("transcribes, voice-diarizes, saves and analyzes — reporting every stage", async () => {
    const d = deps();
    const stages: RecordingImportStage[] = [];
    const result = await importRecording(request({ speakerCount: 2 }), "f1", d, (s) => stages.push(s));

    expect(stages).toEqual(["decoding", "uploading", "transcribing", "diarizing", "saving", "analyzing"]);
    expect(d.clusterVoices).toHaveBeenCalledWith(expect.objectContaining({ audioPath: PATH, numSpeakers: 2 }));
    expect(d.save).toHaveBeenCalledWith({
      title: "Pricing call",
      audioPath: PATH,
      segments: [
        expect.objectContaining({ id: "a", speaker: 1 }),
        expect.objectContaining({ id: "b", speaker: 2 }),
      ],
      speakerNames: { "them-2": "Alice" },
      durationMs: 3_599_000,
      createdAt: PROBE.modifiedMs,
      speechRateHz: 4.2,
      folderId: "f1",
      // Titled from the file name: the filing pass may still name it.
      named: false,
    });
    expect(d.analyze).toHaveBeenCalledWith("entry-1");
    expect(result).toEqual({
      id: "entry-1",
      title: "Pricing call",
      createdAt: PROBE.modifiedMs,
      durationMs: 3_599_000,
      folderId: "f1",
      analyzed: true,
      brief: true,
      analysisSkipped: null,
      analysisError: null,
      speakers: 2,
      warnings: [],
    });
  });

  it("keeps an explicit title and date, and auto-detects the speaker count by default", async () => {
    const d = deps();
    const out = await importRecording(request({ title: "Renewal", createdAt: 42 }), null, d);
    expect(out).toMatchObject({ title: "Renewal", createdAt: 42, folderId: null });
    expect(d.save).toHaveBeenCalledWith(expect.objectContaining({ title: "Renewal", named: true }));
    expect(d.clusterVoices).toHaveBeenCalledWith(expect.objectContaining({ numSpeakers: null }));
  });

  it("keeps the provider's speakers when voice diarization fails, and says so", async () => {
    const d = deps({ clusterVoices: vi.fn(async () => Promise.reject(new Error("model missing"))) });
    const out = await importRecording(request(), null, d);
    expect(out.warnings).toEqual([expect.stringContaining("model missing")]);
    expect(out.speakers).toBe(1);
    expect(d.save).toHaveBeenCalledWith(expect.objectContaining({ speakerNames: {} }));
  });

  it("refuses without a transcription credential before touching the file, with the UI's message", async () => {
    const d = deps({ settings: () => ({ ...READY, sonioxApiKey: "" }) });
    expect(await messageOf(importRecording(request(), null, d))).toBe(translate("en", "ingest.error.noSttKey"));
    expect(d.probe).not.toHaveBeenCalled();
  });

  it("says when the file is missing", async () => {
    const d = deps({ probe: vi.fn(async () => Promise.reject(new Error("stat /x: No such file"))) });
    expect(await messageOf(importRecording(request(), null, d))).toMatch(/does not exist or is not readable/);
    expect(d.transcribe).not.toHaveBeenCalled();
  });

  it("refuses a recording too long for one hosted upload instead of splitting it unasked", async () => {
    useStore.setState({
      cloudAuth: { token: "sess_1", user: { id: "u1", name: "T", email: "t@example.com" }, activeOrganizationId: null },
    });
    const d = deps({
      settings: () => ({ ...READY, transcriptionProvider: "parley" }),
      probe: vi.fn(async () => ({ ...PROBE, durationMs: 7 * 3_600_000 })),
    });
    const msg = await messageOf(importRecording(request(), null, d));
    expect(msg).toMatch(/split it into parts/);
    expect(d.transcribe).not.toHaveBeenCalled();
  });

  it("saves nothing when the transcript has no speech", async () => {
    const d = deps({
      transcribe: vi.fn(async () => replaySession([seg({ text: "  " })])),
    });
    expect(await messageOf(importRecording(request(), null, d))).toMatch(/without any speech/);
    expect(d.save).not.toHaveBeenCalled();
  });

  it("follows the wizard's analysis gate: auto-analysis off saves the import unanalyzed", async () => {
    gate.value = "auto-off";
    const d = deps();
    const stages: RecordingImportStage[] = [];
    const out = await importRecording(request(), null, d, (s) => stages.push(s));
    expect(out).toMatchObject({ analyzed: false, brief: false, analysisSkipped: "auto-off" });
    expect(stages).not.toContain("analyzing");
    expect(d.analyze).not.toHaveBeenCalled();
  });

  it("reports an analysis failure without losing the saved recording", async () => {
    const d = deps({
      analyze: vi.fn(async () => ({ analyzed: false, brief: false, meetingKind: null, error: "rate limited" })),
    });
    const out = await importRecording(request(), null, d);
    expect(out).toMatchObject({ id: "entry-1", analyzed: false, analysisError: "rate limited" });
  });
});
