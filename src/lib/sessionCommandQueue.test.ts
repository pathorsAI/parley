import { describe, expect, it } from "vitest";
import { RecentIds, advanceQueueCursor, queueLines, seedQueueCursor, type QueueCursor } from "./sessionCommandQueue";

const cmd = (n: number) => JSON.stringify({ id: `rpc-${n}`, instance: "http://127.0.0.1:3011/mcp", action: "list_folders", args: {} });
const marker = (id: string) => JSON.stringify({ reset: id });

/** Read the file the way the poll loop does, returning the lines it would run. */
function read(cursor: QueueCursor, file: string[]): { cursor: QueueCursor; fresh: string[]; truncated: boolean } {
  return advanceQueueCursor(cursor, queueLines(file.join("\n") + "\n"));
}

describe("session command queue cursor", () => {
  it("skips the backlog at startup and then hands out only new lines", () => {
    const file = [cmd(1), cmd(2)];
    let cursor = seedQueueCursor(queueLines(file.join("\n")));
    expect(cursor).toEqual({ count: 2, head: cmd(1) });

    let step = read(cursor, file);
    expect(step.fresh).toEqual([]);
    file.push(cmd(3), cmd(4));
    step = read(step.cursor, file);
    expect(step).toMatchObject({ fresh: [cmd(3), cmd(4)], truncated: false });
    cursor = step.cursor;
    expect(read(cursor, file).fresh).toEqual([]);
  });

  it("restarts from 0 when the file is shorter than the cursor", () => {
    const cursor: QueueCursor = { count: 5, head: cmd(1) };
    const step = read(cursor, [marker("a"), cmd(9)]);
    expect(step.truncated).toBe(true);
    expect(step.fresh).toEqual([marker("a"), cmd(9)]);
    expect(step.cursor).toEqual({ count: 2, head: marker("a") });
  });

  it("notices a truncation even after the file grew past the old cursor again", () => {
    const cursor: QueueCursor = { count: 2, head: cmd(1) };
    const refilled = [marker("b"), cmd(10), cmd(11), cmd(12)];
    const step = read(cursor, refilled);
    expect(step.truncated).toBe(true);
    expect(step.fresh).toEqual(refilled);
  });

  it("a second truncation (a new marker) is noticed too", () => {
    let step = read({ count: 3, head: marker("a") }, [marker("b")]);
    expect(step.truncated).toBe(true);
    step = read(step.cursor, [marker("b"), cmd(1)]);
    expect(step).toMatchObject({ fresh: [cmd(1)], truncated: false });
  });

  it("an emptied file resets the cursor without handing out anything", () => {
    const step = read({ count: 4, head: cmd(1) }, []);
    expect(step).toEqual({ cursor: { count: 0, head: null }, fresh: [], truncated: true });
    expect(advanceQueueCursor({ count: 0, head: null }, []).truncated).toBe(false);
  });

  it("a queue that was empty at startup fills normally", () => {
    const step = read(seedQueueCursor([]), [cmd(1)]);
    expect(step).toMatchObject({ fresh: [cmd(1)], truncated: false });
  });

  it("never hands out a line twice across appends and truncations", () => {
    const handled: string[] = [];
    let file: string[] = [cmd(0)];
    let cursor = seedQueueCursor(file);
    let n = 1;
    for (let round = 0; round < 50; round++) {
      if (round % 7 === 3) file = [marker(`m${round}`)];
      for (let k = 0; k < (round % 3) + 1; k++) file.push(cmd(n++));
      const step = read(cursor, file);
      cursor = step.cursor;
      handled.push(...step.fresh.filter((l) => !l.includes('"reset"')));
    }
    expect(new Set(handled).size).toBe(handled.length);
    expect(handled).toEqual(Array.from({ length: n - 1 }, (_, i) => cmd(i + 1)));
  });
});

describe("RecentIds", () => {
  it("reports a repeated id and forgets the oldest past its limit", () => {
    const ids = new RecentIds(2);
    expect(ids.add("a")).toBe(true);
    expect(ids.add("a")).toBe(false);
    ids.add("b");
    ids.add("c"); // "a" is forgotten
    expect(ids.add("c")).toBe(false);
    expect(ids.add("a")).toBe(true);
  });
});
