import type { ShortcutSpec } from "../shortcuts";
import type { TranslationKey } from "../../i18n/messages";

/**
 * THE list of Parley's keyboard commands — one table, read by everything that
 * needs to know a key exists.
 *
 * Before this, "what shortcuts does this app have" was answerable only by
 * grepping five files (a hook, two bare `keydown` listeners, a React
 * `onKeyDown`, and Rust). That is fine right up until you want to SHOW the
 * list: a hand-written cheat sheet is a second copy of the truth, and the copy
 * starts lying the first time a key moves. So the sheet is generated from here,
 * and so is the macOS menu bar's accelerator set.
 *
 * This module is deliberately DATA — no store, no DOM, no React. That is what
 * lets {@link findConflicts} run in the plain-Node unit suite, and what keeps
 * the table honest: a row cannot quietly grow behaviour that the sheet can't
 * describe.
 *
 * Behaviour lives next door, in ./bind.ts (module-level handlers) or in the
 * component that owns the thing being acted on (see {@link CommandDef.run}).
 */

/**
 * WHERE a command is live. Not decoration: the same physical key means
 * different things in different places — bare ← moves the selection in a list
 * and rewinds five seconds on a recording — so a flat table cannot express the
 * app's real keymap.
 *
 * `global`  — every window, installed before React mounts.
 * `main`    — the main window's shell (so: not Settings, not the Field Log).
 * `library` — only while the library grid is on screen.
 * `study`   — only while a recording's study page is on screen.
 * `replay`  — only while the 回放 tab's workbench is on screen.
 * `settings` — the Settings window.
 * `tabs`    — while a tab strip is on screen, in any window: the study page,
 *             語境庫, the meeting window, Settings' categories.
 */
export type CommandScope = "global" | "main" | "library" | "study" | "replay" | "settings" | "tabs";

/**
 * Each scope's enclosing scope. Library and study are SIBLINGS — the main
 * window shows one or the other, never both — so they may reuse a chord: ⌘F
 * is the library's search box on one and the transcript's find bar on the
 * other. Anything else nests, and a chord claimed twice along one line of
 * nesting is a conflict.
 */
const PARENT_SCOPE: Record<CommandScope, CommandScope | null> = {
  global: null,
  main: "global",
  library: "main",
  study: "main",
  replay: "study",
  settings: "global",
  // Nominally inside `main`, but see scopesOverlap: a tab strip can sit on any
  // screen of any window, so it is treated as overlapping every scope.
  tabs: "main",
};

/** `inner` is `outer` or sits inside it. */
function within(inner: CommandScope, outer: CommandScope): boolean {
  for (let s: CommandScope | null = inner; s; s = PARENT_SCOPE[s]) if (s === outer) return true;
  return false;
}

/** Two scopes can be live at the same moment. */
export function scopesOverlap(a: CommandScope, b: CommandScope): boolean {
  if (a === "tabs" || b === "tabs") return true;
  return within(a, b) || within(b, a);
}

/** How the cheat sheet groups rows. Presentation, not behaviour. */
export type CommandGroup = "global" | "file" | "nav" | "library" | "meeting" | "replay" | "voice";

export const COMMAND_GROUPS: readonly CommandGroup[] = [
  "global",
  "file",
  "nav",
  "library",
  "meeting",
  "replay",
  "voice",
] as const;

/**
 * One chord of one command. A command may have several (⌘[ and ⌘← are the same
 * command), which is why this is a list rather than a field.
 */
