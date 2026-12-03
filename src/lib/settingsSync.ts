import { setSettingsBroadcaster, useStore, type SettingsCategory } from "./store";
import { isTauri } from "./tauriEvents";
import { log } from "./log";
import type { Settings } from "./types";
import type { CloudAuth } from "./cloud/types";
import { fitWindowSize } from "./windowBounds";
import { emitEvent, listenEvent, type UnlistenFn } from "./ipc/events";

const SETTINGS_EVENT = "settings://updated";

/** Deep-link broadcast for an ALREADY-open Settings window: the payload is the
 *  nav category to jump to (a fresh window gets it via the URL hash instead). */
export const SETTINGS_NAVIGATE_EVENT = "settings://navigate";

/**
 * Open (or focus) the dedicated Settings window. It loads the same bundle at the
 * `#settings` hash (optionally `#settings/<category>` to land on a specific nav
 * panel), which main.tsx routes to <SettingsApp/>. Falls back to a hash
 * navigation when not running under Tauri (plain browser dev).
 */
export async function openSettingsWindow(category?: SettingsCategory): Promise<void> {
  const hash = category ? `settings/${category}` : "settings";
  if (!isTauri()) {
    globalThis.location.hash = hash;
    return;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel("settings");
  log.info("settings: open window", { existing: !!existing, category });
  if (existing) {
    await existing.setFocus();
    if (category) await emitEvent(SETTINGS_NAVIGATE_EVENT, category);
    return;
  }
  // 880x760 was chosen on a Mac. On a Windows display at 150% scaling that is
  // taller than the work area, and the 520px minimum then stops the user
  // dragging the bottom edge back on screen — hence the clamp, and `center` so
  // a clamped window still has an origin inside the display.
  const win = new WebviewWindow("settings", {
    url: `index.html#${hash}`,
    title: "Parley Settings",
    ...(await fitWindowSize({ width: 880, height: 760, minWidth: 720, minHeight: 520 })),
    center: true,
    resizable: true,
  });
  win.once("tauri://error", (e) => log.error("settings: window error", { error: String(e) }));
}

/** Broadcast updated settings so the main window can apply them live. */
export async function broadcastSettings(settings: Settings): Promise<void> {
  if (!isTauri()) return;
  await emitEvent(SETTINGS_EVENT, settings);
}

/**
 * Make THIS window the one that broadcasts: from now on every store
 * `updateSettings` here sends its result to the other windows. Installed once,
 * by the Settings window — the window settings are edited in. Every other
 * window only listens ({@link listenForSettings}), and what it applies never
 * broadcasts back.
 */
export function installSettingsBroadcast(): void {
  setSettingsBroadcaster(broadcastSettings);
}

/** localStorage key zustand persists settings under (see store `persist` name). */
const PERSIST_KEY = "parley-settings";

/** Pull settings out of a zustand-persist localStorage payload, if present. */
function settingsFromPersist(raw: string | null): Settings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { state?: { settings?: Settings } };
    return parsed?.state?.settings ?? null;
  } catch {
    return null;
  }
}

/** Pull the cloud sign-in out of the same persist payload (synced cross-window). */
function cloudAuthFromPersist(raw: string | null): CloudAuth | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { state?: { cloudAuth?: CloudAuth | null } };
    return parsed?.state?.cloudAuth ?? null;
  } catch {
    return null;
  }
}

/**
 * Main-window listener: apply settings pushed from the settings window. Uses two
 * channels for resilience:
 *  1. A Tauri `settings://updated` event — instant, but a single listener that
 *     can be torn down by HMR/StrictMode during dev.
 *  2. The native `storage` event — fires in THIS window whenever the settings
 *     window writes the shared localStorage (both windows are same-origin). This
 *     survives listener teardown and window reloads, so settings stay in sync
 *     even if the Tauri listener is briefly gone.
 */
export async function listenForSettings(): Promise<UnlistenFn> {
  // Channel 2: cross-window localStorage updates. Available in plain browser dev
  // and under Tauri (settings + main windows share the same origin/localStorage).
  const onStorage = (e: StorageEvent) => {
    if (e.key !== PERSIST_KEY) return;
    const settings = settingsFromPersist(e.newValue);
    const cloudAuth = cloudAuthFromPersist(e.newValue);
    if (settings) {
      log.info("settings: applied (storage event)", {
        llm: settings.llmProviders,
        language: settings.language,
        transcriptionProvider: settings.transcriptionProvider,
      });
      useStore.getState().applySettings(settings, !!cloudAuth);
    }
    // Cloud sign-in/out done in the other window (it's persisted under the same key).
    useStore.getState().setCloudAuth(cloudAuth);
  };
  globalThis.addEventListener("storage", onStorage);

  if (!isTauri()) return () => globalThis.removeEventListener("storage", onStorage);

  // Channel 1: the Tauri broadcast (fast path).
  const unlisten = await listenEvent<Settings>(SETTINGS_EVENT, (e) => {
    log.info("settings: applied (tauri event)", {
      llm: e.payload.llmProviders,
      language: e.payload.language,
    });
    useStore.getState().applySettings(e.payload);
  });
  return () => {
    globalThis.removeEventListener("storage", onStorage);
    unlisten();
  };
}
