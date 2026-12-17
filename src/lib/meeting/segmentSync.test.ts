import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "../types";
import {
  applySegmentSync,
  encodeSegments,
  initialReceiver,
  initialSender,
  isBehind,
  headOf,
  type SegmentReceiver,
  type SegmentSender,
  type SegmentSync,
} from "./segmentSync";

const seg = (id: string, text = `text ${id}`, startMs = 0, isFinal = false): TranscriptSegment => ({
  id,
  source: "mix",
  speaker: 0,
  text,
  isFinal,
  startMs,
  endMs: startMs + 500,
});

/** Deterministic PRNG (mulberry32) so a failure is reproducible from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The protocol end to end: a sender, a lossy channel and a receiver. */
class Harness {
  sender: SegmentSender = initialSender();
  receiver: SegmentReceiver = initialReceiver();
  resyncs = 0;
  sent: SegmentSync[] = [];
  private wantsFull = true; // the receiver's HELLO

  constructor(
    public epoch = "app/m1",
    public drop: (m: SegmentSync) => boolean = () => false,
  ) {}

  /** One broadcast of `current`; returns the message, if any. */
  push(current: readonly TranscriptSegment[]): SegmentSync | null {
    const { state, message } = encodeSegments(this.sender, this.epoch, current, this.wantsFull);
    this.wantsFull = false;
    this.sender = state;
    if (!message) return null;
    this.sent.push(message);
    if (this.drop(message)) return message;
    this.deliver(message);
    return message;
  }

  deliver(message: SegmentSync): void {
    const result = applySegmentSync(this.receiver, message);
    if (result.ok) this.receiver = result.state;
    else {
      this.resyncs++;
      this.wantsFull = true;
    }
  }
}

/** Random live-store mutations, shaped like the real ones. */
function mutate(list: TranscriptSegment[], r: () => number, next: () => string): TranscriptSegment[] {
  const pick = () => Math.floor(r() * list.length);
  const op = r();
  if (op < 0.35 || list.length === 0) return [...list, seg(next(), "new", list.length * 100)]; // new line
  if (op < 0.7) {
    // partial → longer partial → final: replaced in place
    const i = pick();
    const out = list.slice();
    out[i] = { ...list[i], text: `${list[i].text}+`, isFinal: r() < 0.3 };
    return out;
  }
  if (op < 0.8) {
    // echo drop: a few ids removed, maybe with an upsert
    const drop = new Set([list[pick()].id, list[pick()].id]);
    const kept = list.filter((s) => !drop.has(s.id));
    return r() < 0.5 ? [...kept, seg(next(), "after echo")] : kept;
  }
  if (op < 0.88) {
    // re-identified in place (a correction folded over it)
    const i = pick();
    const out = list.slice();
    out[i] = { ...list[i], id: next() };
    return out;
  }
  if (op < 0.94) {
    // wholesale setSegments that reorders and relabels
    return list
      .map((s) => (r() < 0.3 ? { ...s, speaker: s.speaker + 1 } : s))
      .sort(() => r() - 0.5);
  }
  if (op < 0.97) return list; // nothing changed
  return list.map((s) => ({ ...s })); // same content, new objects
}

