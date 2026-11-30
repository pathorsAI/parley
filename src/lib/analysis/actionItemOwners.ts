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

/**
 * The items as owner groups. An owner that is a speaker (by `ownerKey`, or by
 * the name matching a speaker's current or default label) groups under that
 * speaker; any other owner groups under the name as written; no owner goes to
 * the unassigned group at the end. Groups with no items are left out.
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

  // One line per speaker who said something, in order of first appearance.
  const order: string[] = [];
  const lineOf = new Map<string, Line>();
  for (const seg of [...segments].filter((s) => s.text.trim()).sort((a, b) => a.startMs - b.startMs)) {
    const key = speakerKey(seg);
    if (!lineOf.has(key)) {
      lineOf.set(key, seg);
      order.push(key);
    }
  }

  const bySpeaker = new Map<string, ActionItem[]>();
  const named: { name: string; items: ActionItem[] }[] = [];
  const unassigned: ActionItem[] = [];
  // A speaker by a name they go by now or went by before a rename: one match only.
  const byName = (name: string): string | undefined => {
    const want = norm(name);
    if (!want) return undefined;
    const hits = order.filter(
      (k) => norm(label(lineOf.get(k)!)) === want || (aliases[k] ?? []).some((a) => norm(a) === want),
    );
    return hits.length === 1 ? hits[0] : undefined;
  };

  for (const item of items) {
    const owner = item.owner?.trim();
    const key =
      (item.ownerKey && lineOf.has(item.ownerKey) ? item.ownerKey : undefined) ??
      ownerSpeakerKey(item.owner, segments, names) ??
      (owner ? (byName(owner) ?? byName(nameOf(owner))) : undefined);
    if (key && lineOf.has(key)) {
      bySpeaker.set(key, [...(bySpeaker.get(key) ?? []), item]);
    } else if (owner) {
      const shown = nameOf(owner).trim() || owner;
      const group = named.find((g) => norm(g.name) === norm(shown));
      if (group) group.items.push(item);
      else named.push({ name: shown, items: [item] });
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
    items: bySpeaker.get(key)!,
  }));
  for (const g of named) groups.push({ kind: "named", isSelf: false, name: g.name, items: g.items });
  if (unassigned.length) groups.push({ kind: "unassigned", isSelf: false, name: null, items: unassigned });
  return groups;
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
