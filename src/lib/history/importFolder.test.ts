import { beforeEach, describe, expect, it, vi } from "vitest";

// The folder registry is localStorage + IPC behind ./folders; this pins only
// the destination rules layered on top of it.
const registry = vi.hoisted(() => ({
  folders: [] as { id: string; name: string; archivedAt?: number }[],
  created: [] as string[],
}));
vi.mock("./folders", () => ({
  listFoldersFresh: async () => registry.folders,
  createLocalFolder: (name: string) => {
    registry.created.push(name);
    const folder = { id: `new-${name}`, name };
    registry.folders.push(folder);
    return folder;
  },
  emitFoldersUpdated: async () => {},
}));

import { resolveImportDestination, resolveImportFolder } from "./importFolder";
import type { DefaultSaveLocation } from "../types";

const personalRoot: { defaultSaveLocation: DefaultSaveLocation } = {
  defaultSaveLocation: { scope: "personal", folderId: null },
};

beforeEach(() => {
  registry.folders = [
    { id: "f1", name: "Clients" },
    { id: "f2", name: "Old", archivedAt: 1 },
  ];
  registry.created = [];
});

describe("resolveImportFolder (by name)", () => {
  it("adopts a live same-name folder, creates a missing one, and maps no name to the root", async () => {
    expect(await resolveImportFolder("Clients")).toBe("f1");
    expect(await resolveImportFolder("Prospects")).toBe("new-Prospects");
    expect(await resolveImportFolder("")).toBeNull();
    expect(registry.created).toEqual(["Prospects"]);
  });

  it("revives an archived name through createLocalFolder instead of filing into it silently", async () => {
    await resolveImportFolder("Old");
    expect(registry.created).toEqual(["Old"]);
  });
});

describe("resolveImportDestination", () => {
  it("honors an existing folder id — archived included, since the caller named it", async () => {
    expect(await resolveImportDestination({ folderId: "f1", folderName: null }, personalRoot)).toBe("f1");
    expect(await resolveImportDestination({ folderId: "f2", folderName: null }, personalRoot)).toBe("f2");
  });

  it("refuses an unknown folder id rather than filing at the root", async () => {
    await expect(resolveImportDestination({ folderId: "nope", folderName: null }, personalRoot)).rejects.toThrow(
      /unknown folderId "nope".*list_folders/,
    );
  });

  it("refuses both an id and a name", async () => {
    await expect(resolveImportDestination({ folderId: "f1", folderName: "Clients" }, personalRoot)).rejects.toThrow(
      /either folderId or folder/,
    );
  });

  it("resolves a name by the import_transcript rule", async () => {
    expect(await resolveImportDestination({ folderId: null, folderName: "Prospects" }, personalRoot)).toBe(
      "new-Prospects",
    );
  });

  it("with neither, uses the default personal save folder while it exists, else the root", async () => {
    const def = (folderId: string | null, scope: "personal" | "org" = "personal") => ({
      defaultSaveLocation: { scope, folderId, orgId: scope === "org" ? "o1" : null },
    });
    const none = { folderId: null, folderName: null };
    expect(await resolveImportDestination(none, def("f1"))).toBe("f1");
    expect(await resolveImportDestination(none, def("deleted"))).toBeNull();
    expect(await resolveImportDestination(none, def(null))).toBeNull();
    // An org default is a share, which stays an explicit tool call.
    expect(await resolveImportDestination(none, def("of1", "org"))).toBeNull();
  });
});
