import { describe, expect, it, vi } from "vitest";

const ready = vi.hoisted(() => ({ deep: true }));
vi.mock("../ai/settings", () => ({
  hasProviderKey: (_settings: unknown, workload: string) => workload === "deep" && ready.deep,
}));

import type { Settings } from "../types";
import { uploadAnalysisGate } from "./uploadGate";

/** Only the switch matters here; provider readiness comes from the mock above. */
const settings = (autoStudyAnalysis: boolean) => ({ autoStudyAnalysis }) as Settings;

// The rule both import doors share — the wizard's Confirm and the MCP import.
describe("uploadAnalysisGate", () => {
  it("analyzes when the deep lane is ready and auto-analysis is on", () => {
    ready.deep = true;
    expect(uploadAnalysisGate(settings(true))).toBe("analyze");
  });

  it("keeps the import transcript-only without a deep-lane provider, whatever the switch says", () => {
    ready.deep = false;
    expect(uploadAnalysisGate(settings(true))).toBe("no-key");
    expect(uploadAnalysisGate(settings(false))).toBe("no-key");
  });

  it("leaves the import unanalyzed for an external AI when auto-analysis is off", () => {
    ready.deep = true;
    expect(uploadAnalysisGate(settings(false))).toBe("auto-off");
  });
});
