// What the store persists ("parley-settings" in localStorage: settings + the
// cloud sign-in), and how an older saved shape becomes today's on rehydrate.

import type {
  AppLanguage,
  Evaluation,
  EvalDef,
  GettingStartedState,
  HintId,
  LlmProvider,
  ProviderModels,
  ReasoningEffort,
  Settings,
  VoiceTypingPolishStyle,
} from "../types";
import { createJSONStorage, type PersistStorage, type StorageValue } from "zustand/middleware";
import type { CloudAuth } from "../cloud/types";
import { isMac } from "../platform";
import { buildBuiltinEvalLabels, defaultEvalDefs, evalsFromDefs } from "../evaluations/presets";
import { reconcileTemplates } from "../templates";
import { buildPresetTodoTemplates } from "../todoTemplates";
import {
  ALL_HINT_IDS,
  DEFAULT_GETTING_STARTED,
  DEFAULT_SETTINGS,
  DEFAULT_VOICE_TYPING_SHORTCUT,
  tFor,
} from "./defaults";
import { sanitizeAppStyleRules } from "../voiceTyping/appStyle";
import type { ParleyState } from "./types";
import type { MeetingDraft } from "./prep";
import { normalizePlaybook, withLegacyQuestions } from "../meeting/playbook";
import { sanitizeMutedApps } from "../meeting/detect";
import { normalizeLaneSelections } from "../ai/laneSelection";
import { CLOUD_ENABLED } from "../flags";
import { resolveSetupMode } from "../onboarding/setupMode";

/**
 * #131: map legacy single-provider settings (provider + {ask,eval} model roles)
 * onto the per-workload lanes. Realtime inherits the old ask model (the faster
 * of the two), deep inherits eval — live gets faster and reports get stronger
 * without user action. Already-migrated shapes pass through untouched.
 * Exported for tests.
 */
export function migrateLlmSettings(
  p: Partial<Settings>
): Pick<Settings, "llmProviders" | "models" | "reasoningEffort"> {
  const legacy = p as Omit<Partial<Settings>, "models" | "reasoningEffort"> & {
    provider?: LlmProvider;
    reasoningEffort?: unknown;
    models?: Record<string, { ask?: string; eval?: string; realtime?: string; deep?: string }>;
  };
  const llmProviders: Settings["llmProviders"] =
    p.llmProviders ??
    (legacy.provider
      ? { realtime: legacy.provider, deep: legacy.provider }
      : DEFAULT_SETTINGS.llmProviders);
  const models: Record<LlmProvider, ProviderModels> = { ...DEFAULT_SETTINGS.models };
  for (const [prov, m] of Object.entries(legacy.models ?? {})) {
    if (!m || !(prov in models)) continue;
    const key = prov as LlmProvider;
    if (typeof m.realtime === "string" && typeof m.deep === "string") {
      models[key] = { realtime: m.realtime, deep: m.deep };
    } else if (typeof m.ask === "string" && typeof m.eval === "string") {
      models[key] = { realtime: m.ask, deep: m.eval };
    }
  }
  const persistedReasoning = legacy.reasoningEffort as
    | string
    | { ask?: ReasoningEffort; eval?: ReasoningEffort; realtime?: ReasoningEffort; deep?: ReasoningEffort }
    | undefined;
  const reasoningEffort: Settings["reasoningEffort"] =
    typeof persistedReasoning === "string"
      ? { realtime: persistedReasoning as ReasoningEffort, deep: persistedReasoning as ReasoningEffort }
      : {
          realtime:
            persistedReasoning?.realtime ?? persistedReasoning?.ask ?? DEFAULT_SETTINGS.reasoningEffort.realtime,
          deep: persistedReasoning?.deep ?? persistedReasoning?.eval ?? DEFAULT_SETTINGS.reasoningEffort.deep,
        };
  return { llmProviders, models, reasoningEffort };
}

/** The trigger ids that only macOS can deliver: `alt-space` (the old universal
 *  default) plus the two modifier keys a PC keyboard doesn't have. Right Ctrl
 *  (`right-control`) and right Alt (`right-option`) are NOT here: Windows
 *  holds those through a low-level keyboard hook (#462). */
const MAC_ONLY_SHORTCUTS: ReadonlySet<string> = new Set(["alt-space", "fn", "right-command"]);

/**
 * Move a Windows install off a trigger it can never fire.
 *
 * Voice typing shipped macOS-only, but `voiceTypingShortcut` was persisted on
 * every platform — so an existing Windows install already has `alt-space`
 * saved, written by the old default. On Windows that chord is the native
 * window system menu, so honouring it would leave upgraders with dictation
 * that silently does nothing. This is safe precisely because it cannot
 * overwrite a real choice: the Settings pane that edits this value was hidden
 * on Windows until now, so no Windows user has ever picked any of these ids —
 * they could only arrive from the old default or from settings synced off a
 * Mac. A combo the user recorded themselves is left alone, and so is right
 * Ctrl / right Alt, which Windows can now hold as well.
 *
 * Exported for tests.
 */
