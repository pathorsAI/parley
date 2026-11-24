import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Copy, Download, Loader2, Mic, Pencil, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { useStore } from "../lib/store";
import { useCommandShortcut } from "../lib/commands/bind";
import { shortcutCaps } from "../lib/voiceTyping/caps";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  dictationAudioFileName,
  keptRecordings,
  retryVoiceEntry,
} from "../lib/voiceTyping/audioStore";
import * as ipc from "../lib/ipc/commands";
import {
  awaitsRetry,
  clearVoiceEntries,
  deleteVoiceEntry,
  listenForVoiceHistoryChanged,
  listVoiceEntries,
  updateVoiceEntryText,
  type VoiceEntry,
} from "../lib/voiceTyping/history";
import { detectCorrection } from "../lib/dictionary/diffCorrection";
import {
  addEntry,
  isIgnoredTwice,
  noteCorrection,
  removeEntry,
  removeVariant,
  recognitionTerms,
  whenDictionaryReady,
} from "../lib/dictionary";
import { type UnlistenFn } from "../lib/ipc/events";

/**
 * Past voice-typing dictations: search, copy, delete one, clear all — and fix
 * one after the fact. An edit here runs the same diff the overlay does when the
 * user corrects a word in place, so a mishearing noticed later still teaches
 * the dictionary.
 */