export interface Chord extends ShortcutSpec {
  /**
   * The muda accelerator string, set when this EXACT chord is also claimed by
   * the macOS menu bar (see src-tauri/src/menu.rs).
   *
   * It exists to prevent a double fire. An NSMenu key equivalent is matched by
   * AppKit before the event ever reaches the webview, so on macOS a chord with
   * an accelerator must NOT also be bound here — otherwise the day WKWebView
   * does see it, ⌘1 navigates twice. Off macOS there is no menu bar claiming
   * anything, so the webview binds it normally.
   *
   * Per-CHORD rather than per-command on purpose: ⌘= is in the View menu but
   * ⌘⇧+ (the same zoom, one keyboard layout over) is not, and the second one
   * still has to work.
   */
  native?: string;
  /**
   * A second SPELLING of the same physical key, not a second way to reach the
   * command. ⌘= and ⌘+ are one key with and without shift; ⌘[ and ⌘← are two
   * genuinely different keys.
   *
   * Both are bound. Only the non-alias is printed — a cheat sheet that offers
   * "⌘= / ⌘+" for one row makes the reader stop and work out the difference,
   * and there isn't one.
   */
  alias?: true;
  /**
   * The macOS Control key (⌃), for DISPLAY only — ⌃⌘F, the system's full-screen
   * chord. {@link ShortcutSpec} has no standalone control modifier to match on,
   * so a chord carrying this is only ever valid on an `ownedBy` row, which the
   * webview never binds (a test holds that line).
   */
  ctrl?: true;
}

interface CommandShape {
  group: CommandGroup;
  scope: CommandScope;
  keys: readonly Chord[];
  labelKey: TranslationKey;
  /**
   * Fire even while focus is in a text field. Only for commands that are ABOUT
   * the field (⌘F re-focuses the find box that already has focus) or that must
   * be able to dismiss the very thing holding focus (⌘K closes the palette
   * whose search input is focused).
   */
  whileTyping?: boolean;
  /**
   * Listed in the cheat sheet, never bound by the webview — something else
   * already owns the key. `os` is the window manager / Tauri's default menu;
   * `native-hotkey` is the Rust global shortcut, which works even when Parley
   * is not the frontmost app.
   */
  ownedBy?: "os" | "native-hotkey";
  /**
   * The chord is a user setting, so it can't be written down here. The sheet
   * resolves it at render time; the table still owns the ROW.
   */
  dynamicKeys?: "voiceTyping";
  /**
   * Only exists on macOS: the chord is the system's (⌘Q, ⌘H, ⌘M, ⌃⌘F), and
   * Windows spells those actions differently or not at all, so the sheet
   * leaves the row out there rather than print a Ctrl chord that does nothing.
   */
  macOnly?: true;
  /**
   * Commands of an ENCLOSING scope whose identical chords this row takes over
   * while its own scope is live. The study page's tabs are where it started:
   * ⌘1–⌘6 pick a tab there, as they do in a browser, and ⌘← / ⌘→ step through
   * them — the same chords that go Home or Back everywhere else. The shadowed
   * command keeps every chord this row doesn't share (⌘[ still goes back).
   */
  shadows?: readonly string[];
  /**
   * Print the chords as a span (⌘1 – ⌘6) instead of a list, for a row whose
   * chords are one numbered series.
   */
  range?: true;
}

const MOD = { mod: true } as const;

/**
 * The table. Order inside a group is the order the cheat sheet prints.
 *
 * Where a row has no handler in ./bind.ts, a component owns the behaviour and
 * binds it with `useCommandShortcut` — the KEYS are still only stated here.
 */
