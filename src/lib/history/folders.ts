// Personal folder definitions. The source of truth is a SHARED CONFIG FILE
// (`folders.json` in the app config dir, via read_folders/write_folders) — one
// registry for every window AND every app instance. The old registry lived in
// localStorage, which is per-webview-origin: a packaged app (tauri://localhost)
// and `tauri dev` (http://localhost:1420) each kept their own copy while the
// recordings' folderIds live in shared on-disk meta — running both at once let
// the cloud folder mirror ping-pong two divergent id sets and orphan every
// filed recording. The disk registry ends that fork by construction.
//
// Reads stay SYNCHRONOUS via an in-memory cache hydrated once per window
// (initFolderRegistry, called from main.tsx). localStorage is kept as the
// pre-hydration fallback, the browser(-dev) backend, and a downgrade-safe
// mirror. This module works with ZERO cloud — the OSS edition imports only
// this, never ../cloud/folders. When cloud sync is on, the History window
// mirrors the registry to the cloud `folder` table (../cloud/folders inside
// CLOUD_ENABLED branches only).
//
// A recording's folder membership is NOT here — it rides on the entry's own
// meta.json (HistoryEntry.folderId). This file is only the folder list (ids+names,
// plus whether the folder has been archived). Folders are one level deep (no
// nesting). A folderId that no longer matches any folder here renders at the
// personal root (the orphan→root rule in the library grid) — which is why
// ARCHIVING a folder keeps it in this registry: an archived folder is still a
// home, so the recordings inside it stay where they are instead of falling out.

import { isTauri } from "../tauriEvents";
import { log } from "../log";
import * as ipc from "../ipc/commands";
import { emitEvent, listenEvent, type UnlistenFn } from "../ipc/events";

const KEY = "parley:folders";
const FOLDERS_UPDATED_EVENT = "history://folders-updated";

/** A one-level personal folder. `createdAt` (epoch ms) gives a stable order. */
export interface Folder {
  id: string;
  name: string;
  createdAt: number;
  /**
   * When the folder was archived (epoch ms); absent while it is in use.
   *
   * Archiving is NOT deleting: nothing moves and nothing is lost. The folder
   * drops out of the tree's folder list and out of every filing picker, and
   * reappears under the sidebar's archived section, where it can be restored.
   * A recording inside one keeps its `folderId` and still belongs to it — which
   * is the whole difference from delete, where the recordings fall to the root.
   *
   * LOCAL ONLY: the cloud `folder` table has no column for it, so archiving on
   * one device does not follow the folder to another. {@link writeLocalFolders}
   * therefore carries the flag across the cloud mirror-down instead of letting
   * the remote copy silently un-archive it.
   */
  archivedAt?: number;
  /**
   * When the folder was pinned to the top of the sidebar (epoch ms); absent
   * when it is not. Pinned folders sort first, oldest pin on top, ahead of the
   * usage-ranked rest (lib/library/folderRank).
   *
   * LOCAL ONLY, exactly like {@link archivedAt}: the cloud table has no column
   * for it, so {@link writeLocalFolders} carries it across the mirror-down.
   * Archiving clears it — a folder on the shelf has no business at the top.
   */
  pinnedAt?: number;
  /**
   * The user's own line about what goes in this folder ("看影集練英文"), shown
   * to the filing suggestion so it can judge the folder by more than its name.
   * Absent when the user wrote none. Synced: the cloud folder carries it as
   * `note` (string | null), and {@link writeLocalFolders} keeps the local one
   * when a server too old to know the field sends none at all.
   */
  note?: string;
}

/** The longest folder note the cloud accepts, in code points. */
export const FOLDER_NOTE_MAX = 200;

/** A folder as it comes down from the cloud: `note` null means the cloud
 *  cleared it, absent means the server does not know the field. */
export type MirroredFolder = Omit<Folder, "note"> & { note?: string | null };

