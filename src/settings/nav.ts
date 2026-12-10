import type { TranslationKey } from "../i18n";
import type { SettingsCategory } from "../lib/store";

// The panel ids live in the store as SettingsCategory so other surfaces (e.g.
// the titlebar 🌐 menu) can deep-link a panel without importing this file.
export type Category = SettingsCategory;

// `cloudOnly` entries (the account and organizations pages) are compiled out of the OSS edition,
// which has no sign-in at all — so they never appear in that build's nav.
//
// `keywordsKey` is what the nav's search box matches BESIDES the label: panels
// deep enough to hold API keys, rubrics and an MCP endpoint can't be
// found by their one-word titles alone ("金鑰" lives under 供應商, "麥克風"
// under 轉錄). The keyword strings are translated, so search works per-language.
type NavEntry = {
  labelKey: TranslationKey;
  keywordsKey: TranslationKey;
  cloudOnly?: boolean;
  /** Only listed while signed in — an org is a cloud space, so there's nothing to show signed out. */
  signedInOnly?: boolean;
} & (
  | { kind: "panel"; id: Category }
  | { kind: "link"; id: "context" }
);

export const NAV: readonly NavEntry[] = [
  { kind: "panel", id: "basic", labelKey: "settings.nav.basic", keywordsKey: "settings.kw.basic" },
  { kind: "panel", id: "account", labelKey: "settings.nav.account", keywordsKey: "settings.kw.account", cloudOnly: true },
  { kind: "panel", id: "organizations", labelKey: "settings.nav.organizations", keywordsKey: "settings.kw.organizations", cloudOnly: true, signedInOnly: true },
  { kind: "panel", id: "provider", labelKey: "settings.nav.provider", keywordsKey: "settings.kw.provider" },
  { kind: "panel", id: "transcription", labelKey: "settings.nav.transcription", keywordsKey: "settings.kw.transcription" },
  { kind: "link", id: "context", labelKey: "context.title", keywordsKey: "settings.kw.context" },
  // Both panels are cross-platform now. Voice typing runs on Windows (combo
  // triggers only — see VoiceTypingSettings), and Permissions still has one
  // real Windows row (the microphone consent setting). The panels themselves
  // drop the rows that have no Windows meaning, which keeps that judgement next
  // to the control it hides instead of in this list.
  { kind: "panel", id: "voiceTyping", labelKey: "settings.nav.voiceTyping", keywordsKey: "settings.kw.voiceTyping" },
  { kind: "panel", id: "permissions", labelKey: "settings.nav.permissions", keywordsKey: "settings.kw.permissions" },
  { kind: "panel", id: "evaluations", labelKey: "settings.nav.evaluations", keywordsKey: "settings.kw.evaluations" },
  { kind: "panel", id: "mcp", labelKey: "settings.nav.mcp", keywordsKey: "settings.kw.mcp" },
  { kind: "panel", id: "extensions", labelKey: "settings.nav.extensions", keywordsKey: "settings.kw.extensions" },
  { kind: "panel", id: "usage", labelKey: "settings.nav.usage", keywordsKey: "settings.kw.usage" },
  { kind: "panel", id: "whatsNew", labelKey: "settings.nav.whatsNew", keywordsKey: "settings.kw.whatsNew" },
];

/** The nav panel a `#settings/<category>` deep-link hash asks for, if valid. */
export function categoryFromHash(hash: string): Category | null {
  return categoryFromId(hash.replace(/^#settings\/?/, ""));
}

export function categoryFromId(id: string): Category | null {
  const entry = NAV.find((item) => item.id === id);
  return entry?.kind === "panel" ? entry.id : null;
}
