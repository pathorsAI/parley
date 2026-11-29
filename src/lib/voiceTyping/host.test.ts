import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESTART_DRAIN_MAX_MS } from "./transcript";

// The host's press → release → settle → deliver lifecycle, against an
// in-memory event bus standing in for Tauri and a scripted backend. Every
// timing rule is unit-tested in settle.test.ts; this is about the orderings
// between them: a re-press during a polish, a close racing the stop, a cap
// racing the release, a previous session's late events.
const mocks = vi.hoisted(() => {
  type Handler = (e: { payload: unknown }) => void;
  return {
    handlers: new Map<string, Set<Handler>>(),
    emitted: [] as { name: string; payload: unknown }[],
    invoke: vi.fn(),
    hide: vi.fn(async () => {}),
    append: vi.fn<
      (
        text: string,
        appBundleId: string | null,
        outcome?: string,
        extra?: { audioId?: string | null },
      ) => Promise<{ kind: string; id?: string }>
    >(async () => ({ kind: "written", id: "line-id" })),
    /** transcribeDictationAudio: the batch transcription of a recording.
     *  Silence by default. */
    retranscribe: vi.fn(),
    /** Recordings the host deleted. */
    deleted: [] as string[],
    /** What listVoiceEntries reads. */
    history: [] as { id: string; text: string; ts: number; outcome?: string }[],
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: {} as Record<string, unknown>,
    /** What `sttApiKey` returns for the configured provider. */
    sttKey: "token",
    polish: {
      on: false,
      run: vi.fn(),
      /** The skip gate (`polishSkipReason`); every text passes unless a test
       *  installs the real one (most tests dictate a few characters, as one
       *  clause, with polish on). */
      gate: null as ((text: string, gateText?: string) => string | null) | null,
      /** polishBlocked: Parley Cloud refused the session moments ago. */
      blocked: false,
    },
  };
});

/** Deliver `payload` to every listener of `name`, as Tauri would. */
function fire(name: string, payload: unknown): void {
  for (const h of [...(mocks.handlers.get(name) ?? [])]) h({ payload });
}

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, h: (e: { payload: unknown }) => void) => {
    const set = mocks.handlers.get(name) ?? new Set();
    set.add(h);
    mocks.handlers.set(name, set);
    return () => set.delete(h);
  },
  emit: async (name: string, payload: unknown) => {
    mocks.emitted.push({ name, payload });
    fire(name, payload);
  },
}));
vi.mock("@tauri-apps/plugin-global-shortcut", () => ({
  register: vi.fn(async () => {}),
  unregister: vi.fn(async () => {}),
}));
vi.mock("../platform", () => ({ isMac: () => false, isTauri: () => true }));
vi.mock("../tray", () => ({ TRAY_VOICE_TOGGLE_EVENT: "voicetyping://toggle" }));
vi.mock("../tauriEvents", () => ({ isTauri: () => true }));
vi.mock("../store", () => ({
  useStore: { getState: () => ({ settings: mocks.settings }) },
}));
vi.mock("../transcription/providers", () => ({
  sttApiKey: () => mocks.sttKey,
  sttRelayUrl: () => "wss://relay.test/stt",
  sttModel: () => null,
  sttBatchUrl: () => undefined,
}));
vi.mock("../transcription/languageHints", () => ({ languageHintsFromSettings: () => [] }));
vi.mock("../log", () => ({ log: mocks.log }));
const cues = vi.hoisted(() => ({ played: [] as string[] }));
vi.mock("../meeting/cue", () => ({
  playVoiceTypingCue: (cue: string) => {
    cues.played.push(cue);
    return Promise.resolve(true);
  },
}));
vi.mock("../textNormalize", () => ({ normalizeTranscriptText: async (raw: string) => raw }));
vi.mock("../zhConvert", () => ({ preloadZhConverter: () => {} }));
vi.mock("./overlay", async (importActual) => ({
  ...(await importActual<typeof import("./overlay")>()),
  showOverlay: async () => {},
  hideOverlay: () => mocks.hide(),
  prewarmOverlay: async () => {},
}));
vi.mock("./history", () => ({
  appendVoiceEntry: (
    text: string,
    appBundleId: string | null,
    _polishStyle?: unknown,
    outcome?: string,
    extra?: { audioId?: string | null },
  ) => mocks.append(text, appBundleId, outcome, extra),
  listVoiceEntries: async () => mocks.history,
}));
vi.mock("./audioStore", () => ({
  transcribeDictationAudio: (path: string) => mocks.retranscribe(path),
  deleteRecordings: async (ids: string[]) => {
    mocks.deleted.push(...ids);
  },
  maintainRecordings: async () => {},
}));
vi.mock("./polish", () => ({
  canPolish: (settings: { voiceTypingPolishStyle?: string }) =>
    mocks.polish.on && settings.voiceTypingPolishStyle !== "off",
  polishBlocked: () => mocks.polish.blocked,
  polishSkipReason: (text: string, gateText?: string) =>
    mocks.polish.gate ? mocks.polish.gate(text, gateText) : null,
  polishTranscriptOutcome: (opts: { raw: string }) => mocks.polish.run(opts),
}));
const dict = vi.hoisted(() => ({
  /** What detectCorrection finds in the next candidate (null = nothing). */
  hit: null as { from: string; to: string } | null,
  /** noteCorrection's verdict. */
  verdict: "ask" as "ask" | "learn",
  addEntry: vi.fn(() => ({ kind: "entry", entryId: "e1" })),
  removeEntry: vi.fn(),
}));
vi.mock("../dictionary", () => ({
  addEntry: dict.addEntry,
  noteCorrection: () => dict.verdict,
  applyReplacements: (s: string) => s,
  isIgnoredTwice: () => false,
  profileTerms: () => [],
  recognitionTerms: () => [],
  recordIgnore: vi.fn(),
  removeEntry: dict.removeEntry,
  removeVariant: vi.fn(),
  vocabularyTerms: () => [],
  whenDictionaryReady: async () => {},
}));
vi.mock("../dictionary/diffCorrection", () => ({ detectCorrection: () => dict.hit }));

/** The scripted backend: what each command does, and the session ids. */
const backend = {
  session: 0,
  pasteApp: "com.apple.Notes" as string | null,
  /** What `insert_text` says about the paste: false when Rust left the text
   *  on the clipboard (no Accessibility, UIPI, Windows' hidden tray window
   *  in front). */
  pasted: true,
  /** When set, `stop_voice_typing` waits for this before resolving. */
  stopGate: null as Promise<void> | null,
  /** When set, `start_voice_typing` waits for this, then fails with it. */
  startFailure: null as { gate: Promise<void>; error: string } | null,
  /** When set, `start_voice_typing` waits for this, then succeeds. */
  startGate: null as Promise<void> | null,
  /** Whether the session's socket opens as it starts (`stt://connected`);
   *  false leaves it to the test, for a relay slower than the release. */
  connectOnStart: true,
  /** What that `stt://connected` says about the finalize's answer. */
  acksFinalize: false,
  /** The on-device catalog `local_stt_models` reports. */
  localModels: [] as { id: string; installed: boolean; downloading: boolean }[],
  /** Each session's recording id, as the host named it. */
  audioIds: [] as (string | null)[],
  /** How long each recording is when its file closes (on the stop). */
  audioMs: 3000,
  /** The frontmost app Rust reports at the start. */
  targetApp: null as string | null,
  /** What `read_field_context` reads before the caret. */
  fieldContext: null as string | null,
};

/** The history line points at the dictation's recording. */
const withRecording = expect.objectContaining({ audioId: expect.any(String) });

/** Rust closing session `session`'s recording (voice_typing/audio.rs). */
function audioSaved(session: number): void {
  const audioId = backend.audioIds[session];
  if (!audioId) return;
  fire("voicetyping://audio", {
    session,
    audioId,
    path: `/audio/${audioId}.ogg`,
    durationMs: backend.audioMs,
  });
}

function connect(session: number): void {
  fire("stt://connected", {
    source: "voice-typing",
    session,
    acksFinalize: backend.acksFinalize,
  });
}

