//! Per-app polish style overrides: "never polish in the terminal", "concise
//! in Slack", "faithful in Mail".
//!
//! A rule names an app by the id Rust reads at the press (a macOS bundle id
//! or a Windows executable name), or a whole category of apps
//! ("category:chat", see appContext.ts). The most specific rule wins: an exact
//! app beats its category, and both beat the global style. With no rules — the
//! default — every dictation uses the global style, exactly as before.

import type { VoiceTypingPolishStyle } from "../types";
import { appCategory, type AppCategory } from "./appContext";

export interface AppStyleRule {
  /** An app id ("com.apple.mail", "outlook.exe"), or `category:<category>`. */
  app: string;
  style: VoiceTypingPolishStyle;
}

export const CATEGORY_PREFIX = "category:";
export const APP_CATEGORIES: readonly AppCategory[] = ["email", "chat", "code", "docs"];
const STYLES: ReadonlySet<VoiceTypingPolishStyle> = new Set(["off", "faithful", "tidy", "concise"]);

function isPolishStyle(s: string): s is VoiceTypingPolishStyle {
  return (STYLES as ReadonlySet<string>).has(s);
}
/** Enough for anyone's real list; a hand-edited file cannot grow it unbounded. */
export const MAX_APP_STYLE_RULES = 50;
/** Longer than any real bundle id or .exe name; a hand-edited file cannot
 *  park a megabyte in settings through one rule. */
export const MAX_APP_ID_CHARS = 128;

export function categoryRule(category: AppCategory): string {
  return `${CATEGORY_PREFIX}${category}`;
}

/** The category a rule's `app` names, or null when it names one app. */
export function ruleCategory(app: string): AppCategory | null {
  if (!app.startsWith(CATEGORY_PREFIX)) return null;
  const c = app.slice(CATEGORY_PREFIX.length) as AppCategory;
  return APP_CATEGORIES.includes(c) ? c : null;
}

/** Persisted rules, cleaned: well-formed, trimmed, a known style, one rule per
 *  app (the last one wins), capped. Anything else is dropped. */
export function sanitizeAppStyleRules(value: unknown): AppStyleRule[] {
  if (!Array.isArray(value)) return [];
  const byApp = new Map<string, AppStyleRule>();
  for (const r of value) {
    if (!r || typeof r !== "object") continue;
    const { app, style } = r as Partial<AppStyleRule>;
    if (typeof app !== "string" || typeof style !== "string") continue;
    const id = app.trim();
    if (!id || id.length > MAX_APP_ID_CHARS || !isPolishStyle(style)) continue;
    if (id.startsWith(CATEGORY_PREFIX) && !ruleCategory(id)) continue;
    byApp.set(id.toLowerCase(), { app: id, style });
  }
  return [...byApp.values()].slice(0, MAX_APP_STYLE_RULES);
}

/** Where the style for one dictation came from. */
export type StyleSource = "app" | "category" | "global";

/**
 * The polish style for a dictation going into `targetApp`: its own rule, else
 * its category's, else the global style.
 */
export function resolvePolishStyle(
  globalStyle: VoiceTypingPolishStyle,
  rules: readonly AppStyleRule[] | undefined,
  targetApp: string | null | undefined,
): { style: VoiceTypingPolishStyle; source: StyleSource } {
  if (!rules?.length || !targetApp) return { style: globalStyle, source: "global" };
  const key = targetApp.trim().toLowerCase();
  const exact = rules.find((r) => !ruleCategory(r.app) && r.app.trim().toLowerCase() === key);
  if (exact) return { style: exact.style, source: "app" };
  const category = appCategory(targetApp);
  if (category) {
    const byCategory = rules.find((r) => ruleCategory(r.app) === category);
    if (byCategory) return { style: byCategory.style, source: "category" };
  }
  return { style: globalStyle, source: "global" };
}
