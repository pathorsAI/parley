import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Copy, Loader2, Mic, RotateCcw, Search, Trash2 } from "lucide-react";
import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { useStore } from "../lib/store";
import { useCommandShortcut } from "../lib/commands/bind";
import { shortcutCaps } from "../lib/voiceTyping/caps";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { keptRecordings, retryVoiceEntry } from "../lib/voiceTyping/audioStore";
import {
  awaitsRetry,
  clearVoiceEntries,
  deleteVoiceEntry,
  listenForVoiceHistoryChanged,
  listVoiceEntries,
  type VoiceEntry,
} from "../lib/voiceTyping/history";
import { type UnlistenFn } from "../lib/ipc/events";

/**
 * Past voice-typing dictations: search, copy, delete one, clear all — and
 * transcribe one again from its recording while that is still kept. Fixing a
 * word is left to wherever the text is pasted; the overlay still learns from a
 * correction made in place.
 */
function polishStyleMessageKey(
  style: string,
):
  | "history.voiceTyping.polishedConcise"
  | "history.voiceTyping.polishedFaithful"
  | "history.voiceTyping.polished" {
  if (style === "concise") return "history.voiceTyping.polishedConcise";
  if (style === "faithful") return "history.voiceTyping.polishedFaithful";
  return "history.voiceTyping.polished";
}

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
  /** The recordings still on disk (audioStore.ts prunes old ones): only a
   *  line whose recording is here can be transcribed again. */
  const [kept, setKept] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** The lines being transcribed again right now. */
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(() => new Set());

  // Re-reads can overlap (a broadcast and this component's own refresh after
  // a delete or retry both fire for one change), so only the newest read may
  // land: an older one resolving last must not put a stale list back.
  const listSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++listSeq.current;
    Promise.all([listVoiceEntries(), keptRecordings()])
      .then(([list, recordings]) => {
        if (seq !== listSeq.current) return;
        setEntries(list);
        setKept(new Map([...recordings].map(([id, a]) => [id, a.path])));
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

  /** Transcribe a line again from its recording: the result replaces the
   *  line and goes on the clipboard, since the field it was dictated into is
   *  long gone. */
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
              {e.text ? (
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
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] tabular-nums text-muted-foreground">{stamp(e.ts)}</span>
                {/* Which polish produced the text; tidy is the default, so only
                    concise names its style. Raw pastes and older lines carry
                    no style and get no label. */}
                {e.polishStyle && (
                  <span className="rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
                    {t(polishStyleMessageKey(e.polishStyle))}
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
            </div>
            <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover/row:opacity-100">
              {/* Any line whose recording is still kept can be transcribed
                  again — a misheard one too, not only a failed one. */}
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
