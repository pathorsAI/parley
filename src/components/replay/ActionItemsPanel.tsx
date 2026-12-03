import { useMemo, useState } from "react";
import { CircleHelp, Clock, Loader2, User } from "lucide-react";
import { useStore, formatClock } from "../../lib/store";
import { useStudyArtifactDisplay } from "../../lib/analysis/studyPipeline";
import { missingProviderRequirement, providerGateKey } from "../../lib/ai/settings";
import { groupActionItemsByOwner, type ActionOwnerGroup } from "../../lib/analysis/actionItemOwners";
import { resolveSelf } from "../../lib/speakers/self";
import { useRelabel, useSpeakerLabel } from "../../lib/speakers/useRelabel";
import { SpeakerNameInput } from "./SpeakerNameInput";
import { useI18n } from "../../i18n";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { ActionItem, Severity } from "../../lib/types";

const SEVERITY_DOT: Record<Severity, string> = {
  info: "bg-info-foreground",
  warn: "bg-warning-foreground",
  critical: "bg-danger-foreground",
};

/**
 * REPLAY post-meeting action items: AI-generated follow-ups, each linked back to
 * the moment that motivated it. Auto-generated once analysis finishes (see
 * lib/analysis/studyPipeline.ts); read-only with a done-toggle. Regenerating is driven from
 * the titlebar's analysis chip, not a per-panel button. `onSeek` jumps the audio
 * to a linked moment.
 *
 * Items render grouped by owner, as the phones show them: the user first, then
 * each speaker in the order they first spoke, then people the items only name,
 * then 未指定 (lib/analysis/actionItemOwners.ts). Owners read by the speakers'
 * current names, so renaming a speaker in the transcript moves the header with
 * it. The page header's copy puts the same groups on the clipboard as numbered
 * lists (useHandoff's studyPageTextFromState).
 */
export function ActionItemsPanel({
  onSeek,
  embedded = false,
}: Readonly<{
  onSeek: (ms: number) => void;
  /** Render as a plain column (no own scroller) inside an already-scrolling
   *  page, e.g. the study report. */
  embedded?: boolean;
}>) {
  const { t } = useI18n();
  const stored = useStore((s) => s.actionItems);
  const segments = useStore((s) => s.segments);
  const speakerNames = useStore((s) => s.speakerNames);
  const speakerAliases = useStore((s) => s.speakerAliases);
  const label = useSpeakerLabel();
  const relabel = useRelabel();
  const marked = useStore((s) => s.selfSpeaker);
  const micActivity = useStore((s) => s.replay?.micActivity);
  const voiceSelf = useStore((s) => s.voiceSelfKey);
  // The item text cites speakers by the names they had when it was written;
  // it reads by their current names. Owners are grouped from the stored item
  // (its `ownerKey`), and headed by the speaker's current name.
  const items = useMemo(
    () =>
      stored.map((a) => {
        const text = relabel(a.text);
        return text === a.text ? a : { ...a, text };
      }),
    [stored, relabel],
  );
  const groups = useMemo(() => {
    const self = resolveSelf(segments, marked, micActivity, voiceSelf);
    return groupActionItemsByOwner(
      items,
      segments,
      speakerNames,
      (line) => !!self?.isSelf(line),
      label,
      relabel,
      speakerAliases,
    );
  }, [items, segments, speakerNames, speakerAliases, marked, micActivity, voiceSelf, label, relabel]);
  const status = useStore((s) => s.actionItemsStatus);
  const error = useStore((s) => s.actionItemsError);
  // null = configured. Otherwise the i18n key naming what's still missing.
  const gate = useStore((s) =>
    providerGateKey(missingProviderRequirement(s.settings, "deep"), "actionItems.noKey")
  );
  // "queued" = still idle, but the findings pass it waits on is coming — the
  // empty message would be a lie until that pass settles.
  const display = useStudyArtifactDisplay("actions");
  const running = status === "running";
  const pending = running || display === "queued";

  const body = (
    // `relative` anchors the status hint below, which hangs off the bottom edge
    // so it never adds or removes height as the list fills in.
    <div className={`relative flex flex-col ${embedded ? "" : "px-3 pb-8 pt-3"}`}>
          {/* A missing key only matters while there is nothing to show — a
              saved (or prewritten) checklist reads fine without one. */}
          {gate && items.length === 0 && (
            <p className="px-1 pt-4 text-center text-xs text-muted-foreground">{t(gate)}</p>
          )}
          {/* Rows in the checklist's own shape until the first item streams in;
              after that the items render live. */}
          {!gate && pending && items.length === 0 && <ActionItemSkeletonRows />}
          {!gate && status === "error" && (
            <p className="px-1 text-xs text-destructive">{t("actionItems.failed", { error: error ?? "—" })}</p>
          )}
          {!gate && status !== "error" && items.length === 0 && !pending && (
            <p className="px-1 pt-4 text-center text-xs text-muted-foreground">{t("actionItems.empty")}</p>
          )}

          {groups.map((g) => (
            <ActionItemGroupSection key={g.key ?? `${g.kind}:${g.name ?? ""}`} group={g} onSeek={onSeek} />
          ))}

      {/* Queued / still streaming. Absolutely placed in the gap under the list
          (the report's section spacing, or the scroller's bottom padding), so it
          comes and goes without moving anything. */}
      {!gate && pending && (
        <output
          className={`absolute flex items-center gap-1.5 text-[11px] text-muted-foreground ${
            embedded ? "left-1 top-full pt-1" : "bottom-2 left-4"
          }`}
        >
          {running ? <Loader2 className="size-3 animate-spin" /> : <Clock className="size-3" />}
          {running ? t("actionItems.generating") : t("actionItems.queued")}
        </output>
      )}
    </div>
  );

  if (embedded) return body;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ScrollArea className="min-h-0 flex-1">{body}</ScrollArea>
    </div>
  );
}

