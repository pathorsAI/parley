import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Timing contract of the two store → file mirrors: session.json (600 ms after
// the last change to a mirrored field, at most 1.5 s after the first pending
// one, seeded at start, a pending write dropped on teardown) and
// templates.json (400 ms after the to-do templates change, never echoing a load
// from the file back, a pending save still landing after teardown).

vi.mock("./log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));
vi.mock("./platform", async (orig) => ({
  ...(await orig<typeof import("./platform")>()),
  isTauri: () => true,
}));

const files = vi.hoisted(() => ({ templates: "" }));
const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (cmd: string, _args?: unknown) => (cmd === "read_templates" ? files.templates : undefined)),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const focus = new Map<string, () => void>();
(globalThis as unknown as { window: unknown }).window = {
  addEventListener: (n: string, f: () => void) => { focus.set(n, f); },
  removeEventListener: (n: string) => { focus.delete(n); },
};

import { useLiveStore, useStore } from "./store";
import { initSessionSync } from "./sessionSync";
import { initTemplatesSync } from "./templatesSync";

const INITIAL = useStore.getInitialState();
const callsOf = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd);

beforeEach(() => {
  useStore.setState(INITIAL, true);
  invoke.mockClear();
  focus.clear();
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});
afterEach(() => vi.useRealTimers());

describe("session.json mirror", () => {
  it("seeds once, then writes 600 ms after the last change", async () => {
    const stop = initSessionSync();
    await vi.advanceTimersByTimeAsync(599);
    expect(callsOf("write_session")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(callsOf("write_session")).toHaveLength(1);

    useStore.getState().addTodo("a");
    await vi.advanceTimersByTimeAsync(300);
    useStore.getState().setSpeakerName("mic:1", "Ann");
    await vi.advanceTimersByTimeAsync(599);
    expect(callsOf("write_session")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(callsOf("write_session")).toHaveLength(2);
    // The snapshot is read when the write fires.
    const json = JSON.parse((callsOf("write_session")[1][1] as { json: string }).json);
    expect(json.updatedAt).toBe(1_000 + 600 + 300 + 600);
    stop();
  });

  it("ignores changes to fields the snapshot does not read", async () => {
    const stop = initSessionSync();
    await vi.advanceTimersByTimeAsync(600);
    expect(callsOf("write_session")).toHaveLength(1);
    // Playhead ticks during a replay, prosody during a recording, unrelated prep.
    for (let i = 1; i <= 20; i++) {
      useStore.getState().setReplayPlayhead(i * 200);
      useLiveStore.setState({ prosody: null });
      useStore.getState().setMeetingContext(`c${i}`);
      await vi.advanceTimersByTimeAsync(150);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsOf("write_session")).toHaveLength(1);
    stop();
  });

  it("still writes within 1.5 s while mirrored fields keep changing", async () => {
    const stop = initSessionSync();
    await vi.advanceTimersByTimeAsync(600);
    expect(callsOf("write_session")).toHaveLength(1);
    // A transcript-like stream: a change every 150 ms never goes quiet for 600 ms.
    for (let i = 0; i < 10; i++) {
      useLiveStore.getState().addTodo(`t${i}`);
      await vi.advanceTimersByTimeAsync(150);
    }
    expect(callsOf("write_session")).toHaveLength(2);
    stop();
  });

  it("teardown drops a pending write and stops listening", async () => {
    const stop = initSessionSync();
    stop();
    useStore.getState().addTodo("late");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("write_session")).toHaveLength(0);
  });
});

describe("templates.json mirror", () => {
  it("loads from the file without echoing, then saves 400 ms after a template edit", async () => {
    files.templates = JSON.stringify({ todoTemplates: [] });
    const stop = initTemplatesSync();
    await vi.advanceTimersByTimeAsync(0);
    // The load writes the reconciled set back once, directly — not via the debounce.
    expect(callsOf("write_templates")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsOf("write_templates")).toHaveLength(1);

    // Unrelated changes never save.
    useStore.getState().setMeetingContext("x");
    useStore.getState().updateSettings({ userName: "n" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsOf("write_templates")).toHaveLength(1);

    const s = useStore.getState().settings;
    useStore.getState().updateSettings({ todoTemplates: [...s.todoTemplates] });
    await vi.advanceTimersByTimeAsync(200);
    useStore.getState().updateSettings({ todoTemplates: [...s.todoTemplates] });
    await vi.advanceTimersByTimeAsync(399);
    expect(callsOf("write_templates")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(callsOf("write_templates")).toHaveLength(2);
    stop();
    expect(focus.has("focus")).toBe(false);
  });

  it("a save pending at teardown still lands", async () => {
    files.templates = "";
    const stop = initTemplatesSync();
    await vi.advanceTimersByTimeAsync(0);
    const before = callsOf("write_templates").length;
    const s = useStore.getState().settings;
    useStore.getState().updateSettings({ todoTemplates: [...s.todoTemplates] });
    stop();
    await vi.advanceTimersByTimeAsync(400);
    expect(callsOf("write_templates")).toHaveLength(before + 1);
  });

  // Evaluation templates were retired: a file from an older version still
  // carrying them loads its to-do templates as before, and the leftover key is
  // neither read into settings nor written back.
  it("ignores a leftover evalTemplates array and drops it on the next write", async () => {
    const custom = { id: "todo-custom", name: "Mine", items: ["a", "b"] };
    files.templates = JSON.stringify({
      evalTemplates: [{ id: "tpl-sales", name: "Sales", builtin: true, evals: [] }],
      todoTemplates: [custom],
    });
    const evaluationsBefore = useStore.getState().settings.evaluations;
    const stop = initTemplatesSync();
    await vi.advanceTimersByTimeAsync(0);

    const settings = useStore.getState().settings;
    expect(settings.todoTemplates).toContainEqual(custom);
    expect(settings).not.toHaveProperty("evalTemplates");
    expect(settings.evaluations).toBe(evaluationsBefore);

    const written = JSON.parse((callsOf("write_templates")[0][1] as { json: string }).json);
    expect(Object.keys(written)).toEqual(["todoTemplates"]);
    expect(written.todoTemplates).toContainEqual(custom);
    stop();
  });

  it("focus reloads from the file", async () => {
    files.templates = JSON.stringify({ todoTemplates: [] });
    const stop = initTemplatesSync();
    await vi.advanceTimersByTimeAsync(0);
    focus.get("focus")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(callsOf("read_templates")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsOf("write_templates")).toHaveLength(2);
    stop();
  });
});
