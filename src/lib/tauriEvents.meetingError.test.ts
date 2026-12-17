import { beforeEach, describe, expect, it, vi } from "vitest";

// A meeting's `meeting://error`: the cloud's "update required" refusal of the
// STT handshake opens the update dialog instead of the error toast, and does
// not stop the meeting (the backend keeps recording). Any other final code
// still stops it and toasts.

const m = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  stopBackendMeeting: vi.fn(async () => undefined),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
vi.mock("./ipc/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ipc/events")>()),
  listenIfTauri: async (name: string, handler: (e: { payload: unknown }) => void) => {
    m.handlers.set(name, handler);
    return () => {};
  },
}));
vi.mock("./meeting/controls", () => ({ stopBackendMeeting: m.stopBackendMeeting }));
vi.mock("sonner", () => ({ toast: m.toast }));
vi.mock("./log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));

import { listenForMeetingError } from "./tauriEvents";
import { MEETING_ERROR_EVENT } from "./ipc/events";
import { useLiveStore } from "./store";
import { useUpdateRequired } from "./cloud/updateRequired";

function emit(code: string) {
  m.handlers.get(MEETING_ERROR_EVENT)?.({ payload: { source: "mix", code, message: "connect failed: HTTP 426" } });
}

beforeEach(async () => {
  m.handlers.clear();
  m.stopBackendMeeting.mockClear();
  m.toast.error.mockClear();
  useUpdateRequired.setState({ required: false, dismissed: false });
  useLiveStore.setState({ meetingStatus: "recording" });
  await listenForMeetingError();
});

describe("meeting://error", () => {
  it("update-required raises the update flag and leaves the meeting recording, with no toast", () => {
    emit("update-required");
    expect(useUpdateRequired.getState().required).toBe(true);
    expect(useLiveStore.getState().meetingStatus).toBe("recording");
    expect(m.stopBackendMeeting).not.toHaveBeenCalled();
    expect(m.toast.error).not.toHaveBeenCalled();
  });

  it("a 403 app refusal keeps its old behaviour: stop and the generic toast", () => {
    emit("refused");
    expect(useUpdateRequired.getState().required).toBe(false);
    expect(m.stopBackendMeeting).toHaveBeenCalled();
    expect(m.toast.error).toHaveBeenCalled();
  });
});
