import { describe, expect, it } from "vitest";
import { actionItemsByOwnerText, groupActionItemsByOwner } from "./actionItemOwners";
import type { ActionItem, TranscriptSegment } from "../types";

const item = (id: string, extra: Partial<ActionItem> = {}): ActionItem =>
  ({ id, text: `do ${id}`, done: false, atMs: null, ...extra }) as ActionItem;

const seg = (source: "me" | "them" | "mix", speaker: number, startMs: number): TranscriptSegment =>
  ({ id: `${source}-${speaker}-${startMs}`, source, speaker, startMs, endMs: startMs + 1000, text: "hi", isFinal: true }) as TranscriptSegment;

// Speaker 2 talks first, then Speaker 1, who is the user.
const segments = [seg("mix", 2, 0), seg("mix", 1, 5_000)];
const names = { "mix-1": "Amy", "mix-2": "Ben" };
const isSelf = (line: { source: string; speaker: number | null }) => line.source === "mix" && line.speaker === 1;
const label = (line: { source: string; speaker: number | null }) => names[`${line.source}-${line.speaker}` as keyof typeof names];

describe("groupActionItemsByOwner", () => {
  it("puts the user first, then speakers by first line, then named owners, then unassigned", () => {
    const groups = groupActionItemsByOwner(
      [
        item("a", { owner: "Ben" }),
        item("b", { owner: "Legal" }),
        item("c", { ownerKey: "mix-1" }),
        item("d"),
        item("e", { owner: "legal" }),
      ],
      segments,
      names,
      isSelf,
      label,
    );
    expect(groups.map((g) => [g.kind, g.name, g.isSelf, g.items.map((i) => i.id).join("")])).toEqual([
      ["speaker", "Amy", true, "c"],
      ["speaker", "Ben", false, "a"],
      ["named", "Legal", false, "be"],
      ["unassigned", null, false, "d"],
    ]);
  });

  it("follows a speaker's ownerKey after a rename", () => {
    const groups = groupActionItemsByOwner(
      [item("a", { owner: "Speaker 2", ownerKey: "mix-2" })],
      segments,
      { ...names, "mix-2": "Benjamin" },
      isSelf,
      (line) => (line.speaker === 2 ? "Benjamin" : "Amy"),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "speaker", name: "Benjamin" });
  });

  it("keeps an owner written by a speaker's old name with that speaker, under the new name", () => {
    const renamed = { "mix-1": "Amy", "mix-2": "Benjamin" };
    const groups = groupActionItemsByOwner(
      [item("a", { owner: "Ben" }), item("b", { owner: "Benjamin" })],
      segments,
      renamed,
      isSelf,
      (line) => renamed[`${line.source}-${line.speaker}` as keyof typeof renamed],
      (owner) => owner,
      { "mix-2": ["Ben"] },
    );
    expect(groups.map((g) => [g.kind, g.name, g.items.map((i) => i.id).join("")])).toEqual([
      ["speaker", "Benjamin", "ab"],
    ]);
  });

  it("is empty with no items", () => {
    expect(groupActionItemsByOwner([], segments, names, isSelf, label)).toEqual([]);
  });
});

describe("actionItemsByOwnerText", () => {
  it("writes each owner on a line, items numbered under it, a blank line between owners", () => {
    const groups = groupActionItemsByOwner(
      [item("a", { owner: "Ben" }), item("b", { owner: "Ben" }), item("c")],
      segments,
      names,
      isSelf,
      label,
    );
    expect(actionItemsByOwnerText(groups, "Unassigned")).toBe("Ben\n1. do a\n2. do b\n\nUnassigned\n1. do c");
  });
});
