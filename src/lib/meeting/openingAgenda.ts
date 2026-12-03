// How a meeting opens: its agenda's first items, held on screen where live
// suggestions appear, from the first second. A draft written for it puts the
// small talk and the standard opening at the top of the agenda; this keeps
// them in front of the user until they have been said, instead of leaving the
// first minute to a suggestion that may or may not come. No new fields: it is
// only a rule for showing the agenda that is already there. Pure.

import type { TodoItem } from "../types";
import type { Turn } from "./liveSuggest";
import { containment, SAID_IT_THRESHOLD } from "./suggestMatch";

/** Agenda items held on screen at a time. */
export const OPENING_SHOWN = 2;
/** The opening is over once this many agenda items are ticked or said… */
export const OPENING_ITEMS = 2;
/** …or this long into the meeting, whichever comes first: past that it would
 *  only be holding the live suggestions back. */
export const OPENING_MAX_MS = 5 * 60_000;

/** Did the user say this agenda item? One of their own lines carries enough
 *  of its wording (people paraphrase). When no line is marked as the user's —
 *  one microphone in a room — any line counts. */
function said(item: TodoItem, turns: readonly Turn[]): boolean {
  const mine = turns.some((t) => t.who === "me") ? turns.filter((t) => t.who === "me") : turns;
  return mine.some((t) => containment(item.text, t.text) >= SAID_IT_THRESHOLD);
}

/**
 * The agenda items to hold on screen now: the first OPENING_SHOWN that are
 * neither ticked nor said, the next one moving up as each is dealt with.
 * Empty once the opening is over (OPENING_ITEMS dealt with, or OPENING_MAX_MS
 * in), when the meeting is not running, and for a meeting with no agenda.
 */
export function openingAgenda(s: {
  todos: readonly TodoItem[];
  turns: readonly Turn[];
  elapsedMs: number;
  running: boolean;
}): TodoItem[] {
  if (!s.running || s.elapsedMs >= OPENING_MAX_MS) return [];
  const items = s.todos.filter((t) => t.text.trim());
  const open = items.filter((t) => !t.done && !said(t, s.turns));
  if (items.length - open.length >= OPENING_ITEMS) return [];
  return open.slice(0, OPENING_SHOWN);
}
