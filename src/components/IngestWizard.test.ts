// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));
vi.mock("../lib/ipc/commands", () => ({
  probeUploadAudio: vi.fn(async () => ({ durationMs: 60_000, compressible: true, bytes: 1_000 })),
}));
vi.mock("../lib/ipc/events", async (original) => ({
  ...(await original<typeof import("../lib/ipc/events")>()),
  listenEvent: vi.fn(async () => () => {}),
}));

import { useStore } from "../lib/store";
import { IngestWizard } from "./IngestWizard";

// The wizard sits mounted and closed in App, then opens. A hook called only
// once it is open throws there and takes the whole window down with it, which
// a render of the already-open wizard would never show.
describe("IngestWizard", () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(createElement(IngestWizard)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useStore.getState().closeIngestWizard();
    vi.unstubAllGlobals();
  });

  it("opens, closes and reopens on a picked file", async () => {
    expect(host.innerHTML).toBe("");
    for (const path of ["/a/call.m4a", "/a/meeting.mov"]) {
      await act(async () => useStore.getState().openIngestWizard(path));
      expect(host.querySelectorAll("button").length).toBeGreaterThan(0);
      await act(async () => useStore.getState().closeIngestWizard());
      expect(host.innerHTML).toBe("");
    }
  });
});