export function migrateVoiceTypingShortcut(
  saved: Settings["voiceTypingShortcut"] | undefined,
): Settings["voiceTypingShortcut"] {
  if (saved === undefined) return DEFAULT_VOICE_TYPING_SHORTCUT;
  if (isMac()) return saved;
  return MAC_ONLY_SHORTCUTS.has(saved) ? DEFAULT_VOICE_TYPING_SHORTCUT : saved;
}

const POLISH_STYLES: readonly VoiceTypingPolishStyle[] = ["off", "faithful", "tidy", "concise"];

/**
 * The polish style a persisted settings blob amounts to.
 *
 * The on/off `voiceTypingPolish` switch became a three-way style. A recognised
 * `voiceTypingPolishStyle` wins; without one the old switch decides — off stays
 * off, and on (or never set, which defaulted to on) becomes `tidy`, which is
 * exactly what "on" used to do. Mirrors iOS's `PolishStyle.resolve`.
 *
 * Exported for tests.
 */
export function migrateVoiceTypingPolishStyle(saved: {
  voiceTypingPolishStyle?: unknown;
  voiceTypingPolish?: unknown;
}): VoiceTypingPolishStyle {
  const style = saved.voiceTypingPolishStyle;
  if (typeof style === "string" && (POLISH_STYLES as readonly string[]).includes(style)) {
    return style as VoiceTypingPolishStyle;
  }
  return saved.voiceTypingPolish === false ? "off" : "tidy";
}

/** Fold a persisted (possibly partial or malformed) checklist over the defaults. */
function backfillGettingStarted(saved: unknown): GettingStartedState {
  if (!saved || typeof saved !== "object") return { ...DEFAULT_GETTING_STARTED };
  const g = saved as Partial<Record<keyof GettingStartedState, unknown>>;
  const flag = (v: unknown) => v === true;
  return {
    recorded: flag(g.recorded),
    filed: flag(g.filed),
    replayed: flag(g.replayed),
    handedOff: flag(g.handedOff),
    dismissedAt: typeof g.dismissedAt === "number" ? g.dismissedAt : null,
  };
}

/**
 * Relabel built-in evaluations to `language`, keeping any custom (non-built-in
 * id) evaluation exactly as saved. Shared by rehydrate and the language switch.
 */
export function relabelBuiltinEvals<T extends Pick<Evaluation, "id" | "name" | "description">>(
  evals: readonly T[],
  language: AppLanguage,
): T[] {
  const labels = buildBuiltinEvalLabels(tFor(language));
  return evals.map((e) => {
    const label = labels.get(e.id);
    return label ? { ...e, name: label.name, description: label.description } : e;
  });
}

/** Is a persisted template list today's shape: objects carrying an array under `field`? */
function isTemplateList(value: unknown, field: "items" | "evals"): boolean {
  return (
    Array.isArray(value) &&
    value.every((t) => t && typeof t === "object" && Array.isArray((t as Record<string, unknown>)[field]))
  );
}

/** Persist schema version. v4 added `gettingStarted` + `hintsSeen`. */
export const PERSIST_VERSION = 4;

/**
 * zustand-persist `migrate`, run when the stored version differs from
 * {@link PERSIST_VERSION}.
 *
 * - v3 → v4: someone who already finished (or skipped) the old wizard is an
 *   existing user. They must never see the getting-started checklist or the
 *   one-time hints, so both are pre-closed. New users (onboarded false or
 *   missing) keep the defaults, which `merge` backfills.
 * - Anything older than v3 had no `migrate` before this one existed, so zustand
 *   dropped it and started from defaults. That is preserved by returning
 *   undefined, which `merge` treats as "nothing persisted".
 *
 * Exported for tests.
 */
export function migratePersistedState(persisted: unknown, version: number): unknown {
  if (version < 3) return undefined;
  if (version < 4) {
    const state = (persisted ?? {}) as { settings?: Partial<Settings> };
    const settings = state.settings;
    if (settings?.onboarded === true) {
      return {
        ...state,
        settings: {
          ...settings,
          gettingStarted: { ...DEFAULT_GETTING_STARTED, dismissedAt: Date.now() },
          hintsSeen: [...ALL_HINT_IDS],
        },
      };
    }
    return state;
  }
  return persisted;
}

/**
 * zustand-persist `merge`: backfill any settings fields missing from older
 * persisted state (runs after {@link migratePersistedState}). Exported for tests.
 */
