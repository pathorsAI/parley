import { beforeEach, describe, expect, it, vi } from "vitest";

// A draft is only closed by a saved recording: starting a meeting from it
// leaves it on the list, and a meeting that never produces a recording
// (cancelled, backed out of) leaves it there for good.
const storage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return storage;
});

import { useLiveStore, useStore } from "../store";
import { applyRpcCommand } from "../sessionCommands";
import { backOutOfStart, beginLiveSession, cancelLiveSession } from "./liveSession";
import { closeRecordedDraft, usedDraft } from "./usedDrafts";

const INITIAL = useStore.getState();
const INITIAL_LIVE = useLiveStore.getState();

async function draftedMeeting(): Promise<string> {
  const made = (await applyRpcCommand("create_meeting_draft", {
    title: "Renewal",
    startAt: "2026-11-27T14:00:00+08:00",
    context: "Attendees: Ann (Acme)",
    agenda: ["Did you make it to Hokkaido?", "Confirm volume"],
  })) as { id: string };
  return made.id;
}

function startFrom(id: string): void {
  expect(useStore.getState().takeDraft(id)).toBe(true);
  beginLiveSession();
}

const draftIds = () => useStore.getState().drafts.map((d) => d.id);

beforeEach(() => {
  storage.clear();
  useStore.setState(INITIAL, true);
  useLiveStore.setState(INITIAL_LIVE, true);
});

describe("a draft a meeting is started from", () => {
  it("stays on the list while the meeting records, and the meeting carries its preparation", async () => {
    const id = await draftedMeeting();
    startFrom(id);
    expect(draftIds()).toEqual([id]);
    const live = useLiveStore.getState();
    expect(live.meetingStatus).toBe("recording");
    expect(live.meetingDraftId).toBe(id);
    // Live suggestions start on for a meeting from a draft.
    expect(live.meetingLiveSuggest).toBe(true);
    expect(live.meetingTitle).toBe("Renewal");
    expect(live.todos.map((t) => t.text)).toEqual(["Did you make it to Hokkaido?", "Confirm volume"]);
    // Still editable over MCP while the meeting runs.
    await expect(applyRpcCommand("update_meeting_draft", { id, title: "Renewal 2" })).resolves.toMatchObject({ id });
  });

  it("is still there after the meeting is cancelled, and the draft sheet is not left holding a copy", async () => {
    const id = await draftedMeeting();
    startFrom(id);
    cancelLiveSession();
    expect(draftIds()).toEqual([id]);
    expect(useStore.getState().meetingTitle).toBe("");
    expect(useStore.getState().todos).toEqual([]);
    // And can be started again.
    startFrom(id);
    expect(useLiveStore.getState().meetingStatus).toBe("recording");
  });

  it("is still there after a start that failed", async () => {
    const id = await draftedMeeting();
    startFrom(id);
    backOutOfStart();
    expect(draftIds()).toEqual([id]);
  });

  it("is closed once its recording is saved, and an update then says which recording it became", async () => {
    const id = await draftedMeeting();
    startFrom(id);
    closeRecordedDraft(id, "rec-1");
    expect(draftIds()).toEqual([]);
    expect(usedDraft(id)).toMatchObject({ recordingId: "rec-1" });
    const error = await applyRpcCommand("update_meeting_draft", { id, title: "x" }).catch((e: Error) => e.message);
    expect(error).toContain("its meeting was recorded and saved");
    expect(error).toContain("recording rec-1");
  });

  it("a meeting not started from a draft closes nothing, and returns its prep when cancelled", async () => {
    const id = await draftedMeeting();
    useStore.getState().setMeetingTitle("Ad hoc");
    beginLiveSession();
    expect(useLiveStore.getState().meetingDraftId).toBeNull();
    // No draft, nothing to suggest from: no live suggestions.
    expect(useLiveStore.getState().meetingLiveSuggest).toBe(false);
    cancelLiveSession();
    expect(useStore.getState().meetingTitle).toBe("Ad hoc");
    expect(draftIds()).toEqual([id]);
  });
});

describe("an id that names no draft", () => {
  it("says what may have happened to it", async () => {
    await expect(applyRpcCommand("update_meeting_draft", { id: "nope", title: "x" })).rejects.toThrow(
      "no meeting draft with id nope",
    );
  });
});
