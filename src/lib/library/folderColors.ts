// A folder's colour mark: a fixed palette to tell folders apart at a glance
// (clients, internal, study…), the same six the phones offer (iOS
// FolderColors.swift, Android FolderColors.kt). No colour is the default and
// draws the folder exactly as before. Red and orange are left out: they are
// the app's recording, delete and warning colours.
//
// LOCAL ONLY, like the org folder pins: the cloud folder table has no column
// for a colour yet, so the mark stays on this computer. Kept in localStorage
// as { folderId: colour }, with a tiny subscribe/notify so every folder on
// screen repaints when one changes. Folder ids are unique across personal and
// org folders, so one map serves both.

import { useSyncExternalStore, type CSSProperties } from "react";
import { safeStorage } from "./folderRank";

export const FOLDER_COLORS = ["blue", "teal", "green", "yellow", "purple", "rose"] as const;
export type FolderColor = (typeof FOLDER_COLORS)[number];

/** [light, dark] pairs: the front's gradient top and bottom, and the dot. */
const PALETTE: Record<FolderColor, { top: [string, string]; bottom: [string, string]; dot: [string, string] }> = {
  blue: { top: ["#D6E6FB", "#26507F"], bottom: ["#FFFFFF", "#162741"], dot: ["#1469D4", "#4C9AF0"] },
  teal: { top: ["#D2ECEE", "#23636B"], bottom: ["#FFFFFF", "#153338"], dot: ["#1B8E99", "#3BBFCA"] },
  green: { top: ["#D8EEDF", "#2A6444"], bottom: ["#FFFFFF", "#173426"], dot: ["#2E8F57", "#4CBF7F"] },
  yellow: { top: ["#F6EACB", "#6E5A26"], bottom: ["#FFFFFF", "#372D15"], dot: ["#C49A1E", "#E8BF4A"] },
  purple: { top: ["#E2E1F7", "#3F4078"], bottom: ["#FFFFFF", "#20213F"], dot: ["#5F5BC9", "#908CF0"] },
  rose: { top: ["#F5E0E3", "#6E3442"], bottom: ["#FFFFFF", "#381B23"], dot: ["#C45A70", "#EC8599"] },
};

/**
 * CSS variables for one colour, light and dark: `--fc-top`, `--fc-bottom`,
 * `--fc-dot` and their `-dark` twins. Components pick the pair with a
 * `dark:` variant, so the mark follows the theme without reading it.
 */
export function folderColorVars(color: FolderColor): CSSProperties {
  const p = PALETTE[color];
  return {
    "--fc-top": p.top[0],
    "--fc-top-dark": p.top[1],
    "--fc-bottom": p.bottom[0],
    "--fc-bottom-dark": p.bottom[1],
    "--fc-dot": p.dot[0],
    "--fc-dot-dark": p.dot[1],
  } as CSSProperties;
}

const KEY = "parley:folder-colors";
type ColorStorage = Pick<Storage, "getItem" | "setItem">;
export type FolderColors = Readonly<Record<string, FolderColor>>;
const EMPTY: FolderColors = Object.freeze({});

const isColor = (v: unknown): v is FolderColor => typeof v === "string" && (FOLDER_COLORS as readonly string[]).includes(v);

/** Read the marks; an unknown colour (an older or newer palette) is dropped. */
export function readFolderColors(storage: ColorStorage | null = safeStorage()): FolderColors {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return EMPTY;
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return EMPTY;
    const out: Record<string, FolderColor> = {};
    for (const [id, c] of Object.entries(v as Record<string, unknown>)) if (isColor(c)) out[id] = c;
    return out;
  } catch {
    return EMPTY;
  }
}

const listeners = new Set<() => void>();
let cache: FolderColors | null = null;

/** Mark a folder with a colour, or clear it (null). */
export function setFolderColor(
  folderId: string,
  color: FolderColor | null,
  storage: ColorStorage | null = safeStorage(),
): void {
  const next: Record<string, FolderColor> = { ...readFolderColors(storage) };
  if (color) next[folderId] = color;
  else delete next[folderId];
  try {
    storage?.setItem(KEY, JSON.stringify(next));
  } catch {
    // A full or blocked store: the mark just doesn't stick.
  }
  cache = null;
  for (const l of listeners) l();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // Another window of the same app changed it.
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) {
      cache = null;
      onChange();
    }
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

function snapshot(): FolderColors {
  cache ??= readFolderColors();
  return cache;
}

/** Every folder's mark, re-rendering when one changes. */
export function useFolderColors(): FolderColors {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}
