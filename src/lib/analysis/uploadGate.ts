import type { Settings } from "../types";
import { hasProviderKey } from "../ai/settings";

/**
 * Whether a just-imported recording gets its first analysis now:
 *
 *  - "analyze": the deep lane is configured and auto-analysis is on;
 *  - "no-key": no deep-lane provider, so nothing can analyze it — the import
 *    is kept transcript-only;
 *  - "auto-off": the user turned auto-analysis off, so the import is saved
 *    UNANALYZED for an external AI to claim over MCP (list_recordings'
 *    `analyzed` flag).
 *
 * The one rule both import doors follow — the ingest wizard at Confirm and the
 * headless MCP import (replay/importRecording.ts) — so they can't disagree
 * about when an upload costs a model call.
 */
export type UploadAnalysisGate = "analyze" | "no-key" | "auto-off";

export function uploadAnalysisGate(settings: Settings): UploadAnalysisGate {
  if (!hasProviderKey(settings, "deep")) return "no-key";
  if (!settings.autoStudyAnalysis) return "auto-off";
  return "analyze";
}
