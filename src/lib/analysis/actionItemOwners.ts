// Post-meeting action items grouped by WHO does them — the user first, then
// each speaker in the order they first spoke, then people the items only name,
// then the ones nobody owns — and the plain text the page's copy puts on the
// clipboard. The phones' `actionItemsByOwner` (iOS ActionOwners.swift,
// Android ActionOwners.kt), so a recording reads the same everywhere.
// Pure: the panel and the copy own the store reads and the i18n.

import type { ActionItem, TranscriptSegment } from "../types";
import { speakerKey } from "../speakers/labels";
import { ownerSpeakerKey } from "../speakers/owners";

type Line = Pick<TranscriptSegment, "source" | "speaker" | "startMs" | "text">;

export type ActionOwnerKind = "speaker" | "named" | "unassigned";

export interface ActionOwnerGroup {
  kind: ActionOwnerKind;
  /** The speaker's key, for a speaker group. */
  key?: string;
  /** This speaker is the user. */
  isSelf: boolean;
  /** The speaker's current label or the name as written; null when unassigned. */
  name: string | null;
  items: ActionItem[];
}

const norm = (s: string) => s.trim().toLowerCase();

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * The speaker an item's TEXT names as its doer, for an item the analysis left
 * without an owner but wrote one into the sentence — 「負責人為 遠端 3」,
 * 「由 遠端 2 主導…」, "Owner: Amy", "Amy will…". Only a name next to one of
 * these cues counts (a speaker merely mentioned — 「回覆 遠端 2 的問題」 — is
 * not the doer), and only one speaker may match. `candidates` are each
 * speaker's key with every name they go by. Pure.
 */