function routeInvoke(): void {
  mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
    switch (cmd) {
      case "read_field_context":
        return backend.fieldContext;
      case "start_voice_typing":
        if (backend.startFailure) {
          await backend.startFailure.gate;
          throw new Error(backend.startFailure.error);
        }
        if (backend.startGate) await backend.startGate;
        backend.session += 1;
        backend.audioIds[backend.session] = (args as { audioId?: string | null }).audioId ?? null;
        // Rust announces the session before the command returns.
        fire("voicetyping://session", { phase: "start", session: backend.session });
        if (backend.connectOnStart) connect(backend.session);
        return { targetApp: backend.targetApp };
      case "stop_voice_typing":
        if (backend.stopGate) await backend.stopGate;
        // The cut closes the recording a moment later.
        setTimeout(() => audioSaved(backend.session), 300);
        return undefined;
      case "insert_text": {
        // As Rust: the text stays on the clipboard unless a restore is set up,
        // and none is for a paste that did not go out.
        const restore = (args as { restoreClipboard: boolean }).restoreClipboard;
        return {
          pasted: backend.pasted,
          copied: !restore || !backend.pasted,
          appBundleId: backend.pasteApp,
        };
      }
      case "observe_pasted_field":
        return false;
      case "local_stt_models":
        return backend.localModels;
      default:
        return undefined;
    }
  });
}

/** Let every pending promise run, then move the clock by `ms`. */
async function tick(ms = 0): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function key(down: boolean): Promise<void> {
  fire("voicetyping://ptt", { down });
  await tick();
}

function segment(session: number, id: string, text: string, isFinal: boolean): void {
  fire("transcript://segment", {
    id: `voice-typing-${id}`,
    source: "voice-typing",
    text,
    is_final: isFinal,
    session,
  });
}

/** Rust's answer to the closing finalize: the last final, the cleared tail,
 *  then the close — in that order, from one task. */
function finish(session: number, id: string, text: string): void {
  segment(session, id, text, true);
  segment(session, "tail", "", false);
  fire("stt://closed", { source: "voice-typing", session });
}

function calls(cmd: string): unknown[] {
  return mocks.invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
}

/** What was typed into the field (the normal delivery). */
function inserted(): string[] {
  return calls("insert_text").map((a) => (a as { text: string }).text);
}

/** What was explicitly copied to the clipboard (Undo). */
function copied(): string[] {
  return calls("copy_to_clipboard").map((a) => (a as { text: string }).text);
}

function phases(): string[] {
  return mocks.emitted
    .filter((e) => e.name === "voicetyping://session")
    .map((e) => (e.payload as { phase: string }).phase);
}

function dones(): { message?: string; text?: string }[] {
  return mocks.emitted
    .filter((e) => e.name === "voicetyping://session")
    .map((e) => e.payload as { phase: string; message?: string; text?: string })
    .filter((p) => p.phase === "done")
    .map(({ message, text }) => ({ message, text }));
}

function settledReasons(): string[] {
  return [...mocks.log.info.mock.calls, ...mocks.log.warn.mock.calls]
    .filter((c) => c[0] === "voice-typing: settled" || c[0] === "voice-typing: dictation ended empty")
    .map((c) => (c[1] as { reason: string }).reason);
}

let cleanup: () => void = () => {};
/** The commands the host invoked while it booted; cleared from the mock
 *  afterwards, so every test reads only what its own presses caused. */
