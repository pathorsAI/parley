import { describe, it, expect } from "vitest";
import { buildBuiltinEvalLabels, defaultEvalDefs, evalsFromDefs } from "./presets";
import type { EvalDef, Evaluation } from "../types";

// evalsFromDefs is the domain transform that turns persisted definitions into
// runtime evaluations, preserving in-flight state (status/result) by id across
// a settings edit. Contract: defs win for content, prev wins for runtime state.

const def = (id: string, name = id): EvalDef => ({
  id,
  name,
  description: `${id} desc`,
  prompt: `look for ${id}`,
});

describe("evalsFromDefs", () => {
  it("seeds fresh definitions with idle runtime state", () => {
    const out = evalsFromDefs([def("a"), def("b")]);
    expect(out).toHaveLength(2);
    for (const e of out) {
      expect(e.status).toBe("idle");
      expect(e.result).toBeUndefined();
      expect(e.lastRunAt).toBeUndefined();
    }
  });

  it("preserves prior runtime state (status/result/lastRunAt) by id", () => {
    const prev: Evaluation[] = [
      {
        ...def("a"),
        status: "flag",
        lastRunAt: 123,
        result: { flagged: true, severity: "warn", summary: "hit", evidence: [] },
      },
    ];
    const out = evalsFromDefs([def("a", "Renamed A"), def("b")], prev);

    const a = out.find((e) => e.id === "a")!;
    // content comes from the new def (e.g. a rename), state carries over
    expect(a.name).toBe("Renamed A");
    expect(a.status).toBe("flag");
    expect(a.lastRunAt).toBe(123);
    expect(a.result?.summary).toBe("hit");

    // a brand-new def starts idle
    const b = out.find((e) => e.id === "b")!;
    expect(b.status).toBe("idle");
    expect(b.result).toBeUndefined();
  });

  it("drops runtime state for defs removed from the new set", () => {
    const prev: Evaluation[] = [{ ...def("gone"), status: "ok" }];
    const out = evalsFromDefs([def("a")], prev);
    expect(out.map((e) => e.id)).toEqual(["a"]);
  });
});

describe("built-in evaluations", () => {
  const t = ((key: string) => key) as Parameters<typeof defaultEvalDefs>[0];

  // A fresh install starts on the internal-meeting watchers, matching the
  // decision lens an unclassified recording falls back to.
  it("seeds a fresh install with the internal-meeting set", () => {
    expect(defaultEvalDefs(t).map((e) => e.id)).toEqual([
      "in-undecided",
      "in-unowned",
      "in-scope",
      "in-blocked",
      "unanswered",
      "checklist",
    ]);
  });

  it("gives every default evaluation a unique id and a real prompt", () => {
    const defs = defaultEvalDefs(t);
    expect(new Set(defs.map((e) => e.id)).size).toBe(defs.length);
    for (const e of defs) expect(e.prompt.trim().length).toBeGreaterThan(0);
  });

  // Users may still hold built-in evals from any per-kind set (e.g. a sales
  // list picked before templates were retired); relabeling must know them all.
  it("labels every built-in evaluation, not only the default set", () => {
    const labels = buildBuiltinEvalLabels(t);
    for (const e of defaultEvalDefs(t)) expect(labels.has(e.id)).toBe(true);
    expect(labels.size).toBeGreaterThan(defaultEvalDefs(t).length);
    expect(labels.get("in-scope")).toEqual({
      name: "tpl.eval.in-scope.name",
      description: "tpl.eval.in-scope.desc",
    });
  });
});