export function VoiceTypingHistory({ locale }: Readonly<{ locale: string }>) {
  const { t } = useI18n();
  const voiceTypingShortcut = useStore((s) => s.settings.voiceTypingShortcut);
  const [entries, setEntries] = useState<VoiceEntry[] | null>(null);
  const [query, setQuery] = useState("");
  // ⌘F: this page's search box (the library's own binding stands down here).
  const searchRef = useRef<HTMLInputElement>(null);
  useCommandShortcut("library.find", () => {
    searchRef.current?.focus();
    searchRef.current?.select();
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /** The correction an edit just revealed, offered on the row that produced it. */
  const [learn, setLearn] = useState<{ entryId: string; from: string; to: string } | null>(null);
  /** The recordings still on disk (audioStore.ts prunes old ones): only a
   *  line whose recording is here can be transcribed again. */
  const [kept, setKept] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** The lines being transcribed again right now. */
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(() => new Set());

  // Re-reads can overlap (a broadcast and this component's own post-edit
  // refresh both fire for one change), so only the newest read may land: an
  // older one resolving last must not put a stale list back.
  const listSeq = useRef(0);
  // A refresh never clobbers an edit in progress. It only replaces `entries`
  // (plus dropping state that points at a row that no longer exists); it never
  // touches `draft` or `query`. The edit <Input> is controlled by `draft`,
  // seeded once in startEdit, not by `e.text`. Rows are keyed by the stable
  // `e.id`, so a new dictation prepending a row inserts a sibling and React
  // keeps the edited row mounted — focus and caret survive. And the onBlur
  // closure is rebuilt every render with the fresh `e`, so commitEdit still
  // diffs against the stored text. No "pause while editing" flag is needed.
  const refresh = useCallback(() => {
    const seq = ++listSeq.current;
    Promise.all([listVoiceEntries(), keptRecordings()])
      .then(([list, recordings]) => {
        if (seq !== listSeq.current) return;
        setEntries(list);
        setKept(new Map([...recordings].map(([id, a]) => [id, a.path])));
        // The row being edited (or offering "learn") is gone — deleted, or
        // cleared — so drop the state that would otherwise dangle.
        setEditingId((id) => (id && !list.some((e) => e.id === id) ? null : id));
        setLearn((l) => (l && !list.some((e) => e.id === l.entryId) ? null : l));
      })
      .catch((error) =>
        log.warn("voice typing history: list failed", { error: String(error) }),
      );
  }, []);
  useEffect(refresh, [refresh]);

  // The list used to read the file only when it mounted, so a dictation made
  // while it was on screen stayed invisible until the user switched library
  // nodes and back. The history module now broadcasts every write; re-read on
  // each one. listen() resolves on a later tick, so a cleanup that runs first
  // (StrictMode's double mount) must still unlisten the late arrival.
  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    listenForVoiceHistoryChanged(() => refresh())
      .then((un) => {
        if (cancelled) {
          un();
          return;
        }
        unlisten = un;
        // Close the gap between the mount read above and the listener going
        // live: an append that landed in those few ms has no event left to
        // deliver. Reading ~100 JSONL lines again is cheap.
        refresh();
      })
      .catch((error) =>
        log.warn("voice typing history: listen failed", { error: String(error) }),
      );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh]);

  // Dictations are read back the same day or the next, so the time leads:
  // 「10:42」 today, 「昨天 18:03」, and a full date only past that.
  const stamp = useMemo(() => {
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const full = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    return (ts: number): string => {
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      const today = midnight.getTime();
      midnight.setDate(midnight.getDate() - 1);
      if (ts >= today) return time.format(ts);
      if (ts >= midnight.getTime()) return `${t("library.timeline.yesterday")} ${time.format(ts)}`;
      return full.format(ts);
    };
  }, [locale, t]);

  const filtered = useMemo(() => {
    if (!entries) return null;
    const q = query.trim().toLowerCase();
    return q ? entries.filter((e) => e.text.toLowerCase().includes(q)) : entries;
  }, [entries, query]);

  async function copy(
    text: string,
    note: "history.voiceTyping.copied" | "history.voiceTyping.retried" = "history.voiceTyping.copied",
  ) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t(note));
    } catch {
      /* ignore */
    }
  }

  function startEdit(e: VoiceEntry) {
    setLearn(null);
    setDraft(e.text);
    setEditingId(e.id);
  }

  /** Save the edited text, then ask whether the change was a mishearing worth
   *  learning. The dictated text is both the baseline and what was "inserted" —
   *  the whole entry is ours, so the diff may land anywhere in it. */
  async function commitEdit(e: VoiceEntry) {
    const next = draft.trim();
    setEditingId(null);
    if (!next || next === e.text) return;
    await updateVoiceEntryText(e.id, next);
    // The change broadcast re-reads as well; these direct refreshes (here, in
    // remove and in clearAll) cover a broadcast that never arrives, and the
    // sequence guard in refresh makes the duplicate read harmless.
    refresh();
    // Both the "already declined this" check and the add that may follow need
    // the real dictionary, not this window's pre-hydration blank.
    await whenDictionaryReady();
    const hit = detectCorrection(
      e.text,
      next,
      e.text,
      recognitionTerms(useStore.getState().settings),
    );
    if (!hit || isIgnoredTwice(hit.from, hit.to)) return;
    // The same fix a second time: learn it, and offer an undo instead of a
    // question (the overlay does the same for in-place corrections).
    if (noteCorrection(hit.from, hit.to) === "learn") {
      const added = addEntry({ phrase: hit.to, variants: [hit.from], source: "correction" });
      if (!added) return;
      toast.success(t("dict.suggest.learned", { from: hit.from, to: hit.to }), {
        action: {
          label: t("dict.suggest.undo"),
          onClick: () => {
            if (added.kind === "entry") removeEntry(added.entryId);
            else removeVariant(added.entryId, added.variant);
          },
        },
      });
      return;
    }
    setLearn({ entryId: e.id, ...hit });
  }

  /** Transcribe a line again from its recording (Typeless's "Retry"): the
   *  result replaces the line and goes on the clipboard, since the field it
   *  was dictated into is long gone. */
  async function retry(e: VoiceEntry) {
    setRetrying((s) => new Set(s).add(e.id));
    try {
      const r = await retryVoiceEntry(e, useStore.getState().settings);
      if (r.kind === "done") {
        await copy(r.text, "history.voiceTyping.retried");
      } else if (r.kind === "silent") {
        toast(t("history.voiceTyping.retrySilent"));
      } else if (r.kind === "missing") {
        toast.error(t("history.voiceTyping.retryMissing"));
      } else {
        toast.error(t(`history.voiceTyping.retryFailed.${r.reason}`));
      }
    } finally {
      setRetrying((s) => {
        const next = new Set(s);
        next.delete(e.id);
        return next;
      });
      refresh();
    }
  }

  /** Save a line's recording where the user picks (Typeless's "Download
   *  audio"), then show it in Finder / Explorer — the same path the replay
   *  screen's export takes. */
  async function downloadAudio(e: VoiceEntry) {
    const src = e.audioId ? kept.get(e.audioId) : undefined;
    if (!src) {
      toast.error(t("history.voiceTyping.retryMissing"));
      return;
    }
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const dst = await save({
        defaultPath: dictationAudioFileName(e.ts),
        filters: [{ name: "Audio", extensions: ["ogg"] }],
      });
      if (!dst) return;
      await ipc.exportRecording({ src, dst });
      const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
      await revealItemInDir(dst);
    } catch (error) {
      log.warn("voice typing history: audio download failed", { error: String(error) });
      toast.error(t("history.voiceTyping.downloadFailed"));
    }
  }

  async function remove(id: string) {
    await deleteVoiceEntry(id);
    refresh();
  }

  async function clearAll() {
    await clearVoiceEntries();
    refresh();
  }

  let content;
  if (filtered === null) {
    content = (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("history.loading")}
      </div>
    );
  } else if (filtered.length === 0) {
    content = (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
        <Mic className="size-8 opacity-40" />
        <p className="text-sm">{t("history.voiceTyping.empty")}</p>
        {/* Name the trigger this install actually has, not the macOS default:
            the hint is the only place someone who has never dictated learns
            which keys to press, and Option+Space is neither the Windows
            default nor whatever combo the user recorded. */}
        <p className="max-w-xs text-xs opacity-70">
          {t("history.voiceTyping.emptyHint", {
            shortcut: shortcutCaps(voiceTypingShortcut, t),
          })}
        </p>
      </div>
    );
  } else {
    content = (
      <div className="flex flex-col">
        {filtered.map((e) => (
          <div key={e.id} className="group/row flex items-start gap-3 border-b border-border py-3 last:border-b-0">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              {editingId === e.id ? (
                <Input
                  autoFocus
                  value={draft}
                  onChange={(ev) => setDraft(ev.target.value)}
                  onBlur={() => {
                    commitEdit(e).catch((error) =>
                      log.warn("voice typing history: edit commit failed", {
                        id: e.id,
                        error: String(error),
                      }),
                    );
                  }}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter") {
                      ev.preventDefault();
                      ev.currentTarget.blur();
                    } else if (ev.key === "Escape") {
                      ev.preventDefault();
                      setEditingId(null);
                    }
                  }}
                  className="h-8 text-sm"
                />
              ) : (
                e.text ? (
                  <p className="select-text whitespace-pre-wrap break-words text-sm leading-snug">
                    {e.text}
                  </p>
                ) : (
                  // A recording nothing was transcribed from yet.
                  <p className="text-sm italic leading-snug text-muted-foreground">
                    {t("history.voiceTyping.untranscribed", {
                      seconds: Math.max(1, Math.round((e.durationMs ?? 0) / 1000)),
                    })}
                  </p>
                )
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] tabular-nums text-muted-foreground">{stamp(e.ts)}</span>
                {/* Which polish produced the text; tidy is the default, so only
                    concise names its style. Raw pastes and older lines carry
                    no style and get no label. */}
                {e.polishStyle && (
                  <span className="rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
                    {t(
                      e.polishStyle === "concise"
                        ? "history.voiceTyping.polishedConcise"
                        : e.polishStyle === "faithful"
                          ? "history.voiceTyping.polishedFaithful"
                          : "history.voiceTyping.polished",
                    )}
                  </span>
                )}
                {/* Esc cancelled it and no Undo brought it back: the text
                    never left Parley, so this line is the only copy (#640). */}
                {e.outcome === "cancelled" && (
                  <span className="rounded bg-warning px-1.5 py-px text-[10px] text-warning-foreground">
                    {t("history.voiceTyping.cancelled")}
                  </span>
                )}
                {/* Neither the stream nor its recording came back, or the app
                    quit mid-dictation: the recording is the dictation. */}
                {e.outcome === "failed" && (
                  <span className="rounded bg-warning px-1.5 py-px text-[10px] text-warning-foreground">
                    {t("history.voiceTyping.failed")}
                  </span>
                )}
                {e.outcome === "unsent" && (
                  <span className="rounded bg-warning px-1.5 py-px text-[10px] text-warning-foreground">
                    {t("history.voiceTyping.unsent")}
                  </span>
                )}
                {/* Waiting on a retry: the way back is on the row itself, not
                    behind a hover. */}
                {awaitsRetry(e) && e.audioId && kept.has(e.audioId) && (
                  <button
                    type="button"
                    disabled={retrying.has(e.id)}
                    className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/20 disabled:opacity-60"
                    onClick={() => {
                      retry(e).catch((error) =>
                        log.warn("voice typing history: retry failed", { error: String(error) }),
                      );
                    }}
                  >
                    {retrying.has(e.id) ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <RotateCcw className="size-3" />
                    )}
                    {t(retrying.has(e.id) ? "history.voiceTyping.retrying" : "history.voiceTyping.retry")}
                  </button>
                )}
                {e.appBundleId && (
                  <span className="rounded bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
                    {e.appBundleId}
                  </span>
                )}
              </div>
              {/* The edit looked like a mishearing — offer it to the dictionary
                  once, right where it happened. */}
              {learn?.entryId === e.id && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/20"
                    onClick={() => {
                      addEntry({
                        phrase: learn.to,
                        variants: [learn.from],
                        source: "correction",
                      });
                      setLearn(null);
                      toast.success(t("history.voiceTyping.learned"));
                    }}
                  >
                    <Plus className="size-3" />
                    {t("history.voiceTyping.learn", { from: learn.from, to: learn.to })}
                  </button>
                  <button
                    type="button"
                    aria-label={t("history.voiceTyping.learnDismiss")}
                    title={t("history.voiceTyping.learnDismiss")}
                    className="grid size-5 place-items-center rounded-full text-muted-foreground hover:text-foreground"
                    onClick={() => setLearn(null)}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover/row:opacity-100">
              {/* Any line whose recording is still kept can be transcribed
                  again — a misheard one too, not only a failed one. */}
              {e.audioId && kept.has(e.audioId) && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label={t("history.voiceTyping.downloadAudio")}
                  title={t("history.voiceTyping.downloadAudio")}
                  onClick={() => {
                    downloadAudio(e).catch((error) =>
                      log.warn("voice typing history: audio download failed", { error: String(error) }),
                    );
                  }}
                >
                  <Download className="size-3.5" />
                </Button>
              )}
              {!awaitsRetry(e) && e.audioId && kept.has(e.audioId) && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  disabled={retrying.has(e.id)}
                  aria-label={t("history.voiceTyping.retry")}
                  title={t("history.voiceTyping.retry")}
                  onClick={() => {
                    retry(e).catch((error) =>
                      log.warn("voice typing history: retry failed", { error: String(error) }),
                    );
                  }}
                >
                  {retrying.has(e.id) ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="size-3.5" />
                  )}
                </Button>
              )}
              <Button
                size="icon"
                variant="ghost"
                className="size-7"
                aria-label={t("history.voiceTyping.edit")}
                title={t("history.voiceTyping.edit")}
                onClick={() => startEdit(e)}
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-7"
                aria-label={t("history.voiceTyping.copy")}
                title={t("history.voiceTyping.copy")}
                onClick={() => {
                  copy(e.text).catch((error) =>
                    log.warn("voice typing history: copy failed", {
                      id: e.id,
                      error: String(error),
                    }),
                  );
                }}
              >
                <Copy className="size-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 text-muted-foreground hover:text-destructive"
                aria-label={t("history.voiceTyping.delete")}
                title={t("history.voiceTyping.delete")}
                onClick={() => {
                  remove(e.id).catch((error) =>
                    log.warn("voice typing history: delete failed", {
                      id: e.id,
                      error: String(error),
                    }),
                  );
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
        <h1 className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight">
          <Mic className="size-4 text-muted-foreground" />
          {t("history.voiceTyping.title")}
        </h1>
        {entries && (
          <span className="text-[11px] tabular-nums text-muted-foreground">{entries.length}</span>
        )}
        {entries && entries.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-8 gap-1.5 px-2 text-[11px] text-muted-foreground"
            onClick={() => {
              clearAll().catch((error) =>
                log.warn("voice typing history: clear failed", { error: String(error) }),
              );
            }}
          >
            <Trash2 className="size-3.5" />
            {t("history.voiceTyping.clearAll")}
          </Button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {entries && entries.length > 0 && (
          <div className="relative mb-3 max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("history.voiceTyping.search")}
              className="h-8 pl-8 text-sm"
            />
          </div>
        )}

        {content}
      </div>
    </>
  );
}
