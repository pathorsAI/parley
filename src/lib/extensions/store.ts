// The installed desktop extensions as the backend reports them, and the live
// sources extensions have added to the running meeting. One small store shared
// by Settings › Extensions, the action buttons and the live screen.

import { create } from "zustand";
import * as ipc from "../ipc/commands";
import type { ExtensionAction, ExtensionActionPlace, ExtensionInfo, LocalizedText } from "../ipc/commands";
import type { AppLanguage } from "../types";
import { log } from "../log";
import { isTauri } from "../platform";

/** A live source an extension attached to the running meeting. */
export interface ExtensionLiveSource {
  extensionId: string;
  streamId: string;
  kind: "transcript" | "audio";
  /** What the extension calls it ("Meet bot"). */
  label: string;
}

interface ExtensionsState {
  /** Null until first loaded (or outside Tauri). */
  extensions: ExtensionInfo[] | null;
  developerMode: boolean;
  /** Live sources of the recording meeting, by `ext:<id>` source label. */
  liveSources: Record<string, ExtensionLiveSource>;
  refresh: () => Promise<void>;
  apply: (list: ipc.ExtensionsList) => void;
  setLiveSource: (source: string, live: ExtensionLiveSource | null) => void;
  clearLiveSources: () => void;
}

export const useExtensions = create<ExtensionsState>((set) => ({
  extensions: null,
  developerMode: false,
  liveSources: {},
  refresh: async () => {
    if (!isTauri()) return;
    try {
      const list = await ipc.extensionsList();
      set({ extensions: list.extensions, developerMode: list.developerMode });
    } catch (error) {
      log.warn("extensions: list failed", { error: String(error) });
    }
  },
  apply: (list) => set({ extensions: list.extensions, developerMode: list.developerMode }),
  setLiveSource: (source, live) =>
    set((s) => {
      const next = { ...s.liveSources };
      if (live) next[source] = live;
      else delete next[source];
      return { liveSources: next };
    }),
  clearLiveSources: () => set({ liveSources: {} }),
}));

/** Text from a manifest in the app's language (the other one if it is empty). */
export function localized(text: Partial<LocalizedText> | string | null | undefined, language: AppLanguage): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  const first = language === "en" ? text.en : text["zh-TW"];
  return (first || text.en || text["zh-TW"] || "").trim();
}

/** A button an enabled, running extension shows at `place`. */
export interface PlacedAction {
  extension: ExtensionInfo;
  action: ExtensionAction;
}

/** Every action declared for `place` by an enabled, running extension. */
export function actionsAt(extensions: readonly ExtensionInfo[] | null, place: ExtensionActionPlace): PlacedAction[] {
  if (!extensions) return [];
  return extensions
    .filter((e) => e.enabled && e.state === "running")
    .flatMap((extension) =>
      extension.actions.filter((a) => a.on === place).map((action) => ({ extension, action })),
    );
}

/** The display name of the extension behind an `ext:<id>` source. */
export function extensionName(
  extensions: readonly ExtensionInfo[] | null,
  extensionId: string,
  language: AppLanguage,
): string {
  const ext = extensions?.find((e) => e.id === extensionId);
  return ext ? localized(ext.name, language) : extensionId;
}

/**
 * The first field `action.requires` names that the button's context lacks
 * (missing, null or an empty string/list), else null. Draft actions look on
 * `context.draft`; the others on the context itself.
 */
export function missingRequirement(
  action: Pick<ExtensionAction, "requires" | "on">,
  context: { on: ExtensionActionPlace; draft?: object } & Record<string, unknown>,
): string | null {
  const target: Record<string, unknown> =
    action.on === "draft" ? ((context.draft ?? {}) as Record<string, unknown>) : context;
  for (const field of action.requires ?? []) {
    const value = target[field];
    const empty =
      value == null ||
      (typeof value === "string" && value.trim() === "") ||
      (Array.isArray(value) && value.length === 0);
    if (empty) return field;
  }
  return null;
}
