import { describe, expect, it } from "vitest";
import { draftForExtension, findImported, importBodyToSave, meetingUrlIn } from "./bridge";
import type { HistoryEntrySummary } from "../history/types";

describe("importBodyToSave", () => {
  const body = {
    externalId: " bot_8f2c ",
    title: "Weekly sync",
    startedAt: "2026-12-09T06:00:00Z",
    durationMs: 2_712_000,
    segments: [
      { startMs: 4200, endMs: 6000, speaker: "Alex Chen", text: "Second" },
      { startMs: 0, endMs: 4200, speaker: "Jack", text: "First" },
      { startMs: 6000, endMs: 7000, speaker: "Jack", text: "  " },
      { startMs: 7000, endMs: 8000, speaker: null, text: "Unnamed" },
    ],
  };

  it("numbers named speakers on the extension's source and names them", () => {
    const save = importBodyToSave("recall-meet", body, 0, "fallback");
    expect(save.segments.map((s) => [s.source, s.speaker, s.text])).toEqual([
      ["ext:recall-meet", 2, "First"],
      ["ext:recall-meet", 1, "Second"],
      ["ext:recall-meet", 0, "Unnamed"],
    ]);
    expect(save.speakerNames).toEqual({ "ext:recall-meet-1": "Alex Chen", "ext:recall-meet-2": "Jack" });
    expect(save.createdAt).toBe(Date.parse("2026-12-09T06:00:00Z"));
    expect(save.durationMs).toBe(2_712_000);
    expect(save.externalId).toBe("bot_8f2c");
    expect(save.title).toBe("Weekly sync");
  });

  it("falls back when optional fields are missing", () => {
    const save = importBodyToSave("x", { segments: [{ startMs: 0, endMs: 900, text: "hi" }] }, 42, "fallback");
    expect(save).toMatchObject({ title: "fallback", createdAt: 42, durationMs: 900, externalId: null });
  });
});

describe("findImported", () => {
  const summary = (extensionId?: string, externalId?: string) =>
    ({ id: `${extensionId}/${externalId}`, extensionId, externalId }) as HistoryEntrySummary;
  it("matches on extension and external id together", () => {
    const list = [summary("a", "1"), summary("b", "2")];
    expect(findImported(list, "b", "2")?.id).toBe("b/2");
    expect(findImported(list, "a", "2")).toBeNull();
    expect(findImported(list, "a", null)).toBeNull();
  });
});

describe("drafts for extensions", () => {
  it("finds the call link in the notes", () => {
    expect(meetingUrlIn("Join: https://meet.google.com/abc-defg-hij thanks")).toBe("https://meet.google.com/abc-defg-hij");
    expect(meetingUrlIn("https://us02web.zoom.us/j/123456?pwd=x)")).toBe("https://us02web.zoom.us/j/123456?pwd=x");
    expect(meetingUrlIn("no link https://example.com")).toBeNull();
    expect(
      draftForExtension({ id: "d", title: "T", meetingAt: 0, meetingEndAt: null, meetingContext: "" }),
    ).toEqual({ id: "d", title: "T", startsAt: "1970-01-01T00:00:00.000Z", endsAt: null, meetingUrl: null });
  });
});
