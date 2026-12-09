import { describe, expect, it } from "vitest";
import type { ExtensionInfo } from "../ipc/commands";
import { actionsAt, extensionName, localized, missingRequirement } from "./store";
import { permissionLines } from "./consent";

function ext(over: Partial<ExtensionInfo> = {}): ExtensionInfo {
  return {
    id: "bot",
    name: { "zh-TW": "會議機器人", en: "Meeting bot" },
    publisher: null,
    version: "1.0.0",
    description: null,
    origin: "signed",
    enabled: true,
    scopes: [],
    events: [],
    actions: [
      { id: "join", on: "draft", label: { "zh-TW": "派機器人", en: "Send bot" } },
      { id: "push", on: "recording", label: { "zh-TW": "推送", en: "Push" } },
    ],
    source: "ext:bot",
    root: "/x",
    logPath: "/x/log",
    state: "running",
    status: null,
    lastError: null,
    ...over,
  };
}

describe("localized", () => {
  it("picks the app language and falls back to the other one", () => {
    expect(localized({ "zh-TW": "中", en: "En" }, "en")).toBe("En");
    expect(localized({ "zh-TW": "中", en: "En" }, "zh-TW")).toBe("中");
    expect(localized({ "zh-TW": "中", en: "" }, "en")).toBe("中");
    expect(localized({ en: "Only" }, "zh-TW")).toBe("Only");
  });

  it("passes plain strings through and reads nothing as empty", () => {
    expect(localized("plain", "en")).toBe("plain");
    expect(localized(null, "en")).toBe("");
    expect(localized(undefined, "zh-TW")).toBe("");
  });
});

describe("actionsAt", () => {
  it("lists the actions declared for a place", () => {
    const placed = actionsAt([ext()], "draft");
    expect(placed.map((p) => p.action.id)).toEqual(["join"]);
    expect(placed[0].extension.id).toBe("bot");
    expect(actionsAt([ext()], "live")).toEqual([]);
  });

  it("skips disabled and not-running extensions", () => {
    expect(actionsAt([ext({ enabled: false })], "draft")).toEqual([]);
    expect(actionsAt([ext({ state: "crashed" })], "draft")).toEqual([]);
    expect(actionsAt([ext({ state: "starting" })], "draft")).toEqual([]);
  });

  it("is empty before the list loads", () => {
    expect(actionsAt(null, "draft")).toEqual([]);
  });
});

describe("extensionName", () => {
  it("names a known extension and falls back to its id", () => {
    expect(extensionName([ext()], "bot", "en")).toBe("Meeting bot");
    expect(extensionName([ext()], "other", "en")).toBe("other");
  });
});

describe("permissionLines", () => {
  it("spells events:subscribe out as one line per event", () => {
    const lines = permissionLines(["events:subscribe", "live:source"], ["meeting.started", "recording.saved"]);
    expect(lines.map((l) => l.key)).toEqual([
      "extensions.event.meetingStarted",
      "extensions.event.recordingSaved",
      "extensions.scope.live",
    ]);
  });

  it("keeps unknown scopes and events visible", () => {
    const lines = permissionLines(["events:subscribe", "net:all"], ["weird.thing"]);
    expect(lines).toEqual([
      { key: "extensions.event.other", vars: { event: "weird.thing" } },
      { key: "extensions.scope.other", vars: { scope: "net:all" } },
    ]);
  });

  it("uses a general line when no events are listed", () => {
    expect(permissionLines(["events:subscribe"], [])).toEqual([{ key: "extensions.scope.events" }]);
  });
});

describe("missingRequirement", () => {
  const draft = { id: "d", title: "Sync", startsAt: null, meetingUrl: null as string | null };

  it("looks draft actions up on the draft", () => {
    const action = { on: "draft" as const, requires: ["meetingUrl"] };
    expect(missingRequirement(action, { on: "draft", draft })).toBe("meetingUrl");
    expect(missingRequirement(action, { on: "draft", draft: { ...draft, meetingUrl: " " } })).toBe("meetingUrl");
    expect(missingRequirement(action, { on: "draft", draft: { ...draft, meetingUrl: "https://meet.google.com/x" } })).toBeNull();
  });

  it("looks other actions up on the context itself", () => {
    const action = { on: "recording" as const, requires: ["recordingId"] };
    expect(missingRequirement(action, { on: "recording", recordingId: "r1" })).toBeNull();
    expect(missingRequirement(action, { on: "recording", recordingId: "" })).toBe("recordingId");
  });

  it("needs nothing without requires", () => {
    expect(missingRequirement({ on: "draft" }, { on: "draft", draft })).toBeNull();
  });
});