export function ownerKeyFromText(
  text: string,
  candidates: readonly { key: string; names: readonly string[] }[],
): string | undefined {
  const hits = new Set<string>();
  for (const { key, names } of candidates) {
    for (const name of names) {
      const n = name.trim();
      if (!n) continue;
      const re = escapeRe(n);
      const cues = [
        // 負責人為 X / 負責人：X / owner: X
        String.raw`(?:負責人|負責的人|owner)\s*(?:為|是|[:：])\s*${re}`,
        // 由 X 主導 / 負責 / 處理 …
        String.raw`由\s*${re}\s*(?:主導|負責|處理|跟進|追蹤|安排|準備|提供|確認|整理|撰寫|規劃|執行|完成)`,
        // X 負責 / 主導 / 會…
        String.raw`(?:^|[\s，,。；;、（(])${re}\s*(?:負責|主導|會去|會再|會|將|來)`,
        // Amy will / Amy to
        String.raw`(?:^|\s)${re}\s+(?:will|to|owns|is to)\b`,
      ];
      if (cues.some((c) => new RegExp(c, "i").test(text))) hits.add(key);
    }
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/**
 * An item's sentence without the part that says who does it — the group's
 * header already says that, and the copied list would otherwise repeat the name
 * on every line: 「安排派對，負責人為 遠端 3」 → 「安排派對」, 「由 遠端 2 主導將
 * X 整合」 → 「將 X 整合」, "Amy will send the quote" → "Send the quote". Only
 * the owner cues `ownerKeyFromText` reads are removed; a name used any other way
 * stays. Returns the text unchanged when nothing matched or nothing would be
 * left. Pure.
 */
export function stripOwnerFromText(text: string, ownerNames: readonly string[]): string {
  let out = text;
  for (const name of ownerNames) {
    const n = name.trim();
    if (!n) continue;
    const re = escapeRe(n);
    out = out
      // …，負責人為 X。 / (owner: X)
      .replace(new RegExp(String.raw`[，,；;、\s]*[（(]?\s*(?:負責人|負責的人|owner)\s*(?:為|是|[:：])\s*${re}\s*[）)]?`, "gi"), "")
      // （X） / (X) as a trailing note
      .replace(new RegExp(String.raw`\s*[（(]\s*${re}\s*[）)]`, "g"), "")
      // 由 X 主導… → …
      .replace(
        new RegExp(String.raw`由\s*${re}\s*(?:主導|負責|處理|跟進|追蹤|安排|準備|提供|確認|整理|撰寫|規劃|執行|完成)?\s*`, "g"),
        "",
      )
      // X 負責… / X 會… at the start → …
      .replace(new RegExp(String.raw`^\s*${re}\s*(?:負責|主導|會去|會再|會|將|來)\s*`), "")
      // Amy will … / Amy to … at the start → …
      .replace(new RegExp(String.raw`^\s*${re}\s+(?:will|is to|to)\s+`, "i"), "");
  }
  out = out.replace(/^[\s，,；;、:：]+/, "").replace(/[\s，,；;、]+([。.]?)$/, "$1").trim();
  if (!out) return text;
  // An English sentence that lost its subject starts with a capital again.
  return /^[a-z]/.test(out) && out !== text ? out[0].toUpperCase() + out.slice(1) : out;
}

/**
 * The items as owner groups. An owner that is a speaker (by `ownerKey`, or by
 * the name matching a speaker's current or default label) groups under that
 * speaker; any other owner groups under the name as written; no owner goes to
 * the unassigned group at the end. Groups with no items are left out.
 *
 * An item with no owner field whose sentence names its doer (「由 遠端 2
 * 主導…」) goes to that speaker too (`ownerKeyFromText`).
 *
 * A speaker is also found by a name they had before a rename (`aliases`, the
 * store's speakerAliases) or by their name as 回放 shows it now (`label`), so
 * an owner the model wrote as "Amy" stays with that speaker after 回放 renames
 * her "Amelia", and the header reads "Amelia".
 *
 * `isSelf` says which speaker line is the user; `label` renders a speaker's
 * current name, as 回放 does; `nameOf` renders an owner written as a plain
 * name (the screen passes the relabeler).
 */
export function groupActionItemsByOwner(
  items: readonly ActionItem[],
  segments: readonly Line[],
  names: Record<string, string>,
  isSelf: (line: Line) => boolean,
  label: (line: Line) => string,
  nameOf: (owner: string) => string = (owner) => owner,
  aliases: Record<string, readonly string[]> = {},
): ActionOwnerGroup[] {
  if (items.length === 0) return [];

  const { order, lineOf } = speakersInOrder(segments);
  const ctx: OwnerContext = { order, lineOf, segments, names, label, nameOf, aliases };

  const bySpeaker = new Map<string, ActionItem[]>();
  const named: { name: string; items: ActionItem[] }[] = [];
  const unassigned: ActionItem[] = [];

  // Every name a speaker goes by: as shown now, their custom name, an older one.
  const candidates = order.map((k) => ({
    key: k,
    names: [label(lineOf.get(k)!), names[k] ?? "", ...(aliases[k] ?? [])],
  }));

  for (const item of items) {
    const owner = item.owner?.trim();
    const key = ownerKeyOf(item, owner, candidates, ctx);
    if (key && lineOf.has(key)) {
      bySpeaker.set(key, [...(bySpeaker.get(key) ?? []), item]);
    } else if (owner) {
      addToNamedGroup(named, nameOf(owner).trim() || owner, item);
    } else {
      unassigned.push(item);
    }
  }

  const selfKeys = new Set(order.filter((k) => isSelf(lineOf.get(k)!)));
  const speakers = order.filter((k) => bySpeaker.has(k));
  const ordered = [...speakers.filter((k) => selfKeys.has(k)), ...speakers.filter((k) => !selfKeys.has(k))];

  const groups: ActionOwnerGroup[] = ordered.map((key) => ({
    kind: "speaker",
    key,
    isSelf: selfKeys.has(key),
    name: label(lineOf.get(key)!),
    items: withoutOwner(bySpeaker.get(key)!, candidates.find((c) => c.key === key)?.names ?? []),
  }));
  for (const g of named) groups.push({ kind: "named", isSelf: false, name: g.name, items: withoutOwner(g.items, [g.name]) });
  if (unassigned.length) groups.push({ kind: "unassigned", isSelf: false, name: null, items: unassigned });
  return groups;
}

/** What resolving an owner to a speaker needs, shared by the helpers below. */
interface OwnerContext {
  order: readonly string[];
  lineOf: ReadonlyMap<string, Line>;
  segments: readonly Line[];
  names: Record<string, string>;
  label: (line: Line) => string;
  nameOf: (owner: string) => string;
  aliases: Record<string, readonly string[]>;
}

/** One line per speaker who said something, in order of first appearance. */
function speakersInOrder(segments: readonly Line[]): { order: string[]; lineOf: Map<string, Line> } {
  const order: string[] = [];
  const lineOf = new Map<string, Line>();
  for (const seg of [...segments].filter((s) => s.text.trim()).sort((a, b) => a.startMs - b.startMs)) {
    const key = speakerKey(seg);
    if (!lineOf.has(key)) {
      lineOf.set(key, seg);
      order.push(key);
    }
  }
  return { order, lineOf };
}

/** A speaker by a name they go by now or went by before a rename: one match only. */
function speakerByName(name: string, ctx: OwnerContext): string | undefined {
  const want = norm(name);
  if (!want) return undefined;
  const hits = ctx.order.filter(
    (k) => norm(ctx.label(ctx.lineOf.get(k)!)) === want || (ctx.aliases[k] ?? []).some((a) => norm(a) === want),
  );
  return hits.length === 1 ? hits[0] : undefined;
}

/** The speaker key an item belongs to, if any: its ownerKey, its owner as a
 *  speaker or a speaker's name, or — with no owner field — the doer its
 *  sentence names (「負責人為 遠端 3」). */
function ownerKeyOf(
  item: ActionItem,
  owner: string | undefined,
  candidates: readonly { key: string; names: readonly string[] }[],
  ctx: OwnerContext,
): string | undefined {
  if (item.ownerKey && ctx.lineOf.has(item.ownerKey)) return item.ownerKey;
  const bySpeaker = ownerSpeakerKey(item.owner, ctx.segments, ctx.names);
  if (bySpeaker !== undefined) return bySpeaker;
  if (!owner) return ownerKeyFromText(item.text, candidates);
  return speakerByName(owner, ctx) ?? speakerByName(ctx.nameOf(owner), ctx);
}

/** Add `item` to the named group for `shown` (matched case-insensitively), or start one. */
function addToNamedGroup(named: { name: string; items: ActionItem[] }[], shown: string, item: ActionItem): void {
  const group = named.find((g) => norm(g.name) === norm(shown));
  if (group) group.items.push(item);
  else named.push({ name: shown, items: [item] });
}

/** The header names the owner, so the rows don't: each item's text loses the
 *  part that says who does it. */
function withoutOwner(list: ActionItem[], ownerNames: readonly string[]): ActionItem[] {
  return list.map((a) => {
    const text = stripOwnerFromText(a.text, ownerNames);
    return text === a.text ? a : { ...a, text };
  });
}

/**
 * The whole 後續行動 page as clipboard text, as the phones copy it: each
 * owner's name on its own line, their items numbered under it, a blank line
 * between owners. Only the actions — no timestamps, no done marks.
 *
 *   派斯
 *   1. 寄報價單
 *   2. 安排 demo
 *
 *   未指定
 *   1. 確認合約版本
 */
export function actionItemsByOwnerText(groups: readonly ActionOwnerGroup[], unassigned: string): string {
  return groups
    .map((g) => [g.name ?? unassigned, ...g.items.map((a, i) => `${i + 1}. ${a.text.trim()}`)].join("\n"))
    .join("\n\n");
}