let bootCalls: unknown[][] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  mocks.handlers.clear();
  mocks.emitted.length = 0;
  mocks.invoke.mockReset();
  for (const fn of Object.values(mocks.log)) fn.mockReset();
  mocks.hide.mockClear();
  mocks.append.mockReset();
  mocks.append.mockResolvedValue({ kind: "written", id: "line-id" });
  mocks.retranscribe.mockReset();
  mocks.retranscribe.mockResolvedValue({ ok: true, text: "", durationMs: 3000 });
  mocks.deleted.length = 0;
  mocks.history = [];
  backend.audioIds = [];
  backend.audioMs = 3000;
  backend.targetApp = null;
  backend.fieldContext = null;
  mocks.polish.on = false;
  mocks.polish.run.mockReset();
  mocks.polish.gate = null;
  mocks.polish.blocked = false;
  mocks.settings = {
    voiceTypingEnabled: true,
    voiceTypingMode: "hold",
    transcriptionProvider: "parley",
    voiceTypingShortcut: "Alt+Space",
    voiceTypingRestoreClipboard: false,
    inputDevice: null,
  };
  backend.session = 0;
  backend.pasteApp = "com.apple.Notes";
  backend.pasted = true;
  backend.stopGate = null;
  backend.startFailure = null;
  backend.startGate = null;
  backend.connectOnStart = true;
  backend.acksFinalize = false;
  backend.localModels = [];
  mocks.sttKey = "token";
  routeInvoke();
  vi.resetModules();
  const host = await import("./host");
  cleanup = host.initVoiceTyping();
  await tick();
  bootCalls = [...mocks.invoke.mock.calls];
  mocks.invoke.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("voice-typing host", () => {
  it("plays the start cue on the press and the stop cue once the mic is cut", async () => {
    cues.played.length = 0;
    await key(true);
    expect(cues.played).toEqual(["start"]);
    await tick(300);
    await key(false);
    expect(calls("stop_voice_typing")).toEqual([{ tail: true }]);
    expect(cues.played).toEqual(["start", "stop"]);
    finish(1, "0", "好");
    await tick();
  });

  /** Regression: the relay answers a short tap seconds after the release, and
   *  the old quiet rule had already pasted nothing 60 ms after it. */
  it("waits for a short tap's answer and pastes it", async () => {
    await key(true);
    await tick(300);
    await key(false);
    expect(calls("stop_voice_typing")).toEqual([{ tail: true }]);

    await tick(2500);
    expect(inserted()).toEqual([]);
    expect(dones()).toEqual([]);

    finish(1, "0", "好");
    await tick();
    expect(inserted()).toEqual(["好"]);
    // The insert is the delivery, and leaves the text on the clipboard
    // itself: no separate copy.
    expect(copied()).toEqual([]);
    expect(dones()).toEqual([{ message: "ok-copied", text: "好" }]);
    expect(settledReasons()).toEqual(["closed"]);
  });

  /** Regression from the field: the hosted relay took 1.9–6.5 s to accept
   *  the connection, a short tap was released before that, and the dictation
   *  was given up as quiet (1.5 s) or timed out (6 s) before the recognizer
   *  had even received the audio. */
  it("waits for a relay that connects after the release, then for its answer", async () => {
    backend.connectOnStart = false;
    backend.acksFinalize = true;
    await key(true);
    await tick(100);
    await key(false);

    await tick(6300);
    expect(inserted()).toEqual([]);
    expect(dones()).toEqual([]);

    connect(1);
    segment(1, "tail", "好", false);
    await tick(1500);
    expect(inserted()).toEqual([]);

    finish(1, "0", "好啊");
    await tick();
    expect(inserted()).toEqual(["好啊"]);
    expect(settledReasons()).toEqual(["closed"]);
    expect(mocks.log.info).toHaveBeenCalledWith(
      "voice-typing: settled",
      expect.objectContaining({ reason: "closed", connectMs: expect.any(Number) }),
    );
  });

  it("a connect that never comes is given up on its own cap, with nothing to paste", async () => {
    backend.connectOnStart = false;
    await key(true);
    await key(false);
    await tick(17_999);
    expect(dones()).toEqual([]);
    await tick(1);
    expect(dones()).toEqual([{ message: "empty", text: "" }]);
    expect(settledReasons()).toEqual(["timeout"]);
  });

  /** Regression: on the hosted relay the quiet rule pasted a long dictation
   *  1.5 s after the release, before the finalize's answer carried its last
   *  words. */
  it("waits for the finalize's answer, not for quiet, when the provider gives one", async () => {
    backend.acksFinalize = true;
    await key(true);
    segment(1, "0", "今天先這樣", true);
    await key(false);
    segment(1, "tail", "", false);
    await tick(3000);
    expect(inserted()).toEqual([]);

    finish(1, "1", "吧");
    await tick();
    expect(inserted()).toEqual(["今天先這樣吧"]);
    expect(settledReasons()).toEqual(["closed"]);
  });

  /** Regression: releasing on the last word pasted the interim text before
   *  the finalize's answer, without the last words. */
  it("does not deliver before the finalize answers a release mid-word", async () => {
    await key(true);
    segment(1, "0", "我們明天", true);
    segment(1, "tail", "見", false);
    await tick(1000);
    await key(false);

    await tick(1400);
    expect(inserted()).toEqual([]);

    finish(1, "0", "我們明天見面");
    await tick();
    expect(inserted()).toEqual(["我們明天見面"]);
  });

  it("falls back to quiet after a post-release answer when no close comes", async () => {
    await key(true);
    await key(false);
    await tick(800);
    segment(1, "0", "收到", true);
    segment(1, "tail", "", false);
    await tick(600);
    expect(inserted()).toEqual([]);
    await tick(100);
    expect(inserted()).toEqual(["收到"]);
    expect(settledReasons()).toEqual(["quiet"]);
  });

  it("gives up at the cap and says nothing was heard", async () => {
    await key(true);
    await key(false);
    await tick(5999);
    expect(dones()).toEqual([]);
    await tick(1);
    expect(dones()).toEqual([{ message: "empty", text: "" }]);
    expect(inserted()).toEqual([]);
    expect(settledReasons()).toEqual(["timeout"]);
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "voice-typing: dictation ended empty",
      expect.objectContaining({ reason: "timeout", closed: false, segments: 0 }),
    );
  });

  /** A re-press must open the mic at once, not behind the previous
   *  dictation's polish — and the two pastes still land in order. */
  it("restarts without waiting for the previous delivery, and keeps pastes in order", async () => {
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(
      (opts: { raw: string }) =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: `${opts.raw}。`, outcome: "polished" }), 2000),
        ),
    );
    await key(true);
    segment(1, "0", "第一句", true);
    await key(false);
    await tick(200);
    await key(true); // re-press while the first one is still settling

    expect(calls("start_voice_typing")).toHaveLength(2);
    expect(inserted()).toEqual([]);
    // The first session still finishes its flush, and its answer is kept.
    finish(1, "1", "話");
    await tick();
    expect(settledReasons()).toEqual(["restart"]);

    segment(2, "0", "第二句", true);
    await key(false);
    finish(2, "0", "第二句話");
    await tick();
    expect(inserted()).toEqual([]); // queued behind the first delivery's polish

    await tick(2000);
    expect(inserted()).toEqual(["第一句話。"]);
    await tick(2000);
    expect(inserted()).toEqual(["第一句話。", "第二句話。"]);
    // Only the dictation that still owns the overlay ends it.
    expect(dones()).toEqual([{ message: "ok-copied", text: "第二句話。" }]);
  });

  /** Regression: softening drops the space after a full-width mark, which
   *  took this under the real MIN_POLISH_CHARS gate, so polish — and its
   *  speaker-name repair — stopped running on it. The gate measures the text
   *  as the recognizer gave it; the softened text is still what is polished
   *  and pasted. */
  it.each([
    { finals: ["好的。", " 我知道。"], softened: "好的，我知道。", stt: "好的。 我知道。" },
  ])("polishes $stt although softening takes it under the length gate", async (c) => {
    mocks.polish.gate = (await vi.importActual<typeof import("./polish")>("./polish")).polishSkipReason;
    expect(mocks.polish.gate(c.softened)).not.toBeNull();
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(async (opts: { raw: string }) => ({
      text: `${opts.raw}！`,
      outcome: "polished",
    }));
    await key(true);
    await key(false);
    c.finals.slice(0, -1).forEach((f, i) => segment(1, String(i), f, true));
    finish(1, String(c.finals.length - 1), c.finals[c.finals.length - 1]);
    await tick();
    expect(mocks.polish.run).toHaveBeenCalledTimes(1);
    expect(mocks.polish.run.mock.calls[0][0]).toMatchObject({ raw: c.softened, gateText: c.stt });
    expect(inserted()).toEqual([`${c.softened}！`]);
  });

  /** A one-breath sentence goes out at once: no polish round trip, and no
   *  trailing 。 (punctuation.ts drops it at any length now). */
  it("pastes a single clause without polishing it, and without its 。", async () => {
    mocks.polish.gate = (await vi.importActual<typeof import("./polish")>("./polish")).polishSkipReason;
    mocks.polish.on = true;
    await key(true);
    await key(false);
    finish(1, "0", "我們明天下午三點在公司見面。");
    await tick();
    expect(mocks.polish.run).not.toHaveBeenCalled();
    expect(phases()).not.toContain("polishing");
    expect(inserted()).toEqual(["我們明天下午三點在公司見面"]);
    expect(mocks.log.info).toHaveBeenCalledWith(
      "voice-typing: inserted",
      expect.objectContaining({ polish: "singleClause" }),
    );
  });

  it("ignores the previous session's late close and segments after a re-press", async () => {
    await key(true);
    segment(1, "0", "舊的", true);
    await key(false);
    await key(true);
    fire("stt://closed", { source: "voice-typing", session: 1 });
    segment(1, "1", "舊的尾巴", true);
    segment(2, "0", "新的", true);
    await tick(500);
    await key(false);
    await tick(100);
    expect(inserted()).toEqual(["舊的"]);

    finish(2, "0", "新的話");
    await tick();
    expect(inserted()).toEqual(["舊的", "新的話"]);
  });

  it("cuts at the cap with no release tail, and ignores the real release", async () => {
    await key(true);
    segment(1, "0", "很長的一段話", true);
    await tick(600_000);
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
    expect(phases()).toContain("limit");

    await key(false);
    expect(calls("stop_voice_typing")).toHaveLength(1);
    finish(1, "0", "很長的一段話結束");
    await tick();
    expect(inserted()).toEqual(["很長的一段話結束"]);
  });

  /** The connection dropped mid-sentence: the user was told to keep talking,
   *  and the whole dictation is transcribed from its recording — not just
   *  what the stream heard before it died. */
  it("transcribes a mid-hold failure from its recording and pastes all of it", async () => {
    mocks.retranscribe.mockResolvedValue({ ok: true, text: "說到一半，然後說完了", durationMs: 3000 });
    await key(true);
    segment(1, "0", "說到一半", true);
    fire("voicetyping://error", { code: "connect", session: 1 });
    await tick();
    // Not an error: still recording.
    expect(phases()).toContain("offline");
    expect(phases()).not.toContain("error");
    await key(false);
    await tick(300);
    expect(phases()).not.toContain("stop");
    expect(phases()).toContain("retranscribing");
    expect(mocks.retranscribe).toHaveBeenCalledWith(`/audio/${backend.audioIds[1]}.ogg`);
    expect(inserted()).toEqual(["說到一半，然後說完了"]);
    expect(settledReasons()).toEqual(["failed"]);
    const done = mocks.emitted.find(
      (e) => e.name === "voicetyping://session" && (e.payload as { phase: string }).phase === "done",
    );
    expect(done?.payload).toMatchObject({ fromRecording: true });
    // The line points at the recording, which stays.
    expect(mocks.append).toHaveBeenCalledWith(
      "說到一半，然後說完了",
      "com.apple.Notes",
      undefined,
      expect.objectContaining({ audioId: backend.audioIds[1] }),
    );
    expect(mocks.deleted).toEqual([]);
  });

  /** Offline for good: nothing half-done is pasted, and the dictation waits
   *  in the history with its recording. */
  it("keeps a dictation neither the stream nor the recording could transcribe", async () => {
    mocks.retranscribe.mockResolvedValue({ ok: false, reason: "failed" });
    await key(true);
    segment(1, "0", "說到一半", true);
    fire("voicetyping://error", { code: "connect", session: 1 });
    await key(false);
    await tick(300);
    expect(inserted()).toEqual([]);
    expect(dones()).toEqual([{ message: "saved-for-retry", text: "說到一半" }]);
    expect(mocks.append).toHaveBeenCalledWith(
      "說到一半",
      null,
      "failed",
      expect.objectContaining({ audioId: backend.audioIds[1] }),
    );
  });

  /** Regression (111 s dictation stall): the stream delivered the first half,
   *  then stalled silently until release timed out (`closed=false`). Even with
   *  partial text already on screen, the tail may be missing — transcribe the
   *  full recording instead of pasting the truncated half. */
  it("transcribes a timed-out partial dictation from its recording and pastes all of it", async () => {
    mocks.retranscribe.mockResolvedValue({ ok: true, text: "前半段加上完整後半段" });
    await key(true);
    segment(1, "0", "前半段", true);
    segment(1, "1", "說到", false);
    await key(false);
    // No `stt://closed`: settle times out after 6 s with partial text.
    await tick(6_000);
    expect(settledReasons()).toEqual(["timeout"]);
    expect(mocks.retranscribe).toHaveBeenCalledWith(`/audio/${backend.audioIds[1]}.ogg`);
    expect(inserted()).toEqual(["前半段加上完整後半段"]);
    expect(dones()).toEqual([{ message: "ok-copied", text: "前半段加上完整後半段" }]);
  });

  /** Out of credit: a second try now would meet the same refusal, so the
   *  error is shown as before — but the dictation is still kept. */
  it("shows a refusal and keeps the recording without retrying it now", async () => {
    await key(true);
    fire("voicetyping://error", { code: "quota", session: 1 });
    await tick();
    expect(phases()).toContain("error");
    await key(false);
    await tick(300);
    expect(mocks.retranscribe).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledWith(
      "",
      null,
      "failed",
      expect.objectContaining({ audioId: backend.audioIds[1] }),
    );
  });

  /** The history write failed: the recording may be the only copy, so it
   *  stays for the launch-time recovery instead of being deleted. */
  it("keeps the recording when the history line could not be written", async () => {
    mocks.retranscribe.mockResolvedValue({ ok: false, reason: "failed" });
    mocks.append.mockResolvedValue({ kind: "failed" });
    await key(true);
    segment(1, "0", "說到一半", true);
    fire("voicetyping://error", { code: "connect", session: 1 });
    await key(false);
    await tick(300);
    expect(mocks.append).toHaveBeenCalled();
    expect(mocks.deleted).toEqual([]);
  });

  it("deletes a delivered dictation's recording at once with recordings kept off", async () => {
    mocks.settings.voiceTypingKeepRecordings = "off";
    await key(true);
    await key(false);
    finish(1, "0", "照常送出");
    await tick(300);
    expect(inserted()).toEqual(["照常送出"]);
    await tick();
    expect(mocks.deleted).toEqual([backend.audioIds[1]]);
  });

  it("keeps a failed dictation's recording even with recordings kept off", async () => {
    mocks.settings.voiceTypingKeepRecordings = "off";
    mocks.retranscribe.mockResolvedValue({ ok: false, reason: "failed" });
    await key(true);
    fire("voicetyping://error", { code: "connect", session: 1 });
    await key(false);
    await tick(300);
    expect(mocks.deleted).toEqual([]);
  });

  /** Nothing was said: no line, and so no recording left behind for the
   *  housekeeping to mistake for an unfinished dictation. */
  it("deletes the recording of a dictation that heard nothing", async () => {
    await key(true);
    await key(false);
    finish(1, "0", "");
    await tick(300);
    expect(dones()).toEqual([{ message: "empty", text: "" }]);
    expect(mocks.deleted).toEqual([backend.audioIds[1]]);
  });

  /** An unrecorded dictation (the file could not be opened) fails as before. */
  it("without a recording, still delivers what arrived before a failure", async () => {
    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "start_voice_typing") {
        backend.session += 1;
        fire("voicetyping://session", { phase: "start", session: backend.session });
        connect(backend.session);
        return undefined;
      }
      if (cmd === "insert_text") return { pasted: true, copied: true, appBundleId: null };
      void args;
      return undefined;
    });
    await key(true);
    segment(1, "0", "說到一半", true);
    fire("voicetyping://error", { code: "connect", session: 1 });
    await key(false);
    // No file ever closes: the wait for it is bounded.
    await tick(5000);
    expect(dones()).toEqual([{ message: "saved-for-retry", text: "說到一半" }]);
  });

  it("delivers once when the close lands while the stop is still in flight", async () => {
    let releaseStop = () => {};
    backend.stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    await key(true);
    fire("voicetyping://ptt", { down: false });
    await tick();
    finish(1, "0", "很快");
    await tick();
    expect(inserted()).toEqual(["很快"]);

    releaseStop();
    await tick(6000);
    expect(inserted()).toEqual(["很快"]);
    // No "finalizing" spinner after the dictation was already delivered.
    expect(phases().filter((p) => p !== "start")).toEqual(["done"]);
  });

  /** Rust decides (Accessibility, UIPI, the hidden tray window); the host
   *  only reports it, and does not watch a field nothing was pasted into. */
  it("reports an insert Rust could not paste as clipboard-only", async () => {
    backend.pasted = false;
    await key(true);
    await key(false);
    finish(1, "0", "貼到哪裡了");
    await tick();
    expect(inserted()).toEqual(["貼到哪裡了"]);
    expect(dones()).toEqual([{ message: "clipboard-only", text: "貼到哪裡了" }]);
    expect(calls("observe_pasted_field")).toEqual([]);
    expect(mocks.append).toHaveBeenCalledWith("貼到哪裡了", "com.apple.Notes", undefined, withRecording);
  });

  /** A paste into Parley's own Ask box was once reported as clipboard-only,
   *  so the overlay said to press ⌘V for text that was already in the field,
   *  and a user who did got it twice. The decision lives in Rust now
   *  (`paste_block` in voice_typing/clipboard.rs, whose tests guard it); this
   *  only documents that the host does not downgrade an insert on Parley's
   *  bundle id, which is where the guard first lived. */
  it("a dictation into one of Parley's own fields is inserted like any other", async () => {
    backend.pasteApp = "com.pathors.parley";
    await key(true);
    await key(false);
    finish(1, "0", "幫我整理待辦事項");
    await tick();
    expect(inserted()).toEqual(["幫我整理待辦事項"]);
    expect(dones()).toEqual([{ message: "ok-copied", text: "幫我整理待辦事項" }]);
    expect(calls("observe_pasted_field")).toEqual([{ insertedText: "幫我整理待辦事項" }]);
    expect(mocks.append).toHaveBeenCalledWith("幫我整理待辦事項", "com.pathors.parley", undefined, withRecording);
  });

  it("watches the field a pasted dictation landed in", async () => {
    await key(true);
    await key(false);
    finish(1, "0", "看得到嗎");
    await tick();
    expect(calls("observe_pasted_field")).toEqual([{ insertedText: "看得到嗎" }]);
  });

  /** Regression: the tap was swallowed while the last dictation waited for
   *  the recognizer's answer (1–6 s), so the next sentence was never
   *  recorded — and the tap after it, meant as a stop, started a recording. */
  it("toggle mode: a tap while the last dictation settles starts the next one", async () => {
    mocks.settings.voiceTypingMode = "toggle";
    await key(true);
    await key(false);
    await key(true); // stop
    await key(false);
    segment(1, "0", "切換模式", true);
    await tick(1000);
    await key(true); // during the settle window: the next sentence
    await key(false);
    expect(calls("start_voice_typing")).toHaveLength(2);
    expect(calls("stop_voice_typing")).toHaveLength(1);
    // The tap no longer cuts the settling dictation short: the recognizer's
    // answer to its finalize still lands in it.
    expect(inserted()).toEqual([]);
    finish(1, "1", "的結尾");
    await tick();
    expect(settledReasons()).toEqual(["restart"]);
    expect(inserted()).toEqual(["切換模式的結尾"]);

    // …and the tap after that stops it, as the user meant.
    segment(2, "0", "下一句", true);
    await key(true);
    await key(false);
    expect(calls("start_voice_typing")).toHaveLength(2);
    expect(calls("stop_voice_typing")).toEqual([{ tail: true }, { tail: true }]);
    finish(2, "0", "下一句話");
    await tick();
    expect(inserted()).toEqual(["切換模式的結尾", "下一句話"]);
  });

  /** A restarted session whose close never comes is delivered anyway, with
   *  what it had, after the cap. */
  it("delivers a restarted dictation after the cap when its session never closes", async () => {
    await key(true);
    segment(1, "0", "沒有結尾", true);
    await key(false);
    await tick(200);
    await key(true);
    await tick(RESTART_DRAIN_MAX_MS - 1);
    expect(inserted()).toEqual([]);
    await tick(1);
    expect(inserted()).toEqual(["沒有結尾"]);
    // A straggler from it after that changes nothing.
    finish(1, "1", "太晚了");
    await tick();
    expect(inserted()).toEqual(["沒有結尾"]);
  });
});