const TABLE = [
  // ── global ──────────────────────────────────────────────────────────────
  {
    id: "settings.open",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: ",", native: "CmdOrCtrl+," }],
    labelKey: "cmd.settings.open",
  },
  {
    id: "shortcuts.show",
    group: "global",
    scope: "global",
    // Two chords, and the split is load-bearing.
    //
    // ⇧? is the web convention (Gmail, GitHub, Linear) and it is bound HERE, in
    // the webview, because only a webview binding passes through the typing
    // guard. It must never become a menu-bar accelerator: AppKit matches an
    // NSMenu key equivalent in `sendEvent:`, before the event reaches the first
    // responder, so a menu item claiming a bare "?" swallows the character
    // before any text field can see it — you could not type a question mark
    // anywhere in the app. That shipped in 0.30.0 and is what this pair fixes.
    //
    // ⌘? is the macOS convention for help, and it is safe as an accelerator
    // precisely because it carries Command: no one types ⌘? into a sentence.
    // It gives the Help menu item a shortcut to display.
    //
    // `whileTyping` stays off for both: "?" is a character, and a cheat sheet
    // that opens mid-sentence while you name a folder is worse than none.
    keys: [
      { key: "?", shift: "any" },
      { ...MOD, key: "?", shift: "any", native: "Shift+CmdOrCtrl+Slash" },
    ],
    labelKey: "cmd.shortcuts.show",
  },
  {
    id: "window.close",
    group: "global",
    scope: "global",
    // Tauri's default menu already carries Close Window in both the File and
    // Window submenus, so this row is here to be LISTED, not to be bound.
    keys: [{ ...MOD, key: "w" }],
    labelKey: "cmd.window.close",
    ownedBy: "os",
  },
  // The rest of what every Mac app answers to. The menu bar owns them
  // (src-tauri/src/menu.rs: AppKit's predefined items, and Parley's own Quit,
  // which saves a live meeting before exiting), so they are listed, not
  // bound — a cheat sheet without ⌘Q looks like an app without it.
  {
    id: "window.minimize",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: "m" }],
    labelKey: "cmd.window.minimize",
    ownedBy: "os",
    macOnly: true,
  },
  {
    id: "window.fullscreen",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, ctrl: true, key: "f" }],
    labelKey: "cmd.window.fullscreen",
    ownedBy: "os",
    macOnly: true,
  },
  {
    id: "app.hide",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: "h" }],
    labelKey: "cmd.app.hide",
    ownedBy: "os",
    macOnly: true,
  },
  {
    id: "app.quit",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: "q" }],
    labelKey: "cmd.app.quit",
    ownedBy: "os",
    macOnly: true,
  },
  {
    id: "zoom.in",
    group: "global",
    scope: "global",
    keys: [
      { ...MOD, key: "=", native: "CmdOrCtrl+=" },
      // The shifted spelling of the same key. The menu claims ⌘= only, so this
      // one stays webview-bound on every platform.
      { ...MOD, key: "+", shift: "any", alias: true },
    ],
    labelKey: "cmd.zoom.in",
  },
  {
    id: "zoom.out",
    group: "global",
    scope: "global",
    keys: [
      { ...MOD, key: "-", native: "CmdOrCtrl+-" },
      { ...MOD, key: "_", shift: "any", alias: true },
    ],
    labelKey: "cmd.zoom.out",
  },
  {
    id: "zoom.reset",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: "0", native: "CmdOrCtrl+0" }],
    labelKey: "cmd.zoom.reset",
  },
  // Edit › Undo / Redo. In a text field they are its own undo; elsewhere they
  // step Parley's edits (the transcript's replace). See lib/edit/undo.ts.
  {
    id: "edit.undo",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, key: "z", native: "CmdOrCtrl+Z" }],
    labelKey: "cmd.edit.undo",
  },
  {
    id: "edit.redo",
    group: "global",
    scope: "global",
    keys: [{ ...MOD, shift: true, key: "z", native: "Shift+CmdOrCtrl+Z" }],
    labelKey: "cmd.edit.redo",
  },

  // ── file (main window) ──────────────────────────────────────────────────
  {
    id: "file.newDraft",
    group: "file",
    scope: "main",
    // ⌘N is "new document" everywhere; in Parley the new thing is a meeting
    // draft — the 新增會議草稿 button. Not "start recording": that is ⌘R, and
    // a reflexive ⌘N must never switch a microphone on.
    keys: [{ ...MOD, key: "n", native: "CmdOrCtrl+N" }],
    labelKey: "cmd.file.newDraft",
  },
  {
    id: "file.newFolder",
    group: "file",
    scope: "main",
    // ⇧⌘N, Finder's New Folder.
    keys: [{ ...MOD, shift: true, key: "n", native: "Shift+CmdOrCtrl+N" }],
    labelKey: "cmd.file.newFolder",
  },

  // ── navigation (main window) ────────────────────────────────────────────
  {
    id: "nav.jumpTo",
    group: "nav",
    scope: "main",
    keys: [{ ...MOD, key: "k", native: "CmdOrCtrl+K" }],
    labelKey: "cmd.nav.jumpTo",
    whileTyping: true,
  },
  {
    id: "nav.back",
    group: "nav",
    scope: "main",
    keys: [
      { ...MOD, key: "[", native: "CmdOrCtrl+[" },
      { ...MOD, key: "ArrowLeft" },
    ],
    labelKey: "cmd.nav.back",
  },
  {
    id: "nav.forward",
    group: "nav",
    scope: "main",
    keys: [
      { ...MOD, key: "]", native: "CmdOrCtrl+]" },
      { ...MOD, key: "ArrowRight" },
    ],
    labelKey: "cmd.nav.forward",
  },
  {
    id: "nav.home",
    group: "nav",
    scope: "main",
    keys: [{ ...MOD, key: "1", native: "CmdOrCtrl+1" }],
    labelKey: "cmd.nav.home",
  },
  {
    id: "nav.library",
    group: "nav",
    scope: "main",
    keys: [{ ...MOD, key: "2", native: "CmdOrCtrl+2" }],
    labelKey: "cmd.nav.library",
  },
  {
    id: "nav.study",
    group: "nav",
    scope: "main",
    keys: [{ ...MOD, key: "3", native: "CmdOrCtrl+3" }],
    labelKey: "cmd.nav.study",
  },
  {
    id: "view.toggleSidebar",
    group: "nav",
    scope: "main",
    keys: [{ ...MOD, key: "b", native: "CmdOrCtrl+B" }],
    labelKey: "cmd.view.toggleSidebar",
  },
  // Safari's and Chrome's next/previous tab, for the study page's tabs.
  // The same three keys for EVERY tab strip — the study page's tabs, 語境庫's,
  // the meeting window's, Settings' categories — so there is one thing to
  // learn. Whichever strip is on screen claims them (lib/commands/tabs.ts).
  {
    id: "tabs.select",
    group: "nav",
    scope: "tabs",
    // ⌘1 is the first tab, ⌘2 the second… — a browser's tab keys. Elsewhere
    // ⌘1–⌘3 go Home / Library / the recording.
    keys: ["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((key) => ({ ...MOD, key })),
    labelKey: "cmd.tabs.select",
    shadows: ["nav.home", "nav.library", "nav.study"],
    range: true,
    // A digit with ⌘ types nothing, so it may switch tabs from inside a field
    // (the meeting window's notes box, say).
    whileTyping: true,
  },
  {
    id: "tabs.prev",
    group: "nav",
    scope: "tabs",
    keys: [
      { ...MOD, key: "ArrowLeft" },
      { ...MOD, shift: true, key: "[" },
      // With shift held most layouts report the shifted character instead.
      { ...MOD, shift: true, key: "{", alias: true },
    ],
    labelKey: "cmd.tabs.prev",
    // ⌘← is Back elsewhere; under a tab strip ⌘[ (and the mouse's side
    // button) still are. Not while typing: in a field ⌘← is line start.
    shadows: ["nav.back"],
  },
  {
    id: "tabs.next",
    group: "nav",
    scope: "tabs",
    keys: [
      { ...MOD, key: "ArrowRight" },
      { ...MOD, shift: true, key: "]" },
      { ...MOD, shift: true, key: "}", alias: true },
    ],
    labelKey: "cmd.tabs.next",
    shadows: ["nav.forward"],
  },

  // ── settings window ─────────────────────────────────────────────────────
  {
    id: "settings.find",
    group: "nav",
    scope: "settings",
    keys: [{ ...MOD, key: "f" }],
    labelKey: "cmd.settings.find",
    whileTyping: true,
  },

  // ── library ─────────────────────────────────────────────────────────────
  {
    id: "library.find",
    group: "library",
    scope: "library",
    keys: [{ ...MOD, key: "f" }],
    labelKey: "cmd.library.find",
    // Re-selects the query when the search box already has focus.
    whileTyping: true,
  },

  // ── meeting (main window) ───────────────────────────────────────────────
  {
    id: "meeting.start",
    group: "meeting",
    scope: "main",
    // START only. Ending a meeting is not undoable, and ⌘R is the most
    // reflexively-pressed chord on the platform ("reload") — someone reaching
    // for a refresh must not stop a recording that is running. Ending stays a
    // button you have to look at.
    keys: [{ ...MOD, key: "r", native: "CmdOrCtrl+R" }],
    labelKey: "cmd.meeting.start",
  },
  {
    id: "meeting.togglePause",
    group: "meeting",
    scope: "main",
    keys: [{ ...MOD, shift: true, key: "p", native: "Shift+CmdOrCtrl+P" }],
    labelKey: "cmd.meeting.togglePause",
  },
  {
    id: "meeting.toggleMicMute",
    group: "meeting",
    scope: "main",
    // ⇧⌘M / Ctrl+Shift+M: M for mic (Teams' own mute chord). ⌘M alone is the
    // system's Minimize, so shift is what keeps the two apart.
    keys: [{ ...MOD, shift: true, key: "m", native: "Shift+CmdOrCtrl+M" }],
    labelKey: "cmd.meeting.toggleMicMute",
  },
  {
    id: "meeting.askCoach",
    group: "meeting",
    scope: "main",
    // ⌘J / Ctrl+J: the meeting window's ask box, its quick questions open —
    // then 1–5 asks one. Bound by MeetingFloatingWindow while a meeting runs.
    // It fires from the notes too: asking the coach mid-sentence is the point.
    keys: [{ ...MOD, key: "j" }],
    labelKey: "cmd.meeting.askCoach",
    whileTyping: true,
  },

  // ── replay workbench ────────────────────────────────────────────────────
  {
    id: "replay.togglePlay",
    group: "replay",
    scope: "replay",
    keys: [{ key: " " }],
    labelKey: "cmd.replay.togglePlay",
  },
  {
    id: "replay.back5",
    group: "replay",
    scope: "replay",
    keys: [{ key: "ArrowLeft" }],
    labelKey: "cmd.replay.back5",
  },
  {
    id: "replay.forward5",
    group: "replay",
    scope: "replay",
    keys: [{ key: "ArrowRight" }],
    labelKey: "cmd.replay.forward5",
  },
  {
    id: "replay.back10",
    group: "replay",
    scope: "replay",
    keys: [{ shift: true, key: "ArrowLeft" }],
    labelKey: "cmd.replay.back10",
  },
  {
    id: "replay.forward10",
    group: "replay",
    scope: "replay",
    keys: [{ shift: true, key: "ArrowRight" }],
    labelKey: "cmd.replay.forward10",
  },
  {
    id: "replay.toStart",
    group: "replay",
    scope: "replay",
    keys: [{ key: "Home" }],
    labelKey: "cmd.replay.toStart",
  },
  {
    id: "replay.toEnd",
    group: "replay",
    scope: "replay",
    keys: [{ key: "End" }],
    labelKey: "cmd.replay.toEnd",
  },
  {
    id: "replay.find",
    group: "replay",
    scope: "replay",
    keys: [{ ...MOD, key: "f" }],
    labelKey: "cmd.replay.find",
    // Must keep working once the find field it opens has focus.
    whileTyping: true,
  },
  {
    id: "replay.replace",
    group: "replay",
    scope: "replay",
    // ⌥⌘F / Ctrl+Alt+F — the find-and-replace chord of VS Code and Xcode.
    keys: [{ ...MOD, alt: true, key: "f" }],
    labelKey: "cmd.replay.replace",
    // Same as find: it re-targets the bar while one of its fields has focus.
    whileTyping: true,
  },
  // ⌘G / ⇧⌘G — find next / previous, as in every Mac app with a find bar.
  // Enter / ⇧Enter do the same inside the field; these work from anywhere.
  {
    id: "replay.findNext",
    group: "replay",
    scope: "replay",
    keys: [{ ...MOD, key: "g" }],
    labelKey: "cmd.replay.findNext",
    whileTyping: true,
  },
  {
    id: "replay.findPrev",
    group: "replay",
    scope: "replay",
    keys: [{ ...MOD, shift: true, key: "g" }],
    labelKey: "cmd.replay.findPrev",
    whileTyping: true,
  },

  // ── voice typing ────────────────────────────────────────────────────────
  {
    id: "voice.pushToTalk",
    group: "voice",
    scope: "global",
    keys: [],
    labelKey: "cmd.voice.pushToTalk",
    ownedBy: "native-hotkey",
    dynamicKeys: "voiceTyping",
  },
] as const;

