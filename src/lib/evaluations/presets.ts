import type { EvalDef, Evaluation } from "../types";
import type { TranslationKey } from "../../i18n/messages";
import { STUDY } from "../ai/studyPrompt";

/**
 * Built-in evaluation definitions that ship with Parley.
 *
 * These are WATCHERS only. What the analysis OUTPUT looks like is the other
 * axis (analysis/lens.ts), which the meeting kind selects; the watchers are the
 * user's own list (settings.evaluations) and never follow the kind.
 *
 * The data — which evals exist, each one's `prompt`, and the per-kind sets
 * (`evals`, `templates`, `coreEvals`) — lives in shared/prompts/study.json,
 * shared with Android. The desktop only uses the sets to seed a fresh install
 * (the internal-meeting set) and to know every built-in eval id for relabeling.
 * The `prompt` is the instruction handed to the LLM and stays in English on
 * purpose — it's model input, not UI. Display strings (names/descriptions) are
 * looked up through i18n (`tpl.eval.<id>.name|desc`) so built-in evals follow
 * the UI language; tests/studyPrompts.test.ts keeps the names in the JSON
 * (which Android shows) equal to the i18n ones.
 */

/** A translate function bound to the current language: `(key) => string`. */
type T = (key: TranslationKey) => string;

const EVAL_PROMPTS: Record<string, { prompt: string }> = STUDY.evals;
const TEMPLATE_EVALS: Record<string, string[]> = STUDY.templates;

/** The built-in set a fresh install starts with. */
const DEFAULT_SET = "tpl-internal";

/** One built-in evaluation definition, localized. */
function evalDef(t: T, id: string): EvalDef {
  const def = EVAL_PROMPTS[id];
  if (!def) throw new Error(`study.json: unknown built-in evaluation "${id}"`);
  return {
    id,
    name: t(`tpl.eval.${id}.name` as TranslationKey),
    description: t(`tpl.eval.${id}.desc` as TranslationKey),
    prompt: def.prompt,
  };
}

/** Shared core evaluation definitions. */
export function buildPresetEvalDefs(t: T): EvalDef[] {
  return STUDY.coreEvals.map((id) => evalDef(t, id));
}

/**
 * The evaluation set a fresh install starts with: the internal-meeting watchers,
 * matching the decision lens that an unclassified recording falls back to.
 */
export function defaultEvalDefs(t: T): EvalDef[] {
  return (TEMPLATE_EVALS[DEFAULT_SET] ?? []).map((id) => evalDef(t, id));
}

/**
 * A map of every built-in evaluation id → its localized name/description, used
 * to relabel the active evaluation set when the language changes.
 */
export function buildBuiltinEvalLabels(t: T): Map<string, { name: string; description: string }> {
  const labels = new Map<string, { name: string; description: string }>();
  for (const evalIds of Object.values(TEMPLATE_EVALS)) {
    for (const id of evalIds) {
      if (labels.has(id)) continue;
      const e = evalDef(t, id);
      labels.set(id, { name: e.name, description: e.description });
    }
  }
  return labels;
}

/**
 * Order-sensitive signature of an evaluation set (id|name|prompt per item). Used
 * as the analysis cache key's eval component and to detect when the set changed
 * since the last analysis (stale findings). Accepts both EvalDef[] and the
 * runtime Evaluation[].
 */
export function evalSignature(evals: { id: string; name: string; prompt: string }[]): string {
  return evals.map((e) => `${e.id}|${e.name}|${e.prompt}`).join("\n");
}

/** Build runtime evaluations from definitions, preserving runtime state by id. */
export function evalsFromDefs(defs: EvalDef[], prev: Evaluation[] = []): Evaluation[] {
  return defs.map((d) => {
    const existing = prev.find((e) => e.id === d.id);
    return {
      ...d,
      status: existing?.status ?? "idle",
      lastRunAt: existing?.lastRunAt,
      result: existing?.result,
    };
  });
}
