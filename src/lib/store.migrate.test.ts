import { describe, it, expect, afterEach, vi } from "vitest";
import {
  ALL_HINT_IDS,
  DEFAULT_GETTING_STARTED,
  PERSIST_VERSION,
  migratePersistedState,
  migrateVoiceTypingPolishStyle,
  mergePersistedState,
  useStore,
} from "./store";
import { PERSIST_OPTIONS } from "./store/persistence";
import type { Settings } from "./types";

// The persist `migrate` + `merge` pair: what a user's saved localStorage turns
// into when a new build starts. Exercised directly as pure functions — the
// node test environment has no localStorage for zustand to hydrate from.

afterEach(() => vi.useRealTimers());

type Persisted = { settings: Partial<Settings>; cloudAuth?: unknown };
const current = () => useStore.getState();

describe("persist version", () => {
  it("is 4", () => {
    expect(PERSIST_VERSION).toBe(4);
  });
});

describe("migratePersistedState v3 → v4", () => {
  it("an existing onboarded user never sees the checklist or hints", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const out = migratePersistedState({ settings: { onboarded: true, userName: "Ann" } }, 3) as Persisted;
    expect(out.settings.gettingStarted).toEqual({ ...DEFAULT_GETTING_STARTED, dismissedAt: 1_700_000_000_000 });
    expect(out.settings.hintsSeen).toHaveLength(5);
    expect(new Set(out.settings.hintsSeen)).toEqual(new Set(ALL_HINT_IDS));
    expect(out.settings.userName).toBe("Ann");
  });

  it("a user who never finished the wizard gets the defaults", () => {
    for (const onboarded of [false, undefined]) {
      const persisted = { settings: { onboarded, userName: "Bo" } };
      const out = migratePersistedState(persisted, 3) as Persisted;
      expect(out.settings.gettingStarted).toBeUndefined();
      expect(out.settings.hintsSeen).toBeUndefined();

      const merged = mergePersistedState(out, current());
      expect(merged.settings.gettingStarted).toEqual(DEFAULT_GETTING_STARTED);
      expect(merged.settings.hintsSeen).toEqual([]);
      expect(merged.settings.userName).toBe("Bo");
    }
  });

  it("survives the full migrate → merge path for an onboarded user", () => {
    const out = migratePersistedState({ settings: { onboarded: true } }, 3);
    const merged = mergePersistedState(out, current());
    expect(merged.settings.gettingStarted.dismissedAt).toEqual(expect.any(Number));
    expect(merged.settings.hintsSeen).toHaveLength(5);
  });

  it("tolerates a v3 payload with no settings", () => {
    expect(() => migratePersistedState(undefined, 3)).not.toThrow();
    const merged = mergePersistedState(migratePersistedState({}, 3), current());
    expect(merged.settings.gettingStarted).toEqual(DEFAULT_GETTING_STARTED);
  });

  it("drops pre-v3 state, as zustand did before a migrate existed", () => {
    expect(migratePersistedState({ settings: { onboarded: true } }, 2)).toBeUndefined();
  });
});

describe("mergePersistedState backfill", () => {
  it("fills gettingStarted + hintsSeen when missing", () => {
    const merged = mergePersistedState({ settings: { onboarded: true } }, current());
    expect(merged.settings.gettingStarted).toEqual(DEFAULT_GETTING_STARTED);
    expect(merged.settings.hintsSeen).toEqual([]);
  });

  it("fills missing checklist keys and keeps the saved ones", () => {
    const merged = mergePersistedState(
      { settings: { gettingStarted: { recorded: true, dismissedAt: 42 } as never } },
      current(),
    );
    expect(merged.settings.gettingStarted).toEqual({ ...DEFAULT_GETTING_STARTED, recorded: true, dismissedAt: 42 });
  });

  it("falls back to defaults for a malformed shape", () => {
    const merged = mergePersistedState(
      { settings: { gettingStarted: "nope" as never, hintsSeen: "nope" as never } },
      current(),
    );
    expect(merged.settings.gettingStarted).toEqual(DEFAULT_GETTING_STARTED);
    expect(merged.settings.hintsSeen).toEqual([]);
  });

  it("keeps saved hints", () => {
    const merged = mergePersistedState({ settings: { hintsSeen: ["replay.seek"] } }, current());
    expect(merged.settings.hintsSeen).toEqual(["replay.seek"]);
  });

  it("handles nothing persisted at all", () => {
    const merged = mergePersistedState(undefined, current());
    expect(merged.settings.gettingStarted).toEqual(DEFAULT_GETTING_STARTED);
    expect(merged.settings.hintsSeen).toEqual([]);
  });
});

