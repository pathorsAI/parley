import { describe, expect, it, vi } from "vitest";

vi.mock("../log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));

import { createImportJobs, type ImportJobRequest, type RunImport } from "./importJobs";
import type { RecordingImportResult } from "./importRecording";

function req(path: string): ImportJobRequest {
  return {
    path,
    title: null,
    createdAt: null,
    folderId: null,
    folderName: null,
    speakerCount: null,
    resolvedFolderId: null,
  };
}

function result(id: string): RecordingImportResult {
  return {
    id,
    title: "Call",
    createdAt: 1,
    durationMs: 2,
    folderId: null,
    analyzed: true,
    brief: true,
    analysisSkipped: null,
    analysisError: null,
    speakers: 2,
    warnings: [],
  };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createImportJobs", () => {
  it("answers at once with a queued job, then reports stages and the saved result", async () => {
    const gate = deferred<void>();
    const run: RunImport = async (_req, onStage) => {
      onStage("transcribing");
      await gate.promise;
      onStage("analyzing");
      return result("rec-1");
    };
    let now = 100;
    const jobs = createImportJobs(run, () => now);

    const started = jobs.start(req("/recordings/call.mp4"));
    expect(started).toMatchObject({ stage: "queued", path: "/recordings/call.mp4", queuedAt: 100 });
    expect(started.jobId).toMatch(/^imp-/);

    await Promise.resolve();
    await Promise.resolve();
    expect(jobs.get(started.jobId)?.stage).toBe("transcribing");

    now = 200;
    gate.resolve();
    await jobs.idle();
    expect(jobs.get(started.jobId)).toEqual({
      ...result("rec-1"),
      jobId: started.jobId,
      stage: "saved",
      path: "/recordings/call.mp4",
      queuedAt: 100,
      updatedAt: 200,
    });
  });

  it("marks a failed job with its error, never leaking a credential", async () => {
    const jobs = createImportJobs(async () => {
      throw new Error("upload refused: Bearer abcdefghijklmnop.qrstuvwx");
    });
    const { jobId } = jobs.start(req("/recordings/call.mp4"));
    await jobs.idle();
    const job = jobs.get(jobId);
    expect(job?.stage).toBe("failed");
    expect(job?.error).toBe("upload refused: Bearer [redacted]");
    expect(job?.id).toBeUndefined();
  });

  it("runs imports one at a time, in order", async () => {
    const first = deferred<RecordingImportResult>();
    const order: string[] = [];
    const run: RunImport = async (r) => {
      order.push(r.path);
      return r.path.endsWith("a.mp4") ? first.promise : result("rec-b");
    };
    const jobs = createImportJobs(run);
    const a = jobs.start(req("/recordings/a.mp4"));
    const b = jobs.start(req("/recordings/b.mp4"));

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["/recordings/a.mp4"]);
    expect(jobs.get(b.jobId)?.stage).toBe("queued");

    first.resolve(result("rec-a"));
    await jobs.idle();
    expect(order).toEqual(["/recordings/a.mp4", "/recordings/b.mp4"]);
    expect(jobs.get(a.jobId)?.id).toBe("rec-a");
    expect(jobs.get(b.jobId)?.id).toBe("rec-b");
  });

  it("keeps going after a failure, and knows nothing of unknown ids", async () => {
    let calls = 0;
    const jobs = createImportJobs(async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return result("rec-2");
    });
    const failed = jobs.start(req("/recordings/a.mp4"));
    const ok = jobs.start(req("/recordings/b.mp4"));
    await jobs.idle();
    expect(jobs.get(failed.jobId)?.stage).toBe("failed");
    expect(jobs.get(ok.jobId)?.stage).toBe("saved");
    expect(jobs.get("imp-nope")).toBeNull();
  });

  it("hands out copies, so a caller can't rewrite a job", async () => {
    const jobs = createImportJobs(async () => result("rec-1"));
    const started = jobs.start(req("/recordings/a.mp4"));
    started.stage = "failed";
    expect(jobs.get(started.jobId)?.stage).not.toBe("failed");
    await jobs.idle();
  });
});
