import { describe, expect, it } from "vitest";
import type { TodoItem } from "../types";
import type { Turn } from "./liveSuggest";
import { OPENING_MAX_MS, openingAgenda } from "./openingAgenda";

const SMALL_TALK = "上次說要去北海道，後來去了嗎？";
const OPENING = "謝謝今天撥空，我們大概三十分鐘，想先聊導入進度再看報價，這樣可以嗎？";
const todo = (id: string, text: string, done = false): TodoItem => ({ id, text, done });
const agenda = [todo("a", SMALL_TALK), todo("b", OPENING), todo("c", "確認導入進度"), todo("d", "看報價")];
const me = (text: string): Turn => ({ who: "me", text, endMs: 1000 });
const shown = (over: Partial<Parameters<typeof openingAgenda>[0]> = {}) =>
  openingAgenda({ todos: agenda, turns: [], elapsedMs: 0, running: true, ...over }).map((t) => t.id);

describe("openingAgenda", () => {
  it("holds the agenda's first two items from the start of the meeting", () => {
    expect(shown()).toEqual(["a", "b"]);
  });

  it("moves the next item up when one is said, and when one is ticked", () => {
    expect(shown({ turns: [me("欸你上次說要去北海道，後來有去嗎")] })).toEqual(["b", "c"]);
    expect(shown({ todos: [todo("a", SMALL_TALK, true), ...agenda.slice(1)] })).toEqual(["b", "c"]);
  });

  it("is over once two items are dealt with, and five minutes in", () => {
    expect(shown({ turns: [me(SMALL_TALK), me(OPENING)] })).toEqual([]);
    expect(shown({ elapsedMs: OPENING_MAX_MS })).toEqual([]);
  });

  it("only the user's own lines count, unless the transcript cannot tell who spoke", () => {
    expect(shown({ turns: [me("你好"), { who: "them", text: SMALL_TALK, endMs: 2000 }] })).toEqual(["a", "b"]);
    expect(shown({ turns: [{ who: "them", text: SMALL_TALK, endMs: 2000 }] })).toEqual(["b", "c"]);
  });

  it("shows nothing without an agenda, or when no meeting is running", () => {
    expect(shown({ todos: [] })).toEqual([]);
    expect(shown({ todos: [todo("x", "  ")] })).toEqual([]);
    expect(shown({ running: false })).toEqual([]);
  });

  it("a one-item agenda shows that item until it is dealt with", () => {
    expect(shown({ todos: [todo("a", SMALL_TALK)] })).toEqual(["a"]);
    expect(shown({ todos: [todo("a", SMALL_TALK, true)] })).toEqual([]);
  });
});
