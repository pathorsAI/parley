import { useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { useStore } from "../lib/store";
import { MAX_PLAYBOOK_ITEMS, MAX_PLAYBOOK_TEXT, type PlaybookList } from "../lib/meeting/playbook";
import { playbookSummary } from "../lib/meeting/playbookSummary";
import { useI18n } from "../i18n";
import { Input } from "@/components/ui/input";
import { InfoTip } from "@/components/ui/info-tip";
import { cn } from "@/lib/utils";
import { AddReveal, AddSubmit } from "./AddReveal";

/** The draft form's input look, as the agenda's add field has it. */
const INPUT_CLASS = "h-8 rounded-[8px] border-[#dadee5] text-sm dark:border-input";

/** They say | You | the remove button, for the heads, the rows and the add form alike. */
const BRANCH_GRID = "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-start gap-x-3";

/** A small muted label over a playbook list. */
const SUBLABEL_CLASS = "text-xs text-muted-foreground";

function RemoveButton({ list, id }: Readonly<{ list: PlaybookList; id: string }>) {
  const { t } = useI18n();
  const remove = useStore((s) => s.removePlaybookItem);
  return (
    <button
      type="button"
      aria-label={t("draft.playbook.remove")}
      title={t("draft.playbook.remove")}
      onClick={() => remove(list, id)}
      className="mt-0.5 justify-self-end text-muted-foreground/0 transition-colors group-hover:text-muted-foreground hover:!text-foreground focus-visible:text-muted-foreground"
    >
      <X className="size-3.5" />
    </button>
  );
}

/** The branches as a two-column table: what they say, and what you do then.
 *  Enter with only the first half filled moves on to the second; a pair goes in
 *  once both are. */
function BranchList() {
  const { t } = useI18n();
  const items = useStore((s) => s.meetingPlaybook.branches);
  const add = useStore((s) => s.addPlaybookItem);
  const [when, setWhen] = useState("");
  const [then, setThen] = useState("");
  const thenRef = useRef<HTMLInputElement>(null);
  // The add button is disabled until both halves are filled, which also stops
  // Enter from submitting — so Enter on a filled first half moves on by hand.
  function onWhenKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && when.trim() && !then.trim()) {
      e.preventDefault();
      thenRef.current?.focus();
    }
  }
  function submit() {
    if (!when.trim() || !then.trim()) return;
    add("branches", { when, then });
    setWhen("");
    setThen("");
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className={cn(BRANCH_GRID, SUBLABEL_CLASS)}>
        <span>{t("draft.playbook.theySay")}</span>
        <span>{t("draft.playbook.you")}</span>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col divide-y divide-border border-y border-border">
          {items.map((b) => (
            <div key={b.id} className={cn(BRANCH_GRID, "group py-2 text-sm leading-snug")}>
              <span className="break-words text-muted-foreground">{b.when}</span>
              <span className="break-words text-foreground">{b.then}</span>
              <RemoveButton list="branches" id={b.id} />
            </div>
          ))}
        </div>
      )}
      {items.length < MAX_PLAYBOOK_ITEMS && (
        <AddReveal
          label={t("draft.playbook.addResponse")}
          isEmpty={!when.trim() && !then.trim()}
          onSubmit={submit}
          onCancel={() => {
            setWhen("");
            setThen("");
          }}
          className={cn(BRANCH_GRID, "items-center")}
        >
          <Input
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            value={when}
            maxLength={MAX_PLAYBOOK_TEXT}
            onChange={(e) => setWhen(e.target.value)}
            onKeyDown={onWhenKey}
            placeholder={t("draft.playbook.when")}
            aria-label={t("draft.playbook.theySay")}
            className={INPUT_CLASS}
          />
          <Input
            ref={thenRef}
            value={then}
            maxLength={MAX_PLAYBOOK_TEXT}
            onChange={(e) => setThen(e.target.value)}
            placeholder={t("draft.playbook.then")}
            aria-label={t("draft.playbook.you")}
            className={INPUT_CLASS}
          />
          <AddSubmit label={t("draft.playbook.add")} disabled={!when.trim() || !then.trim()} />
        </AddReveal>
      )}
    </div>
  );
}

/** The topics: one line per item. */
function TopicList() {
  const { t } = useI18n();
  const label = t("draft.playbook.topics");
  const items = useStore((s) => s.meetingPlaybook.topics);
  const add = useStore((s) => s.addPlaybookItem);
  const [input, setInput] = useState("");
  return (
    <div className="flex flex-col gap-1.5">
      <span className={SUBLABEL_CLASS}>{label}</span>
      {items.length > 0 && (
        <div className="flex flex-col divide-y divide-border border-y border-border">
          {items.map((x) => (
            <div key={x.id} className="group flex items-start gap-3 py-2">
              <span className="min-w-0 flex-1 text-sm leading-snug break-words">{x.text}</span>
              <span className="flex w-8 shrink-0 justify-end">
                <RemoveButton list="topics" id={x.id} />
              </span>
            </div>
          ))}
        </div>
      )}
      {items.length < MAX_PLAYBOOK_ITEMS && (
        <AddReveal
          label={t("draft.playbook.addTopic")}
          isEmpty={!input.trim()}
          onSubmit={() => {
            add("topics", { text: input });
            setInput("");
          }}
          onCancel={() => setInput("")}
        >
          <Input
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            value={input}
            maxLength={MAX_PLAYBOOK_TEXT}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t("draft.playbook.topicsPlaceholder")}
            aria-label={label}
            className={INPUT_CLASS}
          />
          <AddSubmit label={t("draft.playbook.add")} disabled={!input.trim()} />
        </AddReveal>
      )}
    </div>
  );
}

/**
 * The meeting draft's playbook: how to steer and where to go next (what to ask
 * or cover is the agenda, above it in the sheet). Live suggestions pick from
 * it while the meeting runs. Optional, so it starts folded into one row that
 * says how much is in it; the sheet unmounts it on close, so every opening
 * starts folded again.
 */
export function PlaybookFields() {
  const { t } = useI18n();
  const playbook = useStore((s) => s.meetingPlaybook);
  const [open, setOpen] = useState(false);
  const title = t("draft.section.playbook");
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="draft-playbook"
          onClick={() => setOpen((o) => !o)}
          className={cn(
            "-mx-1.5 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
            !open && "flex-1",
          )}
        >
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
          />
          <span className="shrink-0 text-sm text-foreground">{title}</span>
          {!open && <span className="min-w-0 truncate text-xs text-muted-foreground">{playbookSummary(playbook, t)}</span>}
        </button>
        {open && <InfoTip label={t("settings.info")}>{t("draft.playbook.hint")}</InfoTip>}
      </div>
      {open && (
        <div id="draft-playbook" className="flex flex-col gap-5">
          <BranchList />
          <TopicList />
        </div>
      )}
    </div>
  );
}
