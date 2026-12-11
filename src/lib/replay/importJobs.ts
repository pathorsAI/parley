// Import jobs for the MCP `import_recording` door. A recording import runs for
// as long as its transcription takes — minutes for a one-hour file — which is
// far past an RPC round trip, and the command poller runs queued commands one
// after another, so awaiting the import inside the RPC would stall every other
// tool behind it. Instead the RPC starts a job and answers at once with its id;
// `get_import_status` reads the job, and the MCP server polls that until the
// job settles when the caller asked to wait.
//
// Jobs run one at a time, in order (a second import queues behind the first:
// one transcription upload and one voice-clustering pass at a time), and live
// in memory only — restarting the app forgets them, which get_import_status
// reports as an unknown job.

import type { RecordingImportRequest, RecordingImportResult, RecordingImportStage } from "./importRecording";
import { redactSecrets } from "../ai/errors";
import { log } from "../log";

export type ImportJobStage = "queued" | RecordingImportStage | "saved" | "failed";

/** What get_import_status reports. Result fields appear once `stage` is "saved". */
export interface ImportJobStatus extends Partial<RecordingImportResult> {
  jobId: string;
  stage: ImportJobStage;
  path: string;
  queuedAt: number;
  updatedAt: number;
  /** Set when `stage` is "failed": why, in the words the app would show. */
  error?: string;
}

/** A validated import plus its already-resolved destination folder. */
export interface ImportJobRequest extends RecordingImportRequest {
  resolvedFolderId: string | null;
}

export type RunImport = (
  req: ImportJobRequest,
  onStage: (stage: RecordingImportStage) => void,
) => Promise<RecordingImportResult>;

/** Finished jobs kept for get_import_status before the oldest are forgotten. */
const KEEP_FINISHED = 50;

export interface ImportJobs {
  /** Queue an import; the returned status says where it stands right now. */
  start(req: ImportJobRequest): ImportJobStatus;
  /** A job's current status, or null for an unknown (or long-forgotten) id. */
  get(jobId: string): ImportJobStatus | null;
  /** Resolves once every queued job has settled (tests). */
  idle(): Promise<void>;
}

export function createImportJobs(run: RunImport, now: () => number = Date.now): ImportJobs {
  const jobs = new Map<string, ImportJobStatus>();
  let tail: Promise<void> = Promise.resolve();

  const update = (jobId: string, patch: Partial<ImportJobStatus>) => {
    const job = jobs.get(jobId);
    if (job) jobs.set(jobId, { ...job, ...patch, updatedAt: now() });
  };

  const forgetOldFinished = () => {
    const finished = [...jobs.values()].filter((j) => j.stage === "saved" || j.stage === "failed");
    for (const j of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) jobs.delete(j.jobId);
  };

  const execute = async (jobId: string, req: ImportJobRequest) => {
    try {
      const result = await run(req, (stage) => update(jobId, { stage }));
      update(jobId, { ...result, stage: "saved" });
      log.info("importJobs: saved", { jobId, id: result.id, analyzed: result.analyzed });
    } catch (e) {
      // Never let a credential ride an error string out over MCP.
      const error = redactSecrets(e instanceof Error ? e.message : String(e));
      update(jobId, { stage: "failed", error });
      log.warn("importJobs: failed", { jobId, error });
    }
    forgetOldFinished();
  };

  return {
    start(req) {
      const at = now();
      const jobId = `imp-${at.toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
      const status: ImportJobStatus = { jobId, stage: "queued", path: req.path, queuedAt: at, updatedAt: at };
      jobs.set(jobId, status);
      tail = tail.then(() => execute(jobId, req));
      return { ...status };
    },
    get(jobId) {
      const job = jobs.get(jobId);
      return job ? { ...job } : null;
    },
    idle() {
      return tail;
    },
  };
}