async function escape(fromTrigger = false): Promise<void> {
  fire("voicetyping://cancel", { fromTrigger });
  await tick();
}

async function undo(): Promise<void> {
  fire("voicetyping://cancel-action", { action: "undo" });
  await tick();
}

function last<T>(xs: T[]): T | undefined {
  return xs[xs.length - 1];
}

/** Every arm/disarm the host asked Rust for, in order. */
function armed(): boolean[] {
  return calls("set_voice_typing_cancel_armed").map((a) => (a as { armed: boolean }).armed);
}

/** Every arm/disarm as Rust sees it, the bare-Esc claim included. */
function armCalls(): { armed: boolean; bare?: boolean }[] {
  return calls("set_voice_typing_cancel_armed") as { armed: boolean; bare?: boolean }[];
}

/** The Undo window the host announced with each cancel. */
function undoWindows(): (number | undefined)[] {
  return mocks.emitted
    .filter((e) => e.name === "voicetyping://session")
    .map((e) => e.payload as { phase: string; undoMs?: number })
    .filter((p) => p.phase === "cancelled")
    .map((p) => p.undoMs);
}

/** A polish round trip of `ms` that gives up the moment its signal aborts. */
function slowPolish(ms: number) {
  return (opts: { raw: string; signal?: AbortSignal }) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ text: `${opts.raw}。`, outcome: "polished" }), ms);
      opts.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve({ text: null, outcome: "cancelled" });
      });
    });
}

