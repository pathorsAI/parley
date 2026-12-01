import { describe, expect, it } from "vitest";
import { actionItemsByOwnerText, groupActionItemsByOwner, ownerKeyFromText, stripOwnerFromText } from "./actionItemOwners";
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

describe("ownerKeyFromText", () => {
  const remote = [
    { key: "them-2", names: ["遠端 2"] },
    { key: "them-3", names: ["遠端 3"] },
    { key: "mix-1", names: ["Amy"] },
  ];

  it("reads the doer a sentence names next to a cue", () => {
    expect(ownerKeyFromText("安排會後獎勵派對並使用編號邀請，負責人為 遠端 3", remote)).toBe("them-3");
    expect(ownerKeyFromText("由 遠端 2 主導將 shared memory 功能整合至 onboarding 流程", remote)).toBe("them-2");
    expect(ownerKeyFromText("Amy will send the quote", remote)).toBe("mix-1");
    expect(ownerKeyFromText("Owner: Amy — book the demo", remote)).toBe("mix-1");
  });

  it("leaves a speaker merely mentioned, or a sentence naming two doers, alone", () => {
    expect(ownerKeyFromText("回覆 遠端 2 的問題", remote)).toBeUndefined();
    expect(ownerKeyFromText("為新功能項目指派負責人並完成實作與測試", remote)).toBeUndefined();
    expect(ownerKeyFromText("由 遠端 2 主導，遠端 3 負責測試", remote)).toBeUndefined();
  });
});

describe("groupActionItemsByOwner with owners only in the text", () => {
  it("groups an owner-less item under the speaker its sentence names", () => {
    const segs = [seg("them", 2, 0), seg("them", 3, 1_000)];
    const lbl = (line: { speaker: number | null }) => `遠端 ${line.speaker}`;
    const groups = groupActionItemsByOwner(
      [item("a", { text: "負責人為 遠端 3，安排派對" }), item("b", { text: "由 遠端 2 主導整合" }), item("c", { text: "確認版本" })],
      segs,
      {},
      () => false,
      lbl,
    );
    expect(groups.map((g) => [g.name, g.items.map((i) => i.text).join("|")])).toEqual([
      ["遠端 2", "整合"],
      ["遠端 3", "安排派對"],
      [null, "確認版本"],
    ]);
  });
});

describe("stripOwnerFromText", () => {
  it("drops the part that names the owner", () => {
    expect(stripOwnerFromText("安排會後獎勵派對並使用編號邀請，負責人為 遠端 3", ["遠端 3"])).toBe("安排會後獎勵派對並使用編號邀請");
    expect(stripOwnerFromText("由 遠端 2 主導將 shared memory 功能整合至 onboarding 流程", ["遠端 2"])).toBe(
      "將 shared memory 功能整合至 onboarding 流程",
    );
    expect(stripOwnerFromText("Amy 會寄報價單", ["Amy"])).toBe("寄報價單");
    expect(stripOwnerFromText("寄報價單（Amy）", ["Amy"])).toBe("寄報價單");
    expect(stripOwnerFromText("Amy will send the quote", ["Amy"])).toBe("Send the quote");
  });

  it("keeps a name used any other way, and never empties the text", () => {
    expect(stripOwnerFromText("回覆 遠端 2 的問題", ["遠端 2"])).toBe("回覆 遠端 2 的問題");
    expect(stripOwnerFromText("負責人為 遠端 3", ["遠端 3"])).toBe("負責人為 遠端 3");
  });
});
