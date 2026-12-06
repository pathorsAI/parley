// Where an MCP import lands in the personal library — shared by
// `import_transcript` and `import_recording` (sessionCommands), so both doors
// adopt, create and validate folders by the same rules.

import type { Settings } from "../types";

/**
 * Resolve the personal folder an import lands in BY NAME, creating it when
 * needed; null (the personal root) for an empty name. Adopts a same-name folder
 * if there is one. Fresh read first: another instance may have added it since
 * this window loaded. An archived match falls through to createLocalFolder,
 * which revives that same folder rather than creating a second one wearing its
 * name.
 */
export async function resolveImportFolder(folderName: string): Promise<string | null> {
  if (!folderName) return null;
  const { listFoldersFresh, createLocalFolder, emitFoldersUpdated } = await import("./folders");
  const existing = (await listFoldersFresh()).find((f) => f.name === folderName && !f.archivedAt);
  if (existing) return existing.id;
  const created = createLocalFolder(folderName);
  await emitFoldersUpdated().catch(() => {});
  return created.id;
}

/**
 * Resolve an import's destination from an explicit folder id, a folder name, or
 * neither:
 *
 *  - `folderId` must name a folder in the registry (an unknown id is an error,
 *    never a silent fall back to the root). An archived folder is honored: the
 *    caller named it, which is the one case list_folders says to file there.
 *  - `folderName` adopts or creates by name ({@link resolveImportFolder}).
 *  - neither: the settings' default personal save folder when it still exists,
 *    else the personal root. An ORG default is not applied here — sharing into
 *    an org stays an explicit share_recording_to_org.
 */
export async function resolveImportDestination(
  opts: { folderId: string | null; folderName: string | null },
  settings: Pick<Settings, "defaultSaveLocation">,
): Promise<string | null> {
  if (opts.folderId && opts.folderName) throw new Error("pass either folderId or folder, not both");
  if (opts.folderName) return resolveImportFolder(opts.folderName);
  const { listFoldersFresh } = await import("./folders");
  const folders = await listFoldersFresh();
  if (opts.folderId) {
    if (!folders.some((f) => f.id === opts.folderId)) {
      throw new Error(`unknown folderId "${opts.folderId}" — get folder ids from list_folders`);
    }
    return opts.folderId;
  }
  const def = settings.defaultSaveLocation;
  const preferred = def.scope === "personal" ? def.folderId ?? null : null;
  return preferred && folders.some((f) => f.id === preferred) ? preferred : null;
}