/** Saved meeting drafts from a persisted payload (anything malformed is
 *  dropped, so a bad entry can't take the store down). A draft saved before
 *  playbooks existed comes back with the empty one; one whose playbook still
 *  carries questions gets them as unticked agenda items. */
export function restoredDrafts(persisted: unknown): MeetingDraft[] {
  const raw = (persisted as { drafts?: unknown } | undefined)?.drafts;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (d): d is MeetingDraft =>
        !!d &&
        typeof d === "object" &&
        typeof (d as MeetingDraft).id === "string" &&
        Array.isArray((d as MeetingDraft).todos) &&
        ((d as MeetingDraft).meetingAt === null || typeof (d as MeetingDraft).meetingAt === "number"),
    )
    .map((d) => ({
      ...d,
      todos: withLegacyQuestions(d.todos, d.playbook),
      playbook: normalizePlaybook(d.playbook),
    }));
}

export function mergePersistedState(persisted: unknown, current: ParleyState): ParleyState {
  const persistedSettings =
    (
      persisted as
        | { settings?: Partial<Settings> & { voiceTypingPolish?: unknown; evalTemplates?: unknown } }
        | undefined
    )?.settings ?? {};
  // The retired on/off polish switch is read once, below, and not carried
  // forward into the live settings. The retired evaluation-template library is
  // dropped outright: the active set (`evaluations`) is all that survives.
  const { voiceTypingPolish: legacyPolish, evalTemplates: _retiredEvalTemplates, ...p } = persistedSettings;
  // Template shapes changed over time; fall back to defaults if the
  // persisted value is an old shape (e.g. todoTemplates used to be string[]).
  const validTodoTpls = isTemplateList(p.todoTemplates, "items");
  const { llmProviders, models, reasoningEffort } = migrateLlmSettings(p);

  // Resolve built-in templates into the persisted language so they match
  // the UI on rehydrate.
  const language = (p.language as AppLanguage) ?? DEFAULT_SETTINGS.language;
  const t = tFor(language);

  // Relabel built-in active evaluations to the persisted language too,
  // keeping any custom (non-built-in id) evaluations as saved.
  const persistedEvals: EvalDef[] = (p.evaluations as Settings["evaluations"]) ?? defaultEvalDefs(t);
  const relabeledEvals = relabelBuiltinEvals(persistedEvals, language);

  // Layout presets were renamed in the live-screen redesign; map the old
  // values so persisted states land on the closest new posture.
  const rawLayout = p.layout as string | undefined;
  const layout: Settings["layout"] =
    rawLayout === "transcript" ? "transcript" : DEFAULT_SETTINGS.layout;

  const cloudAuth = (persisted as { cloudAuth?: CloudAuth } | undefined)?.cloudAuth ?? null;
  return {
    ...current,
    drafts: restoredDrafts(persisted),
    settings: normalizeLaneSelections({
      ...DEFAULT_SETTINGS,
      ...p,
      layout,
      // Windows never had a way to choose this, so a mac-only trigger in
      // persisted state is stale default, not intent — see
      // migrateVoiceTypingShortcut.
      voiceTypingShortcut: migrateVoiceTypingShortcut(p.voiceTypingShortcut),
      // The on/off switch became a style: off → off, on → tidy.
      voiceTypingPolishStyle: migrateVoiceTypingPolishStyle({
        voiceTypingPolishStyle: p.voiceTypingPolishStyle,
        voiceTypingPolish: legacyPolish,
      }),
      // Hand-edited or older files: malformed rules are dropped.
      voiceTypingAppStyles: sanitizeAppStyleRules(p.voiceTypingAppStyles),
      voiceTypingKeepRecordings: (["7d", "24h", "off"] as const).includes(
        p.voiceTypingKeepRecordings as never,
      )
        ? (p.voiceTypingKeepRecordings as Settings["voiceTypingKeepRecordings"])
        : "7d",
      voiceTypingPasteLastShortcut:
        typeof p.voiceTypingPasteLastShortcut === "string" ? p.voiceTypingPasteLastShortcut : "",
      llmProviders,
      // Cloud or Local: a saved choice stands; a state from before the setting
      // existed derives it once from its transcription provider (hosted →
      // cloud), and the OSS build is always local. `onboarded` is untouched,
      // so nobody is sent back through the wizard for it.
      setupMode: resolveSetupMode(p, CLOUD_ENABLED),
      // Per-provider models, legacy {ask,eval} roles already remapped;
      // providers missing from persisted state keep their defaults.
      models,
      // Backfill delivery-coaching toggles for states saved before they existed.
      delivery: { ...DEFAULT_SETTINGS.delivery, ...p.delivery },
      reasoningEffort,
      // Fold latest built-in templates over persisted ones, keeping customs.
      todoTemplates: reconcileTemplates(
        buildPresetTodoTemplates(t),
        validTodoTpls ? p.todoTemplates! : []
      ),
      // Backfill checklist flags / seen hints for states saved before them.
      gettingStarted: backfillGettingStarted(p.gettingStarted),
      hintsSeen: Array.isArray(p.hintsSeen)
        ? p.hintsSeen.filter((h): h is HintId => typeof h === "string")
        : [],
      meetingDetectEnabled:
        typeof p.meetingDetectEnabled === "boolean" ? p.meetingDetectEnabled : DEFAULT_SETTINGS.meetingDetectEnabled,
      meetingDetectMutedApps: sanitizeMutedApps(p.meetingDetectMutedApps),
    }, DEFAULT_SETTINGS.llmProviders, { cloudEnabled: CLOUD_ENABLED, signedIn: !!cloudAuth }),
    evaluations: evalsFromDefs(relabeledEvals),
    // Restore the persisted cloud sign-in (re-validated on startup).
    cloudAuth,
  };
}