/** The registry's copy of a note: trimmed, capped, and absent when blank. */
export function cleanFolderNote(note: string | null | undefined): string | undefined {
  const clean = Array.from((note ?? "").trim()).slice(0, FOLDER_NOTE_MAX).join("").trim();
  return clean || undefined;
}

/** The fields a folder keeps through archive / pin changes. */
function identity(f: Folder): Folder {
  const base: Folder = { id: f.id, name: f.name, createdAt: f.createdAt };
  if (f.note) base.note = f.note;
  return base;
}

/** Is this folder pinned to the top of the sidebar? */
export function isPinned(f: Folder): boolean {
  return typeof f.pinnedAt === "number";
}

/** Has this folder been put away? */
export function isArchived(f: Folder): boolean {
  return typeof f.archivedAt === "number";
}

/**
 * The folders a recording can be filed INTO — every live one, plus `keep` when
 * that folder is archived but is where the thing in hand already lives (so a
 * picker can still name its own current answer).
 *
 * One rule for every filing door — the destination picker, the card's move
 * menu, the AI filing suggestion — so "put this away" can't mean one thing in
 * the sidebar and another in a menu three clicks later.
 */
export function filingChoices(folders: readonly Folder[], keep?: string | null): Folder[] {
  return folders.filter((f) => !isArchived(f) || f.id === keep);
}

/** Hydrated registry (null until initFolderRegistry / the first refresh). */
let cache: Folder[] | null = null;

/**
 * How many times THIS window's user has edited the registry — create, rename,
 * archive, delete. Only ever compared for equality across an await, so that a
 * caller can tell whether the registry moved under it; the absolute value
 * means nothing. See {@link mirrorCloudFolders}.
 */
let generation = 0;

/** How many times the local registry has been mutated BY THE USER this session. */
export function folderGeneration(): number {
  return generation;
}