describe("voice-typing host: paste last dictation", () => {
  async function bootWith(shortcut: string) {
    cleanup();
    mocks.settings.voiceTypingPasteLastShortcut = shortcut;
    const gs = await import("@tauri-apps/plugin-global-shortcut");
    vi.mocked(gs.register).mockClear();
    vi.resetModules();
    const host = await import("./host");
    cleanup = host.initVoiceTyping();
    await tick();
    return vi.mocked((await import("@tauri-apps/plugin-global-shortcut")).register);
  }

  it("registers nothing until a key is picked", async () => {
    const register = await bootWith("");
    expect(register.mock.calls.map((c) => c[0])).not.toContain("super+shift+KeyV");
  });

  it("types the newest delivered dictation and confirms it", async () => {
    mocks.history = [
      { id: "a", text: "舊的那段", ts: 1 },
      { id: "b", text: "最新送出的", ts: 3 },
      { id: "c", text: "取消的", ts: 4, outcome: "cancelled" },
    ];
    const register = await bootWith("combo:super+shift+KeyV");
    const call = register.mock.calls.find((c) => c[0] === "super+shift+KeyV");
    expect(call).toBeDefined();
    const handler = call![1] as (e: { state: string }) => void;
    handler({ state: "Pressed" });
    await tick();
    expect(inserted()).toEqual(["最新送出的"]);
    const pasted = mocks.emitted.find(
      (e) => e.name === "voicetyping://session" && (e.payload as { phase: string }).phase === "pasted",
    );
    expect(pasted?.payload).toEqual({ phase: "pasted", text: "最新送出的", message: "pasted-last" });
  });

  it("waits for a delivery still going out before pasting", async () => {
    mocks.history = [{ id: "a", text: "上一段", ts: 1 }];
    const register = await bootWith("combo:super+shift+KeyV");
    const handler = register.mock.calls.find((c) => c[0] === "super+shift+KeyV")![1] as (e: {
      state: string;
    }) => void;
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ text: "這一段。", outcome: "polished" }), 2000)),
    );
    await key(true);
    await key(false);
    finish(1, "0", "這一段喔");
    await tick(100); // settled, polishing
    handler({ state: "Pressed" });
    await tick(100);
    expect(inserted()).toEqual([]); // the paste-last waits behind the delivery
    await tick(2000);
    expect(inserted()).toEqual(["這一段。", "上一段"]);
  });

  it("refuses to register the dictionary bubble's own shortcut", async () => {
    const register = await bootWith("combo:alt+Enter");
    expect(register.mock.calls.map((c) => String(c[0]).toLowerCase())).not.toContain("alt+enter");
  });

  it("does nothing while a dictation is recording", async () => {
    mocks.history = [{ id: "a", text: "上一段", ts: 1 }];
    const register = await bootWith("combo:super+shift+KeyV");
    const handler = register.mock.calls.find((c) => c[0] === "super+shift+KeyV")![1] as (e: {
      state: string;
    }) => void;
    await key(true);
    handler({ state: "Pressed" });
    await tick();
    expect(inserted()).toEqual([]);
  });
});

describe("voice-typing host: learning a correction", () => {
  /** Dictate, paste, then have Rust report the user's in-place fix. */
  async function correctAfterPaste(): Promise<void> {
    const route = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "observe_pasted_field" ? true : route(cmd, args),
    );
    await key(true);
    await key(false);
    finish(1, "0", "我用拍里開會");
    await tick(300);
    fire("voicetyping://correction-candidate", {
      baseline: "我用拍里開會",
      current: "我用Parley開會",
      insertedText: "我用拍里開會",
    });
    await tick();
  }

  function suggestions(): unknown[] {
    return mocks.emitted.filter((e) => e.name === "voicetyping://suggest").map((e) => e.payload);
  }

  beforeEach(() => {
    dict.hit = { from: "拍里", to: "Parley" };
    dict.verdict = "ask";
    dict.addEntry.mockClear();
    dict.removeEntry.mockClear();
  });

  it("asks the first time", async () => {
    await correctAfterPaste();
    expect(suggestions()).toEqual([{ from: "拍里", to: "Parley" }]);
    expect(dict.addEntry).not.toHaveBeenCalled();
  });

  it("counts a correction once per dictation, however often the field repeats it", async () => {
    const dictionary = await import("../dictionary");
    const note = vi.spyOn(dictionary, "noteCorrection");
    await correctAfterPaste();
    fire("voicetyping://correction-candidate", {
      baseline: "我用拍里開會",
      current: "我用Parley開會",
      insertedText: "我用拍里開會",
    });
    await tick();
    expect(note).toHaveBeenCalledTimes(1);
  });

  it("learns a repeated correction without asking, and keeps an undo", async () => {
    dict.verdict = "learn";
    await correctAfterPaste();
    expect(dict.addEntry).toHaveBeenCalledWith({
      phrase: "Parley",
      variants: ["拍里"],
      source: "correction",
    });
    expect(suggestions()).toEqual([{ from: "拍里", to: "Parley", learned: true }]);
    fire("voicetyping://suggest-action", { action: "undo" });
    await tick();
    expect(dict.removeEntry).toHaveBeenCalledWith("e1");
  });
});

