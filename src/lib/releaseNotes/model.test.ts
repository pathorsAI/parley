import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { catalog } from "./catalog";
import {
  GETTING_STARTED_FEATURE,
  compareVersions,
  decide,
  defaultTab,
  initialState,
  settingsBundle,
  splitEntries,
  type Feature,
  type Note,
} from "./model";

const copy = (title: string) => ({ badge: "b", title, body: "x", also: "a", button: "ok" });
const note = (id: string, desktop: string | null, extra: Partial<Note> = {}): Note => ({
  id,
  ships: { ios: "1.0", android: null, desktop },
  copy: { "zh-Hant": copy(id), en: copy(id) },
  ...extra,
});
const feature = (id: string, order?: number): Feature => ({
  id,
  type: "feature",
  ...(order === undefined ? {} : { order }),
  copy: {
    "zh-Hant": { title: id, body: "x", steps: ["s"] },
    en: { title: id, body: "x", steps: ["s"] },
  },
});

describe("splitEntries", () => {
  it("sorts notes from features and skips config.json and _ files", () => {
    const { notes, features } = splitEntries({
      "a/config.json": { product: "parley" },
      "a/_draft.json": note("2026-01-draft", "1.0"),
      "a/2026-01-x.json": note("2026-01-x", "1.0"),
      "a/features/f.json": feature("f"),
      "a/odd.json": { id: "odd", type: "poster" },
    });
    expect(notes.map((n) => n.id)).toEqual(["2026-01-x"]);
    expect(features.map((f) => f.id)).toEqual(["f"]);
  });
});

describe("compareVersions", () => {
  it("compares by component", () => {
    expect(compareVersions("0.9", "0.10")).toBeLessThan(0);
    expect(compareVersions("0.39", "0.39.0")).toBe(0);
    expect(compareVersions("1.2.3", "1.2")).toBeGreaterThan(0);
  });
});

describe("decide", () => {
  const notes = [note("2026-01-old", "0.30.0"), note("2026-02-mid", "0.35.0"), note("2026-03-next", "0.40.0")];

  it("shows only the newest released note and retires the older ones with it", () => {
    const d = decide(notes, { seen: [] }, "0.38.0");
    expect(d.show?.id).toBe("2026-02-mid");
    expect(d.retire.sort()).toEqual(["2026-01-old", "2026-02-mid"]);
  });

  it("never shows a note for a later version or one that skips the desktop", () => {
    expect(decide([note("2026-03-next", "0.40.0"), note("2026-01-phone", null)], { seen: [] }, "0.38.0").show).toBeNull();
  });

  it("shows nothing that is already seen", () => {
    expect(decide(notes, { seen: ["2026-01-old", "2026-02-mid"] }, "0.38.0").show).toBeNull();
  });

  it("never pops up a fixed note, but retires it under a newer one", () => {
    const withFix = [note("2026-01-new", "0.30.0"), note("2026-02-fix", "0.35.0", { kind: "fixed" })];
    const d = decide(withFix, { seen: [] }, "0.38.0");
    expect(d.show?.id).toBe("2026-01-new");
    expect(decide([note("2026-02-fix", "0.35.0", { kind: "fixed" })], { seen: [] }, "0.38.0").show).toBeNull();
    const older = [note("2026-01-fix", "0.30.0", { kind: "fixed" }), note("2026-02-new", "0.35.0")];
    expect(decide(older, { seen: [] }, "0.38.0").retire.sort()).toEqual(["2026-01-fix", "2026-02-new"]);
  });

  it("never pops up a kind it does not know", () => {
    expect(decide([note("2026-01-x", "0.30.0", { kind: "teaser" })], { seen: [] }, "0.38.0").show).toBeNull();
  });

  it("treats the phone keyboard audience as unmet", () => {
    expect(decide([note("2026-01-kb", "0.30.0", { audience: "keyboard" })], { seen: [] }, "0.38.0").show).toBeNull();
  });

  it("shows nothing for an unreadable version", () => {
    expect(decide(notes, { seen: [] }, "dev").show).toBeNull();
  });
});

describe("initialState", () => {
  it("marks everything seen and records the install for a fresh install", () => {
    expect(initialState([note("2026-01-a", "0.1.0")], false, 42)).toEqual({ seen: ["2026-01-a"], installedAt: 42 });
  });

  it("leaves an existing user with nothing seen and no install date", () => {
    expect(initialState([note("2026-01-a", "0.1.0")], true, 42)).toEqual({ seen: [] });
  });
});

describe("defaultTab", () => {
  const day = 86_400_000;
  it("opens on the guide for 14 days after a fresh install", () => {
    expect(defaultTab(0, 13 * day)).toBe("guide");
    expect(defaultTab(0, 14 * day)).toBe("updates");
    expect(defaultTab(undefined, 0)).toBe("updates");
  });
});

describe("settingsBundle", () => {
  it("lists released notes newest first, each with the steps of its features", () => {
    const b = settingsBundle(
      [note("2026-01-a", "0.30.0", { features: ["f2", "missing"] }), note("2026-02-b", "0.31.0"), note("2026-03-c", "0.50.0")],
      [feature("f2", 20), feature("f1", 10), feature("f0")],
      "0.38.0",
    );
    expect(b.updates.map((n) => n.id)).toEqual(["2026-02-b", "2026-01-a"]);
    expect(b.updates[1].howTo.map((f) => f.id)).toEqual(["f2"]);
    expect(b.guide.map((f) => f.id)).toEqual(["f1", "f2", "f0"]);
  });
});

// ───────────────────────── the repository's folder ─────────────────────────

type Rnk = {
  validateDir: (dir: string) => { problems: { file: string; message: string }[]; entries: unknown[]; product: string };
  bundle: (
    entries: unknown[],
    opts: { product: string; platform: string },
  ) => { notes: { id: string; ships: Record<string, string> }[]; features: { id: string }[] };
};

const folder = fileURLToPath(new URL("../../../announcements", import.meta.url));
const loadRnk = async (): Promise<Rnk> =>
  (await import(/* @vite-ignore */ new URL("../../../scripts/rnk/rnk.mjs", import.meta.url).href)) as Rnk;

describe("announcements/ as bundled", () => {
  it("passes the shared format's validation", async () => {
    const rnk = await loadRnk();
    expect(rnk.validateDir(folder).problems).toEqual([]);
  });

  it("is read the same way as the reference implementation", async () => {
    const rnk = await loadRnk();
    const r = rnk.validateDir(folder);
    const ref = rnk.bundle(r.entries, { product: r.product, platform: "desktop" });
    // A far-future version: every desktop note is released.
    const ours = settingsBundle(catalog.notes, catalog.features, "999");
    expect(ours.updates.map((n) => n.id)).toEqual(ref.notes.map((n) => n.id));
    expect(ours.guide.map((f) => f.id)).toEqual(ref.features.map((f) => f.id));
  });

  it("has a feature for every getting-started item", () => {
    const ids = new Set(catalog.features.map((f) => f.id));
    for (const id of Object.values(GETTING_STARTED_FEATURE)) expect(ids).toContain(id);
  });
});
