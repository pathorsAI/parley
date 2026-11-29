//! Which kind of app a dictation is going into, so the polish can write for
//! it: an email reads differently from a chat message or a prompt typed into
//! a terminal.
//!
//! The app is known by the id Rust reads at the press — a macOS bundle id
//! ("com.apple.mail") or a Windows executable name ("outlook.exe"). Only a
//! coarse category leaves this module, and only that ever reaches the prompt
//! or the log. An app not in the table, a browser included (a browser tab can
//! be anything), gets no hint: the polish behaves exactly as before.

export const APP_CATEGORIES = ["email", "chat", "code", "docs"] as const;
export type AppCategory = (typeof APP_CATEGORIES)[number];

/** Exact ids. Lowercased on lookup, so Windows names match in any case. */
const BY_ID: Record<string, AppCategory> = {};

function add(category: AppCategory, ids: string[]): void {
  for (const id of ids) BY_ID[id.toLowerCase()] = category;
}

add("email", [
  "com.apple.mail",
  "com.microsoft.outlook",
  "com.readdle.smartemail-mac",
  "com.superhuman.electron",
  "com.mimestream.mimestream",
  "org.mozilla.thunderbird",
  "com.airmailapp.airmail2",
  "outlook.exe",
  "olk.exe",
  "thunderbird.exe",
]);

add("chat", [
  "com.tinyspeck.slackmacgap",
  "com.apple.mobilesms",
  "com.hnc.discord",
  "ru.keepcoder.telegram",
  "com.tdesktop.telegram",
  "net.whatsapp.whatsapp",
  "desktop.whatsapp",
  "jp.naver.line.mac",
  "com.microsoft.teams",
  "com.microsoft.teams2",
  "com.tencent.xinwechat",
  "com.facebook.archon",
  "slack.exe",
  "discord.exe",
  "telegram.exe",
  "whatsapp.exe",
  "line.exe",
  "ms-teams.exe",
  "teams.exe",
  "wechat.exe",
  "weixin.exe",
]);

add("code", [
  "com.microsoft.vscode",
  "com.microsoft.vscodeinsiders",
  "com.todesktop.230313mzl4w4u92", // Cursor
  "com.exafunction.windsurf",
  "com.google.antigravity",
  "dev.zed.zed",
  "com.apple.dt.xcode",
  "com.sublimetext.4",
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp-stable",
  "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty",
  "co.zeit.hyper",
  "code.exe",
  "cursor.exe",
  "windsurf.exe",
  "zed.exe",
  "windowsterminal.exe",
  "wt.exe",
  "powershell.exe",
  "pwsh.exe",
  "cmd.exe",
  "sublime_text.exe",
  "devenv.exe",
]);

add("docs", [
  "com.apple.iwork.pages",
  "com.microsoft.word",
  "notion.id",
  "md.obsidian",
  "com.apple.notes",
  "com.apple.textedit",
  "net.shinyfrog.bear",
  "com.lukilabs.lukiapp", // Craft
  "winword.exe",
  "notion.exe",
  "obsidian.exe",
  "notepad.exe",
  "onenote.exe",
]);

/** Bundle-id families: every JetBrains IDE, for one. */
const PREFIXES: ReadonlyArray<readonly [string, AppCategory]> = [["com.jetbrains.", "code"]];
/** Windows executables of the same families. */
const WINDOWS_PATTERNS: ReadonlyArray<readonly [RegExp, AppCategory]> = [
  [/^(idea|pycharm|webstorm|goland|clion|rider|phpstorm|rubymine|datagrip)(64)?\.exe$/, "code"],
];

/** The category of the app `id` names, or null when it is not one we know. */
export function appCategory(id: string | null | undefined): AppCategory | null {
  if (!id) return null;
  const key = id.trim().toLowerCase();
  if (!key) return null;
  const exact = BY_ID[key];
  if (exact) return exact;
  for (const [prefix, category] of PREFIXES) if (key.startsWith(prefix)) return category;
  for (const [pattern, category] of WINDOWS_PATTERNS) if (pattern.test(key)) return category;
  return null;
}

/**
 * The line the polish prompt gets for a category. Context, not licence: each
 * one says where the text is going and how that kind of text reads, inside
 * the standing rules — never a reason to add a greeting, a sign-off or
 * anything else that was not said.
 */
export const APP_CONTEXT_LINES: Record<AppCategory, string> = {
  email:
    "Where this text is going: an email. Write it as email prose — complete sentences in paragraphs, in the speaker's own register. Do not add a greeting, sign-off or anything else that was not said.",
  chat: "Where this text is going: a chat message. Keep it short and conversational, in the speaker's own casual register. No headings; a list only when one was clearly dictated.",
  code: "Where this text is going: a code editor or terminal — most likely a prompt, a comment or a commit message for developers. Keep technical terms, identifiers, file names, commands and English words exactly as said; do not translate or re-case them. Be precise and plain, with no decorative formatting.",
  docs: "Where this text is going: a document or notes. Use clear paragraphs, with lists only where the speaker's own structure calls for them.",
};