describe("voice-typing host: Esc cancels, Undo copies", () => {
  it("cancels a held dictation: the mic stops at once, nothing is delivered, the key-up is a no-op", async () => {
    await key(true);
    expect(armed()).toEqual([true]);
    segment(1, "0", "不要了", true);
    await escape();
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
    expect(phases()).toContain("cancelled");
    expect(armed()).toEqual([true, false]);

    await key(false);
    expect(calls("stop_voice_typing")).toHaveLength(1);
    finish(1, "0", "不要了");
    await tick(4999);
    expect(copied()).toEqual([]);
    expect(inserted()).toEqual([]);
    expect(mocks.append).not.toHaveBeenCalled();
    expect(dones()).toEqual([]);
    // No "finalizing" spinner over the Undo.
    expect(phases()).not.toContain("stop");
    expect(mocks.hide).not.toHaveBeenCalled();

    // The offer runs out: the overlay goes and nothing is delivered, but the
    // text is kept in the history, flagged, as the only copy left (#640).
    await tick(1);
    expect(mocks.hide).toHaveBeenCalledTimes(1);
    expect(copied()).toEqual([]);
    expect(inserted()).toEqual([]);
    expect(mocks.append).toHaveBeenCalledWith("不要了", null, "cancelled", withRecording);
    expect(mocks.log.info).toHaveBeenCalledWith("voice-typing: discarded dictation kept", {
      chars: 3,
    });
  });

  it("keeps nothing when the cancelled dictation heard nothing", async () => {
    await key(true);
    await escape();
    await key(false);
    finish(1, "0", "");
    await tick(6000);
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("Undo before the text settles copies it once it does, and never pastes", async () => {
    await key(true);
    segment(1, "0", "先取消", true);
    await escape();
    await undo();
    expect(last(phases())).toBe("stop");

    finish(1, "0", "先取消再復原");
    await tick();
    expect(copied()).toEqual(["先取消再復原"]);
    expect(inserted()).toEqual([]);
    expect(calls("observe_pasted_field")).toEqual([]);
    expect(mocks.append).toHaveBeenCalledWith("先取消再復原", null, undefined, withRecording);
    expect(dones()).toEqual([{ message: "recovered", text: "先取消再復原" }]);

    // The offer's clock stopped at the Undo: only the done's own hide follows.
    await tick(6000);
    expect(mocks.hide).toHaveBeenCalledTimes(1);
  });

  it("Undo after the text settled copies it at once, and a second Undo does nothing", async () => {
    await key(true);
    await escape();
    finish(1, "0", "已經好了");
    await tick();
    expect(copied()).toEqual([]);

    await undo();
    expect(copied()).toEqual(["已經好了"]);
    await undo();
    expect(copied()).toEqual(["已經好了"]);
    expect(mocks.append).toHaveBeenCalledTimes(1);
  });

  it("Undo on a cancel that heard nothing says there is nothing to recover", async () => {
    await key(true);
    await escape();
    finish(1, "0", "");
    await tick();
    await undo();
    expect(copied()).toEqual([]);
    expect(dones()).toEqual([{ message: "nothing", text: "" }]);
  });

  it("a server close racing the Esc still stops the mic, and a failure keeps the Undo", async () => {
    await key(true);
    segment(1, "0", "說完了", true);
    fire("voicetyping://cancel", { fromTrigger: false });
    fire("voicetyping://error", { code: "connect", session: 1 });
    fire("stt://closed", { source: "voice-typing", session: 1 });
    await tick();
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
    expect(phases()).not.toContain("error");
    expect(last(phases())).toBe("cancelled");

    await undo();
    expect(copied()).toEqual(["說完了"]);
  });

  it("Esc during the polish abandons it and pastes nothing; Undo polishes it again", async () => {
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(slowPolish(2000));
    await key(true);
    segment(1, "0", "潤飾到一半", true);
    await key(false);
    finish(1, "0", "潤飾到一半取消");
    await tick(500);
    expect(last(phases())).toBe("polishing");

    await escape();
    const first = mocks.polish.run.mock.calls[0][0] as { signal?: AbortSignal };
    expect(first.signal?.aborted).toBe(true);
    expect(last(phases())).toBe("cancelled");
    await tick(3000);
    expect(copied()).toEqual([]);
    expect(inserted()).toEqual([]);
    expect(mocks.log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("polish"),
      expect.anything(),
    );

    await undo();
    expect(last(phases())).toBe("polishing");
    await tick(2000);
    expect(copied()).toEqual(["潤飾到一半取消。"]);
    expect(inserted()).toEqual([]);
    expect(dones()).toEqual([{ message: "recovered", text: "潤飾到一半取消。" }]);
  });

  it.each(["timedOut", "failed"] as const)(
    "an Undo whose polish %s copies the text as dictated, and says so",
    async (outcome) => {
      mocks.polish.on = true;
      // The dictation's own pass is abandoned by the Esc; the Undo's breaks.
      mocks.polish.run
        .mockImplementationOnce(slowPolish(2000))
        .mockImplementationOnce(async () => ({ text: null, outcome }));
      await key(true);
      await key(false);
      finish(1, "0", "潤飾沒有回來的一句話");
      await tick(500);
      await escape();
      await tick(1000);

      await undo();
      expect(mocks.polish.run).toHaveBeenCalledTimes(2);
      expect(copied()).toEqual(["潤飾沒有回來的一句話"]);
      expect(mocks.append).toHaveBeenCalledWith("潤飾沒有回來的一句話", null, undefined, withRecording);
      // Not the plain "copied": the user just sat through "polishing…".
      expect(dones()).toEqual([{ message: "recovered-unpolished", text: "潤飾沒有回來的一句話" }]);
    },
  );

  it("a polish that came back despite the Esc is not run again on Undo", async () => {
    mocks.polish.on = true;
    // The answer was already on its way: the abort does not stop it.
    mocks.polish.run.mockImplementation(
      (opts: { raw: string }) =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: `${opts.raw}。`, outcome: "polished" }), 1000),
        ),
    );
    await key(true);
    await key(false);
    finish(1, "0", "已經潤飾好的一句話");
    await tick(500);
    await escape();
    await tick(1000);
    expect(copied()).toEqual([]);
    await undo();
    expect(copied()).toEqual(["已經潤飾好的一句話。"]);
    expect(mocks.polish.run).toHaveBeenCalledTimes(1);
  });

  it("an Undo measures the polish gate on the cancelled dictation's unsoftened text", async () => {
    mocks.polish.gate = (await vi.importActual<typeof import("./polish")>("./polish")).polishSkipReason;
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(async (opts: { raw: string }) => ({
      text: `${opts.raw}！`,
      outcome: "polished",
    }));
    await key(true);
    await escape(); // before it settles: its delivery holds the text unpolished
    segment(1, "0", "好的。", true);
    finish(1, "1", " 明天見。");
    await tick();
    expect(mocks.polish.run).not.toHaveBeenCalled();

    await undo();
    expect(mocks.polish.run).toHaveBeenCalledTimes(1);
    expect(mocks.polish.run.mock.calls[0][0]).toMatchObject({
      raw: "好的，明天見。",
      gateText: "好的。 明天見。",
    });
    expect(copied()).toEqual(["好的，明天見。！"]);
  });

  it("an Esc racing a re-press cancels the old dictation, not the new one's key-up", async () => {
    await key(true);
    segment(1, "0", "第一句", true);
    await key(false); // settling
    // The press is queued; the Esc lands before it runs.
    fire("voicetyping://ptt", { down: true });
    fire("voicetyping://cancel", { fromTrigger: false });
    await tick();
    expect(calls("start_voice_typing")).toHaveLength(2);
    finish(1, "1", "的尾巴"); // the old session's flush, held for its Undo

    segment(2, "0", "第二句", true);
    await key(false);
    expect(calls("stop_voice_typing")).toEqual([{ tail: true }, { tail: true }]);
    finish(2, "0", "第二句話");
    await tick();
    expect(inserted()).toEqual(["第二句話"]);
  });

  it("a delivery reaching the clipboard never disarms Esc for the dictation after it", async () => {
    mocks.polish.on = true;
    mocks.polish.run.mockImplementation(slowPolish(2000));
    await key(true);
    await key(false);
    finish(1, "0", "第一句話");
    await tick(100);
    expect(last(phases())).toBe("polishing");

    await key(true); // the next dictation, while the first one polishes
    await tick(2000);
    expect(inserted()).toEqual(["第一句話。"]);
    expect(armed()).toEqual([true, true]);

    // …and Esc still cancels the new one.
    await escape();
    expect(last(phases())).toBe("cancelled");
    expect(calls("stop_voice_typing")).toEqual([{ tail: true }, { tail: false }]);
  });

  it("disarms Esc once the text is sent to the field", async () => {
    await key(true);
    await key(false);
    finish(1, "0", "照常貼上");
    await tick();
    expect(inserted()).toEqual(["照常貼上"]);
    expect(armed()).toEqual([true, false]);
  });

  /** The regression: a delivery that threw before its insert (here the
   *  polish) skipped the disarm, and Esc stayed claimed in every app. */
  it("disarms Esc even when the delivery throws before the insert", async () => {
    mocks.polish.on = true;
    mocks.polish.run.mockRejectedValue(new Error("boom"));
    await key(true);
    await key(false);
    finish(1, "0", "會出錯的");
    await tick();
    expect(inserted()).toEqual([]);
    expect(mocks.log.error).toHaveBeenCalledWith(
      "voice-typing: delivery failed",
      expect.objectContaining({ error: "Error: boom" }),
    );
    expect(armed()).toEqual([true, false]);
  });

  it("a new press drops a cancelled dictation still on offer and starts fresh", async () => {
    await key(true);
    segment(1, "0", "舊的", true);
    await escape();
    await key(false);
    await key(true); // during the offer, before the first one settled
    expect(calls("start_voice_typing")).toHaveLength(2);
    expect(mocks.log.info).toHaveBeenCalledWith("voice-typing: cancelled dictation discarded", {
      reason: "new press",
    });

    await undo(); // a stale click: nothing is on offer any more
    finish(1, "0", "舊的");
    segment(2, "0", "新的", true);
    await key(false);
    finish(2, "0", "新的");
    await tick(6000);
    expect(inserted()).toEqual(["新的"]);
    expect(copied()).toEqual([]);
    // Two lines: the one that was delivered, and the dropped one kept as the
    // only copy of what the Esc threw away (#640).
    expect(mocks.append).toHaveBeenCalledWith("新的", "com.apple.Notes", undefined, withRecording);
    expect(mocks.append).toHaveBeenCalledWith("舊的", null, "cancelled", withRecording);
    expect(mocks.append).toHaveBeenCalledTimes(2);
  });

  it("a new press still recovers a cancel whose Undo was already asked", async () => {
    await key(true);
    segment(1, "0", "要回來的", true);
    await escape();
    await undo(); // before it settled
    await key(false);
    await key(true); // the restart settles it once its session closes
    fire("stt://closed", { source: "voice-typing", session: 1 });
    await tick();
    expect(copied()).toEqual(["要回來的"]);
    expect(inserted()).toEqual([]);
  });

  it("toggle mode: a tap after Esc starts a fresh dictation at once", async () => {
    mocks.settings.voiceTypingMode = "toggle";
    await key(true);
    await key(false);
    await escape();
    await key(true); // the cancelled one has not settled yet
    await key(false);
    expect(calls("start_voice_typing")).toHaveLength(2);
    expect(mocks.log.info).toHaveBeenCalledWith("voice-typing: cancelled dictation discarded", {
      reason: "new press",
    });
  });

  /** #640: five seconds is nothing after minutes of talking, and the Esc that
   *  started that report was a stray one. The window is half the time spent
   *  talking, so the longer the dictation, the longer the way back. */
  it("gives a long dictation a long Undo window", async () => {
    await key(true);
    segment(1, "0", "講了很久的一段", true);
    await tick(40_000);
    await escape();
    await tick();
    expect(undoWindows()).toEqual([20_000]);
    finish(1, "0", "講了很久的一段話");
    await tick(19_000);
    // Long past the old five seconds, still on offer.
    expect(mocks.append).not.toHaveBeenCalled();
    await tick(1500);
    expect(mocks.append).toHaveBeenCalledWith("講了很久的一段話", null, "cancelled", withRecording);
  });

  it("caps that window, and keeps its floor for a short one", async () => {
    await key(true);
    await tick(300_000); // five minutes of talking
    await escape();
    await tick();
    expect(undoWindows()).toEqual([30_000]);

    await key(false);
    // A new press takes the offer, so this one never settles and the host has
    // no reason to re-send its pill.
    await key(true); // a one-second dictation
    await tick(1000);
    await escape();
    await tick();
    expect(undoWindows()).toEqual([30_000, 5000]);
  });

  /** The other half of #640: while Esc is armed it is a global shortcut, so
   *  no other app sees it. A dictation past the first minute gives the bare
   *  one back and keeps the trigger's chord. */
  it("hands the bare Esc back a minute into a dictation, and still cancels", async () => {
    await key(true);
    expect(armCalls()).toEqual([{ armed: true, bare: true }]);
    await tick(60_000);
    expect(armCalls()).toEqual([
      { armed: true, bare: true },
      { armed: true, bare: false },
    ]);
    expect(mocks.log.info).toHaveBeenCalledWith("voice-typing: bare Escape handed back", {
      afterMs: 60_000,
    });

    await escape();
    expect(last(phases())).toBe("cancelled");
  });

  /** The narrowing is a timer, and a timer left running after the dictation
   *  ended would claim Esc again with nothing to cancel — in every app, until
   *  the next dictation gave it back. */
  it("never re-claims Esc after the dictation is delivered", async () => {
    await key(true);
    await key(false);
    finish(1, "0", "短短一句");
    await tick();
    expect(inserted()).toEqual(["短短一句"]);
    await tick(120_000);
    expect(armCalls()).toEqual([{ armed: true, bare: true }, { armed: false, bare: true }]);
  });

  it("an Esc the Windows hook swallowed under the held trigger settles its silent release", async () => {
    await key(true);
    await escape(true);
    expect(phases()).toContain("cancelled");
    // The hook never reports this hold's release; the next press still works.
    await key(true);
    expect(calls("start_voice_typing")).toHaveLength(2);
  });

  it("toggle mode: the hook's Esc under the held stop tap re-arms the next tap", async () => {
    mocks.settings.voiceTypingMode = "toggle";
    await key(true);
    await key(false);
    await key(true); // the stop tap, still held…
    await escape(true); // …when Esc cancels it; its release is never reported
    finish(1, "0", "切換取消");
    await tick();
    expect(inserted()).toEqual([]);
    expect(copied()).toEqual([]);
    await key(true);
    expect(calls("start_voice_typing")).toHaveLength(2);
  });

  it("the hook's Esc with nothing to cancel is the plain stop it used to be", async () => {
    let failStart = () => {};
    backend.startFailure = {
      gate: new Promise<void>((resolve) => {
        failStart = resolve;
      }),
      error: "mic busy",
    };
    await key(true);
    failStart();
    await tick();
    expect(phases()).toContain("error");
    // The hold is still down as far as the host knows, and the hook silenced
    // its release: the Esc must count as that release.
    backend.startFailure = null;
    await escape(true);
    await key(true);
    expect(calls("start_voice_typing")).toHaveLength(2);
  });

  it("an Esc during a start that fails leaves the error, not an Undo", async () => {
    let failStart = () => {};
    backend.startFailure = {
      gate: new Promise<void>((resolve) => {
        failStart = resolve;
      }),
      error: "mic busy",
    };
    fire("voicetyping://ptt", { down: true });
    await tick();
    await escape();
    failStart();
    await tick();
    expect(phases()).toContain("error");
    expect(phases()).not.toContain("cancelled");
    expect(last(armed())).toBe(false);
  });

  it("an Esc while the mic is still opening cuts it once it has", async () => {
    let opened = () => {};
    backend.startGate = new Promise<void>((resolve) => {
      opened = resolve;
    });
    fire("voicetyping://ptt", { down: true });
    await tick();
    await escape();
    expect(calls("stop_voice_typing")).toEqual([]);
    opened();
    await tick();
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
    expect(phases()).toContain("cancelled");
    await key(false);
    expect(calls("stop_voice_typing")).toHaveLength(1);
  });

  it("an idle Esc does nothing", async () => {
    await escape();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(phases()).toEqual([]);
  });

  /** Regression: Rust keeps Esc armed across a webview reload or a rebuilt
   *  main window, and the new host's shortcut call registered it again for a
   *  dictation it knew nothing about — Esc then did nothing in any app. */
  it("a fresh host hands Esc back before it applies the shortcut", async () => {
    const boot = bootCalls.map((c) => c[0]);
    expect(boot.indexOf("set_voice_typing_cancel_armed")).toBeLessThan(
      boot.indexOf("set_voice_typing_shortcut"),
    );
    expect(bootCalls.filter((c) => c[0] === "set_voice_typing_cancel_armed")).toEqual([
      ["set_voice_typing_cancel_armed", { armed: false, bare: true }],
    ]);
  });

  /** Regression: the Esc marked the dictation cancelled the moment it
   *  arrived, so the stop tap queued AHEAD of it (behind a slow mic open)
   *  read "cancelled" and started a fresh recording instead of stopping. */
  it("toggle mode: a stop tap queued before an Esc still stops, and the Esc cancels", async () => {
    mocks.settings.voiceTypingMode = "toggle";
    let opened = () => {};
    backend.startGate = new Promise<void>((resolve) => {
      opened = resolve;
    });
    await key(true); // the mic is still opening…
    await key(false);
    fire("voicetyping://ptt", { down: true }); // …the stop tap queues behind it,
    fire("voicetyping://cancel", { fromTrigger: false }); // then the Esc
    opened();
    await tick();
    expect(calls("start_voice_typing")).toHaveLength(1);
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
    expect(last(phases())).toBe("cancelled");
    expect(phases()).not.toContain("stop");

    await undo();
    finish(1, "0", "停下來再取消");
    await tick();
    expect(copied()).toEqual(["停下來再取消"]);
    expect(inserted()).toEqual([]);
  });

  it("the hosted cap does not override a cancel", async () => {
    await key(true);
    await escape();
    await tick(600_000);
    expect(phases()).not.toContain("limit");
    expect(calls("stop_voice_typing")).toEqual([{ tail: false }]);
  });
});

