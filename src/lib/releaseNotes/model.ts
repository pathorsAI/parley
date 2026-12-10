/**
 * Release notes and the feature guide, as pure values — the desktop's reading of
 * the repository's `announcements/` folder (see announcements/README.md).
 *
 * The same files are read by iOS (ParleyKit `ReleaseNotesCatalog`,
 * `AnnouncementGate`) and Android (parleykit), and the rules here mirror theirs:
 * which note pops up after an update, which ones Settings lists, and which tab
 * Settings opens on. Nothing in this file touches storage or the DOM, so the
 * rules are tested directly (model.test.ts), including against the vendored
 * reference implementation (scripts/rnk/rnk.mjs).
 */
import type { AppLanguage, GettingStartedStep } from "../types";

export type Locale = "zh-Hant" | "en";
export const LOCALES: readonly Locale[] = ["zh-Hant", "en"];

export interface Media {
  image?: string;
  video?: string;
  poster?: string;
  alt?: Partial<Record<Locale, string>>;
  captions?: Partial<Record<Locale, string>>;
}

export interface NoteCopy {
  badge: string;
  title: string;
  body: string;
  also: string;
  button: string;
}

export interface FeatureCopy {
  title: string;
  body: string;
  steps: string[];
  area?: string;
}

/** `new` (the default), `improved` or `fixed`; a later build may add more, so any string. */
export type Kind = string;

export interface Note {
  id: string;
  ships: Partial<Record<"ios" | "android" | "desktop", string | null>>;
  kind?: Kind;
  features?: string[];
  audience?: string;
  media?: Media[];
  copy: Record<Locale, NoteCopy>;
}

export interface Feature {
  id: string;
  type: "feature";
  order?: number;
  audience?: string;
  media?: Media[];
  copy: Record<Locale, FeatureCopy>;
}

/** A note as Settings lists it: with the steps of the features it points at. */
export interface ListedNote extends Note {
  howTo: Feature[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Sorts the folder's files into notes and features. `files` maps a path to its
 * parsed JSON (what `import.meta.glob` hands back). `config.json` and files
 * starting with `_` are not entries; an entry of a type this build does not know
 * is skipped rather than shown as a note.
 */
export function splitEntries(files: Record<string, unknown>): { notes: Note[]; features: Feature[] } {
  const notes: Note[] = [];
  const features: Feature[] = [];
  for (const [path, data] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const name = path.split("/").pop() ?? "";
    if (name === "config.json" || name.startsWith("_") || !isObject(data)) continue;
    const type = data.type ?? "note";
    if (type === "note") notes.push(data as unknown as Note);
    else if (type === "feature") features.push(data as unknown as Feature);
  }
  return { notes, features };
}

/** Numeric by component, missing components as zero: 0.9 < 0.10, 0.39 == 0.39.0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const pb = b.split(".").map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** The desktop version a note ships in, or null when it never ships here. */
function desktopVersion(note: Note): string | null {
  const v = note.ships?.desktop;
  return typeof v === "string" && /\d/.test(v) ? v : null;
}

/** Notes out on this desktop version, newest first (version, then the later id). */
export function releasedNotes(notes: readonly Note[], appVersion: string): Note[] {
  return notes
    .filter((n) => {
      const v = desktopVersion(n);
      return v !== null && compareVersions(v, appVersion) <= 0;
    })
    .sort((a, b) => compareVersions(desktopVersion(b)!, desktopVersion(a)!) || b.id.localeCompare(a.id));
}

/** Features in guide order: `order` (default 100), then English title. */
export function guideOrder(features: readonly Feature[]): Feature[] {
  return [...features].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.copy.en.title.localeCompare(b.copy.en.title),
  );
}

/** What Settings → What's New shows on this version. */
export function settingsBundle(
  notes: readonly Note[],
  features: readonly Feature[],
  appVersion: string,
): { updates: ListedNote[]; guide: Feature[] } {
  const byId = new Map(features.map((f) => [f.id, f]));
  const updates = releasedNotes(notes, appVersion).map((n) => ({
    ...n,
    howTo: (n.features ?? []).flatMap((id) => byId.get(id) ?? []),
  }));
  return { updates, guide: guideOrder(features) };
}

// ───────────────────────── the post-update pop-up ─────────────────────────

/**
 * What this computer remembers: the notes it is done with, and — for someone
 * who installed fresh — when that was. "Seen" covers read, superseded by a newer
 * one, and "was already out when Parley was installed" alike.
 */
export interface AnnouncementState {
  seen: string[];
  /** Epoch ms of a fresh install; absent for someone who updated into this. */
  installedAt?: number;
}

/**
 * The state the first launch of a build with announcements starts from.
 *
 * An existing user updating into this has seen nothing yet. A fresh install has
 * every bundled note behind it already, and keeps the moment as its install
 * date (which decides the default tab, see `defaultTab`).
 */
export function existingUserState(): AnnouncementState {
  return { seen: [] };
}

export function freshInstallState(notes: readonly Note[], now: number): AnnouncementState {
  return { seen: notes.map((n) => n.id), installedAt: now };
}

export interface Decision {
  show: Note | null;
  /** Mark these seen when `show` is dismissed: it and every older note it supersedes. */
  retire: string[];
}

/** Audiences the desktop can evaluate. `keyboard` is the phone keyboard: never met here. */
function audienceMet(audience: string | undefined): boolean {
  return (audience ?? "all") === "all";
}

/** `fixed` notes never pop up, nor does a kind this build does not know. */
function popsUp(kind: Note["kind"]): boolean {
  return kind === undefined || kind === "new" || kind === "improved";
}

/**
 * Which note to pop up on this launch, if any — iOS `AnnouncementGate.decide`:
 * released here, unseen, for this audience, not a `fixed` note; only the newest,
 * and showing it retires every older released one.
 */
export function decide(notes: readonly Note[], state: AnnouncementState, appVersion: string): Decision {
  if (!/\d/.test(appVersion)) return { show: null, retire: [] };
  const seen = new Set(state.seen);
  const released = releasedNotes(notes, appVersion).filter((n) => !seen.has(n.id));
  const show = released.find((n) => audienceMet(n.audience) && popsUp(n.kind)) ?? null;
  if (!show) return { show: null, retire: [] };
  const at = released.indexOf(show);
  return { show, retire: released.slice(at).map((n) => n.id) };
}

// ───────────────────────── reading ─────────────────────────

/** The guide is the default tab for this many days after a fresh install. */
export const GUIDE_DEFAULT_DAYS = 14;

export function defaultTab(installedAt: number | undefined, now: number): "guide" | "updates" {
  if (installedAt === undefined) return "updates";
  return now - installedAt < GUIDE_DEFAULT_DAYS * 86_400_000 ? "guide" : "updates";
}

/** The copy language for the app's UI language. */
export function localeFor(language: AppLanguage): Locale {
  return language.startsWith("zh") ? "zh-Hant" : "en";
}

/** The getting-started checklist points at these features; when an item is done stays in code. */
export const GETTING_STARTED_FEATURE: Record<GettingStartedStep, string> = {
  recorded: "record-a-meeting",
  filed: "file-into-folders",
  replayed: "replay-from-a-line",
  handedOff: "hand-to-your-ai",
};
