import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Puzzle } from "lucide-react";
import { useStore, speakerKey } from "../lib/store";
import { displaySpeakerLabel, labelContextOf } from "../lib/speakers/labels";
import { useStickToBottom } from "../lib/useStickToBottom";
import { useI18n } from "../i18n";
import { ScrollArea } from "@/components/ui/scroll-area";
import { extensionIdOf } from "../lib/types";
import { extensionName, useExtensions } from "../lib/extensions/store";

type Segment = ReturnType<typeof useStore.getState>["segments"][number];

/** `floating`: the floating meeting window's denser type (14px lines). */
export function TranscriptPanel({ variant = "default" }: Readonly<{ variant?: "default" | "floating" }> = {}) {
  const floating = variant === "floating";
  const { t } = useI18n();
  const segments = useStore((s) => s.segments);
  const labelCtx = useMemo(() => labelContextOf(segments), [segments]);
  const status = useStore((s) => s.meetingStatus);
  const names = useStore((s) => s.speakerNames);
  const highlightMs = useStore((s) => s.highlightMs);
  const setHighlightMs = useStore((s) => s.setHighlightMs);
  const runRefs = useRef<Record<string, HTMLElement | null>>({});
  const [flashId, setFlashId] = useState<string | null>(null);

  // Time-ordered, non-empty runs across both audio sources.
  const runs = useMemo(
    () =>
      segments
        .filter((s) => s.text.trim())
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs),
    [segments]
  );

  // Consecutive runs by the same speaker form one turn block.
  const blocks = useMemo(() => {
    const out: (typeof runs)[] = [];
    for (const r of runs) {
      const last = out[out.length - 1];
      if (last && speakerKey(last[0]) === speakerKey(r)) last.push(r);
      else out.push([r]);
    }
    return out;
  }, [runs]);

  const { viewportRef, following, scrollToBottom, programmaticScroll } = useStickToBottom([runs]);

  // Jump-to-timestamp from the debrief: scroll to the run covering that time
  // (or the nearest) and flash it. It goes through the hook so the arriving
  // segments don't immediately drag the view off the moment we jumped to.
  useEffect(() => {
    if (highlightMs == null || runs.length === 0) return;
    const target =
      runs.find((r) => highlightMs >= r.startMs && highlightMs <= r.endMs) ??
      runs.reduce((best, r) =>
        Math.abs(r.startMs - highlightMs) < Math.abs(best.startMs - highlightMs) ? r : best
      );
    programmaticScroll(() =>
      runRefs.current[target.id]?.scrollIntoView({ behavior: "smooth", block: "center" })
    );
    setFlashId(target.id);
    setHighlightMs(null); // consume the signal
    const timer = setTimeout(() => setFlashId(null), 2500);
    return () => clearTimeout(timer);
  }, [highlightMs, runs, setHighlightMs, programmaticScroll]);

  const registerRun = useCallback((id: string, el: HTMLElement | null) => {
    runRefs.current[id] = el;
  }, []);

  if (runs.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
        {status === "recording" || status === "paused"
          ? t("meeting.listening")
          : t("meeting.startPrompt")}
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <ScrollArea className="h-full" viewportRef={viewportRef}>
        <div className="select-text mx-auto max-w-3xl space-y-4 px-5 py-5">
          {blocks.map((block, bi) => {
            const tail = block[block.length - 1];
            return (
              <TranscriptBlock
                key={block[0].id}
                block={block}
                label={displaySpeakerLabel(block[0], names, t, labelCtx)}
                // The block holding the live (non-final) tail is the speaker talking now.
                live={bi === blocks.length - 1 && !tail.isFinal}
                // Only the block holding the flashed run sees the flash change.
                flashId={flashId !== null && block.some((r) => r.id === flashId) ? flashId : null}
                floating={floating}
                registerRun={registerRun}
              />
            );
          })}
        </div>
      </ScrollArea>

      {/* The way back to the tail, one click instead of a long drag. */}
      {!following && (
        <button
          type="button"
          onClick={() => scrollToBottom()}
          className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border bg-background/80 px-3 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur transition-colors hover:text-foreground"
        >
          <ArrowDown className="size-3" />
          {t("transcript.jumpToLatest")}
        </button>
      )}
    </div>
  );
}

interface TranscriptBlockProps {
  block: readonly Segment[];
  label: string;
  live: boolean;
  flashId: string | null;
  floating: boolean;
  registerRun: (id: string, el: HTMLElement | null) => void;
}

/**
 * One speaker's turn. Memoised on its runs' identities (the block array itself
 * is rebuilt on every update), so a new partial token re-renders the block it
 * lands in and leaves the rest of a long transcript alone. The mirror into the
 * meeting window keeps unchanged segments' identities for the same reason.
 */
const TranscriptBlock = memo(function TranscriptBlock({
  block,
  label,
  live,
  flashId,
  floating,
  registerRun,
}: Readonly<TranscriptBlockProps>) {
  return (
    <div>
      <div
        className={`flex items-center gap-1.5 text-xs font-semibold ${live ? "text-primary" : "text-muted-foreground"}`}
      >
        {label}
        <ExtensionSourceChip source={block[0].source} />
      </div>
      <p className={floating ? "mt-1 text-sm leading-[22px]" : "text-[15px] leading-7"}>
        {block.map((seg) => (
          <Fragment key={seg.id}>
            <TranscriptRun seg={seg} flash={flashId === seg.id} registerRun={registerRun} />{" "}
          </Fragment>
        ))}
      </p>
    </div>
  );
}, sameBlockProps);

function sameBlockProps(a: Readonly<TranscriptBlockProps>, b: Readonly<TranscriptBlockProps>): boolean {
  return (
    a.label === b.label &&
    a.live === b.live &&
    a.flashId === b.flashId &&
    a.floating === b.floating &&
    a.registerRun === b.registerRun &&
    a.block.length === b.block.length &&
    a.block.every((seg, i) => seg === b.block[i])
  );
}

const TranscriptRun = memo(function TranscriptRun({
  seg,
  flash,
  registerRun,
}: Readonly<{ seg: Segment; flash: boolean; registerRun: (id: string, el: HTMLElement | null) => void }>) {
  const ref = useCallback((el: HTMLElement | null) => registerRun(seg.id, el), [registerRun, seg.id]);
  return (
    <span
      ref={ref}
      className={`${seg.isFinal ? "text-foreground" : "text-muted-foreground"} ${flash ? "rounded bg-warning" : ""}`}
    >
      {seg.text}
      {!seg.isFinal && <span className="animate-pulse">▍</span>}
    </span>
  );
});

/** On a line an extension's live source wrote: which source (or extension) it is. */
function ExtensionSourceChip({ source }: Readonly<{ source: string }>) {
  const { t, language } = useI18n();
  const live = useExtensions((s) => s.liveSources[source]);
  const extensions = useExtensions((s) => s.extensions);
  const extensionId = extensionIdOf(source);
  if (!extensionId) return null;
  const name = extensionName(extensions, extensionId, language);
  return (
    <span
      title={t("extensions.transcript.from", { name })}
      className="inline-flex h-4 items-center gap-0.5 rounded-full border px-1.5 text-[10px] font-normal text-muted-foreground"
    >
      <Puzzle className="size-2.5" />
      {live?.label || name}
    </span>
  );
}