describe("encodeSegments / applySegmentSync", () => {
  it("sends the full list first, then only what changed", () => {
    const h = new Harness();
    const a = seg("a");
    const b = seg("b");
    expect(h.push([a])).toMatchObject({ kind: "full", seq: 0, segments: [a] });
    const b2 = { ...b, text: "b2" };
    expect(h.push([a, b])).toEqual({ kind: "delta", epoch: "app/m1", seq: 1, upserts: [b], removed: [] });
    expect(h.push([a, b2])).toEqual({ kind: "delta", epoch: "app/m1", seq: 2, upserts: [b2], removed: [] });
    expect(h.receiver.segments).toEqual([a, b2]);
  });

  it("sends nothing when the list did not change", () => {
    const h = new Harness();
    const list = [seg("a"), seg("b")];
    h.push(list);
    expect(h.push(list)).toBeNull();
    expect(h.push(list.slice())).toBeNull();
    expect(h.sender.seq).toBe(0);
  });

  it("keeps the receiver's objects for segments that did not change", () => {
    const h = new Harness();
    h.push([seg("a"), seg("b"), seg("c")]);
    const [ra, rb] = h.receiver.segments;
    // The sender re-creates every object (a setSegments with equal content) and changes one.
    h.push([seg("a"), seg("b"), seg("c", "changed")]);
    expect(h.receiver.segments[0]).toBe(ra);
    expect(h.receiver.segments[1]).toBe(rb);
    expect(h.receiver.segments[2].text).toBe("changed");
  });

  it("removes dropped ids in place and sends an order only when needed", () => {
    const h = new Harness();
    h.push([seg("a"), seg("b"), seg("c")]);
    const m = h.push([h.sender.sent![0], h.sender.sent![2]]);
    expect(m).toMatchObject({ kind: "delta", removed: ["b"], upserts: [] });
    expect(m && "order" in m).toBe(false);
    // Re-identified in the middle: append would misplace it, so the order travels.
    const [a, c] = h.sender.sent!;
    const m2 = h.push([{ ...a, id: "a2" }, c]);
    expect(m2).toMatchObject({ kind: "delta", removed: ["a"], order: ["a2", "c"] });
    expect(h.receiver.segments.map((s) => s.id)).toEqual(["a2", "c"]);
  });

  it("asks for a resync on a gap instead of applying out of order, and converges", () => {
    let n = 0;
    const h = new Harness("app/m1", (m) => m.kind === "delta" && ++n === 2); // lose the second delta
    let list = [seg("a")];
    h.push(list);
    list = [...list, seg("b")];
    h.push(list); // delta 1: delivered
    list = [...list, seg("c")];
    h.push(list); // delta 2: lost
    list = [...list, seg("d")];
    const before = h.receiver.segments;
    h.push(list); // delta 3: gap → rejected
    expect(h.resyncs).toBe(1);
    expect(h.receiver.segments).toBe(before);
    list = [...list, seg("e")];
    expect(h.push(list)).toMatchObject({ kind: "full" });
    expect(h.receiver.segments).toEqual(list);
  });

  it("notices a lost last delta from the head sent with every push", () => {
    const h = new Harness("app/m1", (m) => m.kind === "delta");
    h.push([seg("a")]);
    expect(isBehind(h.receiver, headOf(h.sender)!)).toBe(false);
    h.push([seg("a"), seg("b")]); // lost, and nothing follows it
    expect(isBehind(h.receiver, headOf(h.sender)!)).toBe(true);
    expect(isBehind(h.receiver, { epoch: "app/m2", seq: 0 })).toBe(true);
    expect(headOf(initialSender())).toBeNull();
  });

  it("ignores a stale full list and rejects a delta from another epoch", () => {
    const h = new Harness();
    h.push([seg("a")]);
    const stale = h.sent[0];
    h.push([seg("a"), seg("b")]);
    h.deliver(stale);
    expect(h.receiver.segments.map((s) => s.id)).toEqual(["a", "b"]);
    const foreign: SegmentSync = { kind: "delta", epoch: "app/m2", seq: h.receiver.seq + 1, upserts: [], removed: [] };
    expect(applySegmentSync(h.receiver, foreign)).toEqual({ ok: false, resync: true });
  });

  it("resets cleanly when a new meeting starts, even with repeating ids", () => {
    const h = new Harness();
    h.push([seg("mix-0", "old meeting"), seg("mix-1", "old")]);
    const old = h.receiver.segments[0];
    h.epoch = "app/m2";
    expect(h.push([])).toMatchObject({ kind: "full", epoch: "app/m2", segments: [] });
    expect(h.receiver.segments).toEqual([]);
    h.push([seg("mix-0", "old meeting")]); // same id and text as before: still a new object
    expect(h.receiver.segments[0]).toEqual(old);
    expect(h.receiver.segments[0]).not.toBe(old);
    expect(h.receiver.epoch).toBe("app/m2");
  });

  it("accepts a restarted sender (new epoch, sequence back at 0)", () => {
    const h = new Harness("app1/m1");
    for (let i = 0; i < 5; i++) h.push([seg(`s${i}`)]);
    const restarted = new Harness("app2/m1");
    restarted.receiver = h.receiver;
    restarted.push([seg("x")]);
    expect(restarted.receiver.segments.map((s) => s.id)).toEqual(["x"]);
    expect(restarted.receiver.seq).toBe(0);
  });

  it("random upserts, removals, re-identifications and reorders end in exactly the sender's list", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      let id = 0;
      const next = () => `s${id++}`;
      const h = new Harness();
      let list: TranscriptSegment[] = [];
      for (let step = 0; step < 150; step++) {
        list = mutate(list, r, next);
        h.push(list);
        expect(h.receiver.segments, `seed ${seed} step ${step}`).toEqual(list);
      }
      expect(h.resyncs).toBe(0);
    }
  });

  it("converges through random message loss, resyncs and meeting restarts", () => {
    let resyncs = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed * 7919);
      let id = 0;
      const next = () => `s${id++}`;
      const h = new Harness("app/m0", () => r() < 0.15);
      let list: TranscriptSegment[] = [];
      let meeting = 0;
      for (let step = 0; step < 150; step++) {
        if (r() < 0.03) {
          // A new meeting: ids restart from zero, like the live store's.
          h.epoch = `app/m${++meeting}`;
          id = 0;
          list = [];
        } else {
          list = mutate(list, r, next);
        }
        h.push(list);
      }
      // A quiet stretch: keep broadcasting (no drops) until the receiver settles.
      // Two broadcasts: the first exposes any gap, the second carries the full list.
      h.drop = () => false;
      for (let i = 0; i < 2; i++) {
        list = [...list, seg(next(), "tail")];
        h.push(list);
      }
      expect(h.receiver.segments, `seed ${seed}`).toEqual(list);
      expect(h.receiver.epoch).toBe(h.epoch);
      resyncs += h.resyncs;
    }
    expect(resyncs).toBeGreaterThan(30); // the loss really happened
  });
});
