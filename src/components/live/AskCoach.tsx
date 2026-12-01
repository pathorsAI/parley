import { useEffect, useId, useRef, useState } from "react";
import { ArrowUp, Loader2, MessageCircle, Sparkles } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useStickToBottom } from "../../lib/useStickToBottom";
import { modChordCap } from "../../lib/commands/format";
import { useI18n } from "../../i18n";
import { log } from "../../lib/log";
import { ASK_SUGGESTIONS, presetForKey, stepPreset, useCoachAsk } from "./coachAsk";

/** ⌘J / Ctrl+J, spelled for this OS. */
export function askCoachChord(): string {
  return modChordCap("j");
}

/**
 * The meeting window's ask box: type a question for the coach, or pick one of
 * the quick questions it opens on focus (and on ⌘J). With the list open and
 * nothing typed, a number asks that question straight away; ↑ ↓ walk it, Enter
 * asks the highlighted one or what was typed, Esc closes it.
 *
 * `compact`: the mini window's size.
 */
export function AskBox({
  onAsked,
  compact = false,
  className = "",
}: Readonly<{ onAsked: () => void; compact?: boolean; className?: string }>) {
  const { t } = useI18n();
  const ask = useCoachAsk((s) => s.ask);
  const busy = useCoachAsk((s) => s.cards.some((c) => c.busy));
  const focusPending = useCoachAsk((s) => s.focusPending);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(-1);
  const presets = ASK_SUGGESTIONS.map((k) => t(k));
  const showPresets = open && !draft;
  const listId = useId();

  // ⌘J: focus here, with the quick questions open (focus alone opens them,
  // but the box may already have focus with them closed).
  useEffect(() => {
    if (!focusPending) return;
    useCoachAsk.getState().takeFocusRequest();
    inputRef.current?.focus();
    setOpen(true);
  }, [focusPending]);

  function send(q: string) {
    if (!q.trim() || busy) return;
    ask(q).catch((error: unknown) => log.warn("coach: ask failed", { error: String(error) }));
    setDraft("");
    setOpen(false);
    setIdx(-1);
    onAsked();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      setIdx(-1);
      return;
    }
    if (!showPresets) {
      // Typing over a closed list: ↑ ↓ bring it back.
      if (!draft && (e.key === "ArrowDown" || e.key === "ArrowUp")) setOpen(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setIdx((i) => stepPreset(i, step, presets.length));
      return;
    }
    const pick = presetForKey(e.key, idx, presets.length);
    if (pick != null) {
      e.preventDefault();
      send(presets[pick]);
    }
  }

  return (
    <form
      data-no-drag
      className={`relative flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-input bg-background pr-1 ${
        compact ? "h-7 pl-2" : "h-8 pl-2.5"
      } ${className}`}
      onSubmit={(e) => {
        e.preventDefault();
        send(draft);
      }}
    >
      {showPresets && (
        // The keys stay with the input (it keeps focus); the list is a plain
        // list of buttons, the highlighted one marked aria-current.
        <div className="absolute right-0 bottom-full left-0 z-10 mb-2 flex flex-col rounded-lg border bg-popover p-1 shadow-lg">
          <span className="px-2 pt-1 pb-1.5 text-[11px] text-muted-foreground">{t("floating.presetsHint")}</span>
          <ul id={listId} aria-label={t("floating.presetsLabel")} className="flex flex-col">
            {presets.map((q, i) => (
              <li key={q}>
                <button
                  type="button"
                  aria-current={i === idx ? "true" : undefined}
                  tabIndex={-1}
                  // mousedown, not click: the input's blur would close the list first.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    send(q);
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors ${
                    i === idx ? "bg-primary/10 text-primary" : "text-foreground hover:bg-muted"
                  }`}
                >
                  <span
                    className={`w-3 shrink-0 text-center font-mono text-[11px] ${i === idx ? "" : "text-muted-foreground"}`}
                  >
                    {i + 1}
                  </span>
                  {q}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Sparkles aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setIdx(-1);
        }}
        onKeyDown={onKeyDown}
        aria-controls={showPresets ? listId : undefined}
        aria-expanded={showPresets}
        aria-label={t("floating.askPlaceholder")}
        placeholder={t("floating.askPlaceholder")}
        className={`min-w-0 flex-1 bg-transparent text-foreground outline-none select-text placeholder:text-muted-foreground ${
          compact ? "text-xs" : "text-sm"
        }`}
      />
      {!draft && !open && (
        <kbd className="pointer-events-none shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {askCoachChord()}
        </kbd>
      )}
      <button
        type="submit"
        aria-label={t("floating.send")}
        title={t("floating.send")}
        disabled={busy || !draft.trim()}
        className={`grid shrink-0 place-items-center rounded-md bg-primary text-primary-foreground transition-opacity disabled:opacity-60 ${
          compact ? "size-5" : "size-6"
        }`}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-3.5" />}
      </button>
    </form>
  );
}

/**
 * The 教練 tab: every question asked this meeting, oldest first, each with its
 * answer (streamed in as Markdown) — following the newest while the reader is
 * at the bottom. Before the first question, one line on how to ask.
 */
export function AskThread({ compact = false }: Readonly<{ compact?: boolean }>) {
  const { t } = useI18n();
  const cards = useCoachAsk((s) => s.cards);
  const { viewportRef } = useStickToBottom([cards]);

  if (cards.length === 0) {
    return (
      <p className={`m-auto px-4 text-center text-muted-foreground ${compact ? "text-xs" : "max-w-60 text-sm"}`}>
        {t("floating.coachEmpty", { key: askCoachChord() })}
      </p>
    );
  }
  return (
    <div
      ref={viewportRef}
      data-no-drag
      className={`min-h-0 flex-1 cursor-text overflow-y-auto select-text ${compact ? "px-2.5 py-2" : "px-4 py-3"}`}
    >
      {cards.map((c, i) => (
        <div key={c.id} className={i > 0 ? "mt-3 border-t pt-3" : undefined}>
          <p
            className={`mb-2 flex items-start gap-1.5 leading-5 text-muted-foreground ${compact ? "text-xs" : "text-sm"}`}
          >
            <MessageCircle className="mt-[3px] size-3.5 shrink-0" />
            <span className="min-w-0">{c.question}</span>
          </p>
          {c.answer ? (
            <div className={`prose dark:prose-invert max-w-none ${compact ? "prose-xs text-xs" : "prose-sm text-sm"}`}>
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{c.answer}</ReactMarkdown>
            </div>
          ) : (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          )}
        </div>
      ))}
    </div>
  );
}