/** Derived from the table, never hand-written — an id that is not in
 *  {@link COMMANDS} must not type-check at a call site. */
export type CommandId = (typeof TABLE)[number]["id"];

export interface CommandDef extends CommandShape {
  id: CommandId;
}

/** The table, checked against {@link CommandDef}. A row with a typo'd group,
 *  scope or label key fails here rather than at the sheet that renders it. */
export const COMMANDS: readonly CommandDef[] = TABLE;

const BY_ID = new Map<CommandId, CommandDef>(COMMANDS.map((c) => [c.id, c]));

/** Look a command up. Throws rather than returning undefined: every call site
 *  passes a literal id, so a miss is a typo, and a silently unbound shortcut is
 *  the exact failure this table exists to prevent. */
export function command(id: CommandId): CommandDef {
  const found = BY_ID.get(id);
  if (!found) throw new Error(`unknown command: ${id}`);
  return found;
}

/** Every command a given scope is responsible for installing. */
export function commandsInScope(scope: CommandScope): CommandDef[] {
  return COMMANDS.filter((c) => c.scope === scope);
}

/** Cheat-sheet input: the commands of one group, in table order. */
export function commandsInGroup(group: CommandGroup): CommandDef[] {
  return COMMANDS.filter((c) => c.group === group);
}