/** What the store persists: settings + the cloud sign-in — transcript/eval
 *  state is per-session. Saved meeting drafts ride along: 即將開始 and their
 *  reminders survive a restart. */
function partializePersisted(state: ParleyState) {
  return {
    settings: state.settings,
    cloudAuth: state.cloudAuth,
    drafts: state.drafts,
  };
}

type PersistedSlice = ReturnType<typeof partializePersisted>;

/** The store's persist options are typed over an `unknown` persisted state
 *  (migrate/merge take raw saved JSON), so the storages are too. */
type ParleyStorage = PersistStorage<unknown>;

/**
 * Wrap a storage so a write whose persisted slices are all reference-equal to
 * the last ones written is dropped. zustand-persist writes (stringifying the
 * whole slice) on EVERY store `set` — playhead ticks every 200 ms included —
 * though only settings / cloudAuth / drafts end up in the payload. Those slices
 * are only ever replaced, never mutated in place, so the same references mean
 * the same bytes. Reads and removals pass straight through.
 */
function skipUnchangedWrites(inner: ParleyStorage | undefined): ParleyStorage | undefined {
  if (!inner) return undefined;
  let last: { version: number | undefined; state: Partial<PersistedSlice> } | undefined;
  return {
    getItem: (name) => inner.getItem(name),
    setItem: (name, value) => {
      const state = (value.state ?? {}) as Partial<PersistedSlice>;
      if (
        last &&
        last.version === value.version &&
        last.state.settings === state.settings &&
        last.state.cloudAuth === state.cloudAuth &&
        last.state.drafts === state.drafts
      ) {
        return;
      }
      last = { version: value.version, state };
      return inner.setItem(name, value);
    },
    removeItem: (name) => {
      last = undefined;
      return inner.removeItem(name);
    },
  };
}

/** `localStorage`, or a throw where there is none (unit tests under Node):
 *  createJSONStorage turns the throw into "no persistence", which is what
 *  reading `window.localStorage` there used to do. */
function browserStorage(): Storage {
  const storage = globalThis.localStorage;
  if (!storage) throw new Error("localStorage is unavailable");
  return storage;
}

/** The zustand `persist` options, unchanged since v4: one localStorage key
 *  holding settings + the cloud sign-in — transcript/eval state is per-session. */
export const PERSIST_OPTIONS = {
  name: "parley-settings",
  version: PERSIST_VERSION,
  migrate: migratePersistedState,
  partialize: partializePersisted,
  // zustand's default storage (`localStorage` as JSON), minus the writes that
  // would store exactly what is already there.
  storage: skipUnchangedWrites(createJSONStorage(browserStorage)),
  // Backfill any settings fields missing from older persisted state.
  merge: mergePersistedState,
};

/**
 * The persisted store for a window that only READS it: hydrates from the shared
 * localStorage key like any window, but never writes back. Every window has its
 * own copy of the store, persisted under the same key, and each write is the
 * window's WHOLE persisted slice — so a secondary window writing its stale copy
 * of the drafts would undo the main window's, and the two would answer each
 * other's `storage` events forever (a meeting window and the main window did
 * exactly that whenever a draft changed mid-meeting: tens of thousands of
 * settings re-applies a minute, the main window's renderer pegged, its live
 * features starved). Only the main window, which owns the drafts and the
 * session, and the Settings window, which edits the settings, write.
 *
 * Built by hand rather than with createJSONStorage so a dropped write costs
 * nothing: createJSONStorage would still stringify the whole slice on every
 * store `set` before handing it to a no-op setItem.
 */
export const READ_ONLY_STORAGE: ParleyStorage = {
  getItem: (name) => {
    const raw = globalThis.localStorage.getItem(name);
    return raw === null ? null : (JSON.parse(raw) as StorageValue<unknown>);
  },
  setItem: () => {},
  removeItem: () => {},
};