/** One action item as a small grey card: done toggle, the text, and the
 *  seekable timestamp on the same line at the right edge. The owner is the
 *  group's header, so the card doesn't repeat it. */
function ActionItemRow({ item: a, onSeek }: Readonly<{ item: ActionItem; onSeek: (ms: number) => void }>) {
  const toggle = useStore((s) => s.toggleActionItem);
  // Bound to a const so the seek callback keeps the non-null narrowing.
  const atMs = a.atMs;
  return (
    // A done item drops its card: what is left to do stands out, what is done recedes.
    <div className={cn("rounded-lg px-3 py-2.5 transition-colors", !a.done && "bg-muted/60")}>
      <label className="flex cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          checked={a.done}
          onChange={() => toggle(a.id)}
          className="mt-0.5 size-3.5 shrink-0 accent-primary"
        />
        <span
          className={cn("min-w-0 flex-1 text-xs font-medium leading-relaxed", a.done && "text-muted-foreground line-through")}
        >
          {a.text}
        </span>
        {atMs !== null && (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              onSeek(atMs);
            }}
            className="mt-px inline-flex shrink-0 items-center gap-1 text-[11px] text-primary hover:underline"
          >
            <span className={cn("size-2 rounded-full", a.severity ? SEVERITY_DOT[a.severity] : "bg-muted-foreground")} />
            <span className="tabular-nums">{formatClock(atMs)}</span>
          </button>
        )}
      </label>
    </div>
  );
}

/** The owner's name in a group header: a speaker's name opens a rename field
 *  on click; an owner who isn't a speaker (or nobody) is plain text. */
function OwnerName({
  name,
  speakerKey,
  custom,
  editing,
  onEditing,
  onRename,
  t,
}: Readonly<{
  name: ActionOwnerGroup["name"];
  speakerKey: string | undefined;
  custom: string | undefined;
  editing: boolean;
  onEditing: (editing: boolean) => void;
  onRename: (key: string, name: string) => void;
  t: ReturnType<typeof useI18n>["t"];
}>) {
  if (!speakerKey) {
    return (
      <span className="min-w-0 flex-1 truncate text-xs font-semibold">
        {name ?? t("actionItems.owner.unassigned")}
      </span>
    );
  }
  if (editing) {
    return (
      <span className="min-w-0 flex-1">
        <SpeakerNameInput
          defaultValue={custom ?? ""}
          placeholder={name ?? ""}
          onCommit={(next) => {
            onRename(speakerKey, next);
            onEditing(false);
          }}
          onCancel={() => onEditing(false)}
          className="mb-0 w-40 text-xs"
        />
      </span>
    );
  }
  return (
    <span className="min-w-0 flex-1">
      <button
        type="button"
        title={t("actionItems.owner.rename")}
        onClick={() => onEditing(true)}
        className="max-w-full cursor-text truncate rounded-sm text-left text-xs font-semibold hover:text-primary"
      >
        {name}
      </button>
    </span>
  );
}

/** One owner's items under a header: a person mark (filled and in the accent
 *  for the user), the owner's name, the count. A speaker's name is editable
 *  here as on 回放 — the same `setSpeakerName`, so 回放, 評分 and this page
 *  all read the new name. */
function ActionItemGroupSection({
  group,
  onSeek,
}: Readonly<{
  group: ActionOwnerGroup;
  onSeek: (ms: number) => void;
}>) {
  const { t } = useI18n();
  const Icon = group.kind === "unassigned" ? CircleHelp : User;
  const setSpeakerName = useStore((s) => s.setSpeakerName);
  const custom = useStore((s) => (group.key ? s.speakerNames[group.key] : undefined));
  const [editing, setEditing] = useState(false);
  const key = group.kind === "speaker" ? group.key : undefined;

  return (
    <section className="mb-5 last:mb-0">
      <div className="mb-2 flex items-center gap-2 border-b border-border px-1 pb-1.5 pt-1">
        <Icon
          className={cn("size-3.5 shrink-0", group.isSelf ? "fill-primary text-primary" : "text-muted-foreground")}
          aria-hidden="true"
        />
        <OwnerName
          name={group.name}
          speakerKey={key}
          custom={custom}
          editing={editing}
          onEditing={setEditing}
          onRename={setSpeakerName}
          t={t}
        />
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {t("actionItems.owner.count", { n: group.items.length })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {group.items.map((a) => (
          <ActionItemRow key={a.id} item={a} onSeek={onSeek} />
        ))}
      </div>
    </section>
  );
}

/** Placeholder cards matching a real item — checkbox, a line of text, the
 *  timestamp at the right — in the same grey card and spacing. */
function ActionItemSkeletonRows() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-1.5">
      {["w-4/5", "w-3/5", "w-2/3"].map((w) => (
        <div key={w} className="rounded-lg bg-muted/60 px-3 py-2.5">
          <div className="flex items-start gap-2.5">
            <Skeleton className="mt-0.5 size-3.5 shrink-0 rounded-sm" />
            <span className="min-w-0 flex-1">
              <Skeleton className={`my-px h-3.5 ${w}`} />
            </span>
            <Skeleton className="h-3.5 w-10 shrink-0 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}