/** A chord's identity for conflict comparison. Modifier state is part of it —
 *  ⌘K and ⇧⌘K are different keys — and `"any"` shift is folded to `*` because
 *  it collides with BOTH shifted and unshifted spellings of the same key. */
export function chordKey(chord: Chord): string {
  return [
    chord.mod ? "1" : "0",
    shiftSlot(chord.shift),
    chord.alt ? "1" : "0",
    chord.key.toLowerCase(),
  ].join("+");
}

/** The shift slot of a {@link chordKey}. `"any"` becomes a wildcard rather than
 *  a value, so a shift-agnostic chord is seen to collide with BOTH the shifted
 *  and the unshifted spelling of the same key. */
function shiftSlot(shift: Chord["shift"]): string {
  if (shift === "any") return "*";
  return shift ? "1" : "0";
}

/** One of the two takes the other's chords over on purpose (see
 *  CommandShape.shadows). */
function shadowsEither(a: CommandDef, b: CommandDef): boolean {
  return !!a.shadows?.includes(b.id) || !!b.shadows?.includes(a.id);
}

/**
 * The chords of `def` that a command live in one of `scopes` has taken over —
 * the sheet leaves them out, and the binder lets the inner command have them.
 */
export function shadowedChordKeys(def: CommandDef, scopes: readonly CommandScope[]): Set<string> {
  const keys = new Set<string>();
  for (const other of COMMANDS) {
    if (!other.shadows?.includes(def.id) || !scopes.includes(other.scope)) continue;
    for (const chord of other.keys) keys.add(chordKey(chord));
  }
  return keys;
}

export interface Conflict {
  chord: string;
  ids: CommandId[];
}

/**
 * Two bindable commands claiming the same chord in scopes that can be live at
 * once (see {@link PARENT_SCOPE}): ⌘F in `library` and in `replay` is fine,
 * because the main window never shows both.
 *
 * Commands the webview never binds are excluded: ⌘W is listed for the sheet's
 * benefit and claimed by Tauri's default menu, so it collides with nothing.
 */
export function findConflicts(): Conflict[] {
  const byChord = new Map<string, CommandDef[]>();
  for (const c of COMMANDS) {
    if (c.ownedBy) continue;
    for (const chord of c.keys) {
      const k = chordKey(chord);
      const defs = byChord.get(k) ?? [];
      if (!defs.includes(c)) defs.push(c);
      byChord.set(k, defs);
    }
  }
  const conflicts: Conflict[] = [];
  for (const [chord, defs] of byChord) {
    const clash = defs.filter((a) =>
      defs.some((b) => a !== b && scopesOverlap(a.scope, b.scope) && !shadowsEither(a, b))
    );
    if (clash.length > 1) conflicts.push({ chord, ids: clash.map((d) => d.id) });
  }
  return conflicts;
}