describe("voice-typing host: the clipboard after an insert", () => {
  it("leaves the dictation on the clipboard by default, and says so", async () => {
    await key(true);
    await key(false);
    finish(1, "0", "留在剪貼簿");
    await tick();
    expect(calls("insert_text")).toEqual([{ text: "留在剪貼簿", restoreClipboard: false }]);
    expect(dones()).toEqual([{ message: "ok-copied", text: "留在剪貼簿" }]);
  });

  it("asks Rust to put the clipboard back when the setting is on", async () => {
    mocks.settings.voiceTypingRestoreClipboard = true;
    await key(true);
    await key(false);
    finish(1, "0", "還原剪貼簿");
    await tick();
    expect(calls("insert_text")).toEqual([{ text: "還原剪貼簿", restoreClipboard: true }]);
    expect(dones()).toEqual([{ message: "ok", text: "還原剪貼簿" }]);
  });

  it("never claims the clipboard when the insert failed", async () => {
    await key(true);
    await key(false);
    const route = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "insert_text") throw new Error("clipboard is held by another process");
      return route(cmd, args);
    });
    finish(1, "0", "貼不上");
    await tick();
    expect(dones()).toEqual([{ message: "ok", text: "貼不上" }]);
  });
});

// The start gate: what a press does for each credential state, before the mic
// opens. A refused start shows its code on the overlay and invokes nothing.
describe("voice-typing start gate", () => {
  const errors = () =>
    mocks.emitted
      .filter((e) => e.name === "voicetyping://session")
      .map((e) => e.payload as { phase: string; message?: string })
      .filter((p) => p.phase === "error")
      .map((p) => p.message);

  it("refuses a missing credential with no-key", async () => {
    mocks.sttKey = "";
    await key(true);
    expect(errors()).toEqual(["no-key"]);
    expect(calls("start_voice_typing")).toEqual([]);
  });

  it("refuses a whitespace-only credential with no-key", async () => {
    mocks.sttKey = "  ";
    await key(true);
    expect(errors()).toEqual(["no-key"]);
  });

  it.each([
    ["missing", []],
    ["downloading", [{ id: "m1", installed: true, downloading: true }]],
    ["not installed", [{ id: "m1", installed: false, downloading: false }]],
  ])("refuses a local model that is %s with no-local-model", async (_, models) => {
    mocks.settings.transcriptionProvider = "local";
    mocks.settings.localSttModel = "m1";
    backend.localModels = models;
    await key(true);
    expect(errors()).toEqual(["no-local-model"]);
    expect(calls("start_voice_typing")).toEqual([]);
  });

  it("starts a ready local model, uncapped", async () => {
    mocks.settings.transcriptionProvider = "local";
    mocks.settings.localSttModel = "m1";
    backend.localModels = [{ id: "m1", installed: true, downloading: false }];
    await key(true);
    expect(errors()).toEqual([]);
    expect(calls("start_voice_typing")).toEqual([
      expect.objectContaining({ provider: "local", maxDurationSecs: null }),
    ]);
  });

  it("skips a polish Parley Cloud just refused, and says it went out as dictated", async () => {
    mocks.polish.on = true;
    mocks.polish.blocked = true;
    await key(true);
    await key(false);
    finish(1, "0", "這段話不會送去潤飾");
    await tick(300);
    expect(mocks.polish.run).not.toHaveBeenCalled();
    expect(phases()).not.toContain("polishing");
    expect(inserted()).toEqual(["這段話不會送去潤飾"]);
    expect(dones()).toEqual([{ message: "ok-copied-unpolished", text: "這段話不會送去潤飾" }]);
  });

  it("tells the polish what kind of app the text is going into", async () => {
    backend.targetApp = "com.apple.mail";
    mocks.polish.on = true;
    mocks.polish.run.mockResolvedValue({ text: "整理好的信", outcome: "polished" });
    await key(true);
    await key(false);
    finish(1, "0", "幫我回信說明天可以");
    await tick(300);
    expect(mocks.polish.run).toHaveBeenCalledWith(expect.objectContaining({ appContext: "email" }));
  });

  it("lets a per-app rule turn polish off for that app", async () => {
    backend.targetApp = "com.googlecode.iterm2";
    mocks.settings.voiceTypingPolishStyle = "tidy";
    mocks.settings.voiceTypingAppStyles = [{ app: "category:code", style: "off" }];
    mocks.polish.on = true;
    await key(true);
    await key(false);
    finish(1, "0", "git status 然後看一下");
    await tick(300);
    expect(mocks.polish.run).not.toHaveBeenCalled();
    expect(inserted()).toEqual(["git status 然後看一下"]);
  });

  it("lets a per-app rule switch the style for that app", async () => {
    backend.targetApp = "com.apple.mail";
    mocks.settings.voiceTypingPolishStyle = "off";
    mocks.settings.voiceTypingAppStyles = [{ app: "com.apple.mail", style: "faithful" }];
    mocks.polish.on = true;
    mocks.polish.run.mockResolvedValue({ text: "好的，明天見。", outcome: "polished" });
    await key(true);
    await key(false);
    finish(1, "0", "好的明天見喔");
    await tick(300);
    expect(mocks.polish.run).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ voiceTypingPolishStyle: "faithful" }),
      }),
    );
    expect(inserted()).toEqual(["好的，明天見。"]);
  });

  it("hands the polish the text already before the caret", async () => {
    backend.fieldContext = "今天和林子涵去爬山。";
    mocks.polish.on = true;
    mocks.polish.run.mockResolvedValue({ text: "然後子涵說還想再去。", outcome: "polished" });
    await key(true);
    await key(false);
    finish(1, "0", "然後紫涵說還想再去");
    await tick(300);
    expect(calls("read_field_context")).toHaveLength(1);
    expect(mocks.polish.run).toHaveBeenCalledWith(
      expect.objectContaining({ fieldContext: "今天和林子涵去爬山。" }),
    );
  });

  it("does not read the field when the setting is off", async () => {
    backend.fieldContext = "不該被讀到";
    mocks.settings.voiceTypingFieldContext = false;
    mocks.polish.on = true;
    mocks.polish.run.mockResolvedValue({ text: "好", outcome: "polished" });
    await key(true);
    await key(false);
    finish(1, "0", "隨便說一句話");
    await tick(300);
    expect(calls("read_field_context")).toEqual([]);
    expect(mocks.polish.run).toHaveBeenCalledWith(expect.objectContaining({ fieldContext: null }));
  });

  it("gives the polish no app hint when the app is unknown", async () => {
    backend.targetApp = "com.google.Chrome";
    mocks.polish.on = true;
    mocks.polish.run.mockResolvedValue({ text: "好", outcome: "polished" });
    await key(true);
    await key(false);
    finish(1, "0", "隨便說一句話");
    await tick(300);
    expect(mocks.polish.run).toHaveBeenCalledWith(expect.objectContaining({ appContext: null }));
  });

  it("warns a minute before the hosted cap, and not on a short dictation", async () => {
    await key(true);
    await tick(10_000);
    await key(false);
    finish(1, "0", "短的");
    await tick(600_000);
    expect(phases()).not.toContain("capSoon");

    await key(true);
    await tick(539_000);
    expect(phases()).not.toContain("capSoon");
    await tick(1_000);
    const warn = mocks.emitted.find(
      (e) => e.name === "voicetyping://session" && (e.payload as { phase: string }).phase === "capSoon",
    );
    expect(warn?.payload).toEqual({ phase: "capSoon", capInMs: 60_000 });
  });

  it("does not count down for BYOK, which has no cap", async () => {
    mocks.settings.transcriptionProvider = "soniox";
    await key(true);
    await tick(700_000);
    expect(phases()).not.toContain("capSoon");
  });

  it("sends the full start payload, capped for hosted Parley", async () => {
    await key(true);
    expect(calls("start_voice_typing")).toEqual([
      {
        provider: "parley",
        apiKey: "token",
        languageHints: [],
        vocabulary: [],
        inputDevice: null,
        relayUrl: "wss://relay.test/stt",
        model: null,
        maxDurationSecs: 600,
        audioId: expect.any(String),
      },
    ]);
  });

  it("does not cap a BYOK provider", async () => {
    mocks.settings.transcriptionProvider = "soniox";
    await key(true);
    expect(calls("start_voice_typing")).toEqual([
      expect.objectContaining({ provider: "soniox", maxDurationSecs: null }),
    ]);
  });
});