// Cloud or Local arrived after people had already onboarded: their saved state
// picks the route it was effectively on, and nobody is sent back through the
// wizard for it. (The test build is the cloud edition.)
describe("setupMode backfill", () => {
  it("an onboarded user on Parley's hosted transcription becomes cloud, still onboarded", () => {
    const merged = mergePersistedState({ settings: { onboarded: true, transcriptionProvider: "parley" } }, current());
    expect(merged.settings.setupMode).toBe("cloud");
    expect(merged.settings.onboarded).toBe(true);
  });

  it("an onboarded user on their own key or an on-device model becomes local", () => {
    for (const transcriptionProvider of ["soniox", "local"] as const) {
      const merged = mergePersistedState({ settings: { onboarded: true, transcriptionProvider } }, current());
      expect(merged.settings.setupMode).toBe("local");
      expect(merged.settings.onboarded).toBe(true);
    }
  });

  it("keeps a saved route, and ignores a malformed one", () => {
    const kept = mergePersistedState({ settings: { setupMode: "local", transcriptionProvider: "parley" } }, current());
    expect(kept.settings.setupMode).toBe("local");
    const bad = mergePersistedState(
      { settings: { setupMode: "hybrid" as never, transcriptionProvider: "parley" } },
      current(),
    );
    expect(bad.settings.setupMode).toBe("cloud");
  });
});

// The on/off "AI polish" switch became a three-way style. Nobody's polish may
// change behind their back: off stays off, on becomes exactly what "on" did.
describe("voice typing polish style migration", () => {
  it("maps the old switch: off → off, on → tidy", () => {
    expect(migrateVoiceTypingPolishStyle({ voiceTypingPolishStyle: "faithful" })).toBe("faithful");
    expect(migrateVoiceTypingPolishStyle({ voiceTypingPolish: false })).toBe("off");
    expect(migrateVoiceTypingPolishStyle({ voiceTypingPolish: true })).toBe("tidy");
  });

  it("defaults a never-set switch to tidy", () => {
    expect(migrateVoiceTypingPolishStyle({})).toBe("tidy");
  });

  it("keeps a chosen style over a stale switch", () => {
    expect(
      migrateVoiceTypingPolishStyle({ voiceTypingPolishStyle: "concise", voiceTypingPolish: false }),
    ).toBe("concise");
    expect(
      migrateVoiceTypingPolishStyle({ voiceTypingPolishStyle: "off", voiceTypingPolish: true }),
    ).toBe("off");
  });

  it("falls back to the switch for a style it does not know", () => {
    expect(migrateVoiceTypingPolishStyle({ voiceTypingPolishStyle: "shouty" })).toBe("tidy");
    expect(
      migrateVoiceTypingPolishStyle({ voiceTypingPolishStyle: "shouty", voiceTypingPolish: false }),
    ).toBe("off");
  });

  it("migrates on rehydrate and drops the retired key", () => {
    const off = mergePersistedState(
      { settings: { voiceTypingPolish: false } as Partial<Settings> },
      current(),
    );
    expect(off.settings.voiceTypingPolishStyle).toBe("off");
    expect("voiceTypingPolish" in off.settings).toBe(false);

    const on = mergePersistedState(
      { settings: { voiceTypingPolish: true } as Partial<Settings> },
      current(),
    );
    expect(on.settings.voiceTypingPolishStyle).toBe("tidy");

    expect(mergePersistedState(undefined, current()).settings.voiceTypingPolishStyle).toBe("tidy");
  });
});