function parseFolders(raw: string | null): Folder[] | null {
  try {
    const v = JSON.parse(raw ?? "[]") as Folder[];
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function readLocalStorage(): Folder[] {
  try {
    return parseFolders(localStorage.getItem(KEY)) ?? [];
  } catch {
    return [];
  }
}

function writeLocalStorage(folders: Folder[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(folders));
  } catch {
    /* quota / serialization — best effort */
  }
}

function read(): Folder[] {
  // Pre-hydration (or browser dev, where hydration is a no-op): localStorage
  // is the best available answer and matches the pre-file behaviour.
  return cache ?? readLocalStorage();
}

/** Commit a new registry: cache (sync reads), disk (the truth), localStorage
 *  (browser backend + downgrade safety). */
function persist(folders: Folder[]): void {
  cache = folders;
  writeLocalStorage(folders);
  if (isTauri()) {
    ipc.writeFolders({ json: JSON.stringify(folders) }).catch((e) =>
      log.error("folders: registry write failed", { error: String(e) })
    );
  }
}

/** Re-read the on-disk registry into the cache (no-op outside Tauri). */
async function refreshFromDisk(): Promise<void> {
  if (!isTauri()) return;
  try {
    const raw = await ipc.readFolders();
    if (raw.trim()) {
      const v = parseFolders(raw);
      if (v) cache = v;
    }
  } catch (e) {
    log.warn("folders: registry read failed", { error: String(e) });
  }
}

/**
 * Hydrate the registry for this window. Call once at boot (main.tsx). On the
 * first run after the registry moved to disk (no folders.json yet), seed it —
 * from the CLOUD list when sync is on (until now the only cross-instance
 * truth, so the per-origin localStorage copies may disagree; cloud wins), else
 * from this origin's localStorage. Ends with a folders-updated broadcast so
 * already-mounted pickers re-read.
 */
export async function initFolderRegistry(): Promise<void> {
  if (!isTauri()) return;
  try {
    const raw = await ipc.readFolders();
    if (raw.trim()) {
      const v = parseFolders(raw);
      if (v) {
        cache = v;
        // This origin's localStorage may hold a diverged pre-file copy (the
        // dev instance, say) that components read before hydration landed —
        // refresh the mirror and nudge every mounted picker to re-read.
        if (JSON.stringify(v) !== JSON.stringify(readLocalStorage())) {
          writeLocalStorage(v);
          emitFoldersUpdated().catch(() => {});
        }
        return;
      }
    }
  } catch (e) {
    // Read failed (not just missing) → don't seed over a file we couldn't
    // read; stay on the localStorage fallback for this session.
    log.warn("folders: registry hydrate failed", { error: String(e) });
    return;
  }
  let seed = readLocalStorage();
  try {
    const { CLOUD_ENABLED } = await import("../flags");
    if (CLOUD_ENABLED) {
      // Dynamic import: cloud/folders statically imports this module.
      const { listCloudFolders } = await import("../cloud/folders");
      const cloud = await listCloudFolders();
      if (cloud.length) {
        seed = cloud.map((f) => {
          const folder: Folder = { id: f.id, name: f.name, createdAt: f.createdAt };
          const note = cleanFolderNote(f.note);
          if (note) folder.note = note;
          return folder;
        });
      }
    }
  } catch (e) {
    log.warn("folders: cloud seed unavailable, using local copy", { error: String(e) });
  }
  persist(seed);
  log.info("folders: registry migrated to disk", { count: seed.length });
  emitFoldersUpdated().catch(() => {});
}

/** Personal folders, oldest first (stable sidebar order). */
export function listLocalFolders(): Folder[] {
  return [...read()].sort((a, b) => a.createdAt - b.createdAt);
}

/** Like {@link listLocalFolders}, but re-reads the disk registry first — for
 *  cross-INSTANCE readers (the MCP list_folders RPC): another running app may
 *  have written folders this window hasn't seen an event for. */
export async function listFoldersFresh(): Promise<Folder[]> {
  await refreshFromDisk();
  return listLocalFolders();
}

/** Replace the whole registry — used to mirror the cloud list down so a
 *  folder created on another device shows here (and one deleted there disappears).
 *
 *  `archivedAt` and `pinnedAt` are local-only (see {@link Folder}), so the
 *  incoming list can't speak to them: each folder keeps whatever archive and
 *  pin state this machine already had for that id. Without this, every cloud
 *  reload un-archives and un-pins everything.
 *
 *  Does NOT bump the mutation generation: this is the mirror coming down, not
 *  an edit the user made, and counting it would have every reload invalidate
 *  the next one. */
export function writeLocalFolders(folders: MirroredFolder[]): void {
  const local = new Map(read().map((f) => [f.id, f]));
  persist(
    folders.map((f) => {
      const archivedAt = f.archivedAt ?? local.get(f.id)?.archivedAt;
      const pinnedAt = f.pinnedAt ?? local.get(f.id)?.pinnedAt;
      // null = the cloud cleared it; undefined = a server that predates notes,
      // which must not wipe the one written here.
      const note = f.note === undefined ? local.get(f.id)?.note : cleanFolderNote(f.note);
      const out: Folder = { id: f.id, name: f.name, createdAt: f.createdAt };
      if (note) out.note = note;
      if (typeof archivedAt === "number") out.archivedAt = archivedAt;
      if (typeof pinnedAt === "number") out.pinnedAt = pinnedAt;
      return out;
    })
  );
}

/**
 * Mirror a cloud snapshot down over the local registry and return what to
 * render — unless a local mutation landed after the snapshot was taken
 * (`since`, read from {@link folderGeneration} BEFORE the cloud request went
 * out), in which case the local registry is the newer truth and the snapshot
 * is dropped.
 *
 * The guard exists because without it a deleted folder comes back. Anything
 * that reloads the list on window focus (useLibraryTree does) starts a cloud
 * read; the user's delete lands while that read is still in flight; the reply
 * — a list taken before the DELETE, so it still names the folder — is written
 * back down over the registry. The folder reappears on disk and on screen, and
 * deleting looks like it did nothing at all.
 */
export function mirrorCloudFolders(cloud: readonly MirroredFolder[], since: number): Folder[] {
  if (generation !== since) {
    log.debug("folders: dropped a cloud snapshot older than a local edit", {
      since,
      generation,
    });
    return listLocalFolders();
  }
  // Through writeLocalFolders, never persist(): the archive and pin stamps are
  // local-only and have to be carried across, which is that function's whole job.
  writeLocalFolders([...cloud]);
  return listLocalFolders();
}

/**
 * Create a personal folder and return it — or REVIVE the archived folder that
 * already carries this name. Typing a name back into a picker means you want
 * that folder again, and a second folder with the same name would be
 * indistinguishable from the one hidden in the archive. Live folders are left
 * alone: duplicate names among them have always been allowed.
 */
export function createLocalFolder(name: string): Folder {
  const clean = name.trim();
  const revived = read().find((f) => isArchived(f) && f.name === clean);
  if (revived) {
    setLocalFolderArchived(revived.id, false);
    return identity(revived);
  }
  const f: Folder = { id: crypto.randomUUID(), name: clean, createdAt: Date.now() };
  generation += 1;
  persist([...read(), f]);
  return f;
}

/** Put a personal folder away, or bring it back (no-op if missing). Membership
 *  is untouched — this only decides whether the folder is in your way.
 *  Archiving drops the pin, and restoring does not bring it back: a folder you
 *  shelved and then wanted again earns its place by being used, like a new one. */
export function setLocalFolderArchived(id: string, archived: boolean): void {
  generation += 1;
  persist(
    read().map((f) => {
      if (f.id !== id) return f;
      const base = identity(f);
      if (!archived) return base;
      return { ...base, archivedAt: f.archivedAt ?? Date.now() };
    })
  );
}

/** Pin a personal folder to the top of the sidebar, or unpin it (no-op if
 *  missing, archived, or already in the asked-for state — re-pinning must not
 *  move a pinned folder to the bottom of the pinned group). */
export function setLocalFolderPinned(id: string, pinned: boolean): void {
  const target = read().find((f) => f.id === id);
  if (!target || isArchived(target) || isPinned(target) === pinned) return;
  generation += 1;
  persist(
    read().map((f) => {
      if (f.id !== id) return f;
      // Only a live folder gets here, so there is no archive stamp to keep.
      const base = identity(f);
      return pinned ? { ...base, pinnedAt: Date.now() } : base;
    })
  );
}

/** Rename a personal folder (no-op if missing). */
export function renameLocalFolder(id: string, name: string): void {
  generation += 1;
  persist(read().map((f) => (f.id === id ? { ...f, name: name.trim() } : f)));
}

/** Set or clear (blank) a personal folder's note (no-op if missing). */
export function setLocalFolderNote(id: string, note: string): void {
  generation += 1;
  const clean = cleanFolderNote(note);
  persist(
    read().map((f) => {
      if (f.id !== id) return f;
      const { note: _old, ...rest } = f;
      return clean ? { ...rest, note: clean } : rest;
    })
  );
}

/** Delete a personal folder (the recordings it held fall to the root). */
export function deleteLocalFolder(id: string): void {
  generation += 1;
  persist(read().filter((f) => f.id !== id));
}

/** Tell other windows the personal folder list changed (History grid, Settings picker). */
export async function emitFoldersUpdated(): Promise<void> {
  if (!isTauri()) return;
  await emitEvent(FOLDERS_UPDATED_EVENT, {});
}

/** Listen for personal-folder changes broadcast from another window. The cache
 *  is refreshed from disk BEFORE the callback runs, so a listener's
 *  `listLocalFolders()` sees the new registry (the old localStorage was shared
 *  across same-origin windows implicitly; the disk cache needs this re-read). */
export async function listenForFoldersUpdated(cb: () => void): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listenEvent(FOLDERS_UPDATED_EVENT, () => {
    refreshFromDisk()
      .catch(() => {})
      .finally(cb);
  });
}