describe("retired evaluation templates", () => {
  // Saved by a build that still had the template library: the active set is
  // the user's and must come back untouched; the library itself is dropped.
  const evaluations = [
    { id: "my-eval", name: "Mine", description: "custom", prompt: "look for mine" },
    { id: "other", name: "Other", description: "", prompt: "look for other" },
  ];
  const legacy = {
    settings: {
      language: "en",
      onboarded: true,
      evaluations,
      evalTemplates: [
        { id: "tpl-sales", name: "Sales", builtin: true, evals: [] },
        { id: "custom-tpl", name: "Custom", evals: evaluations },
      ],
    } as Partial<Settings>,
  };

  it("loads a legacy state, keeps evaluations as stored, and drops the library", () => {
    const merged = mergePersistedState(
      migratePersistedState(structuredClone(legacy), PERSIST_VERSION),
      current(),
    );
    expect(merged.settings.evaluations).toEqual(evaluations);
    expect(merged.evaluations.map((e) => e.id)).toEqual(["my-eval", "other"]);
    expect("evalTemplates" in merged.settings).toBe(false);
  });

  it("never writes the library back", () => {
    const merged = mergePersistedState(structuredClone(legacy), current());
    const saved = JSON.parse(JSON.stringify(PERSIST_OPTIONS.partialize(merged)));
    expect(saved.settings).not.toHaveProperty("evalTemplates");
    expect(saved.settings.evaluations).toEqual(evaluations);
  });

  it("does not ship a library to new users", () => {
    expect("evalTemplates" in mergePersistedState(undefined, current()).settings).toBe(false);
  });
});

describe("saved meeting drafts", () => {
  const draft = {
    id: "d1",
    title: "週會",
    meetingAt: Date.UTC(2026, 9, 30, 6, 0),
    meetingEndAt: null,
    reminderLeadMin: 5,
    remindedFor: null,
    meetingContext: "名單",
    meetingBatna: "",
    meetingTarget: "",
    meetingFloor: "",
    todos: [],
    playbook: {
      branches: [{ id: "b1", when: "太貴", then: "問他跟誰比" }],
      topics: [],
    },
    meetingFolderId: null,
    meetingOrgShare: null,
    updatedAt: 1,
  };

  it("come back on the next launch", () => {
    const restored = mergePersistedState({ settings: {}, drafts: [draft] }, current());
    expect(restored.drafts).toEqual([draft]);
  });

  it("saved before playbooks existed come back with the empty one", () => {
    const { playbook: _none, ...old } = draft;
    const restored = mergePersistedState({ settings: {}, drafts: [old] }, current());
    expect(restored.drafts).toEqual([{ ...old, playbook: { branches: [], topics: [] } }]);
  });

  it("whose playbook still has questions get them as unticked agenda items", () => {
    const legacy = {
      ...draft,
      todos: [{ id: "a1", text: "預算多少？", done: true }],
      playbook: {
        ...draft.playbook,
        questions: [
          { id: "q1", text: " 預算多少？ " },
          { id: "q2", text: "什麼時候要決定？" },
        ],
      },
    };
    const restored = mergePersistedState({ settings: {}, drafts: [legacy] }, current());
    expect(restored.drafts).toEqual([
      {
        ...draft,
        todos: [
          { id: "a1", text: "預算多少？", done: true },
          { id: "q2", text: "什麼時候要決定？", done: false },
        ],
      },
    ]);
  });

  it("with a malformed playbook keep its well-formed items", () => {
    const restored = mergePersistedState(
      { settings: {}, drafts: [{ ...draft, playbook: { questions: "x", branches: [{ id: "b1", when: "太貴" }], topics: [{ id: "t1", text: " 擴點 " }] } }] },
      current(),
    );
    expect(restored.drafts[0].playbook).toEqual({ branches: [], topics: [{ id: "t1", text: "擴點" }] });
  });

  it("drop anything malformed", () => {
    const restored = mergePersistedState(
      { settings: {}, drafts: [draft, { id: 3 }, null, { ...draft, id: "d2", meetingAt: "soon" }] },
      current(),
    );
    expect(restored.drafts.map((d) => d.id)).toEqual(["d1"]);
    expect(mergePersistedState({ settings: {} }, current()).drafts).toEqual([]);
  });
});
