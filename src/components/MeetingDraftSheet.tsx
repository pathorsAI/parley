import { useState } from "react";
import { BellRing, CalendarPlus, Eraser, Save, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { useStore } from "../lib/store";
import { ensureNotificationPermission } from "../lib/meeting/reminder";
import { useI18n } from "../i18n";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/ui/info-tip";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { AddReveal, AddSubmit, ADDING_ATTR } from "./AddReveal";
import { DestinationField } from "./DestinationSheet";
import { Field, FieldTitle } from "./FormSection";
import { MeetingContextField } from "./MeetingContextField";
import { MeetingTimePicker, defaultMeetingTime } from "./MeetingTimePicker";
import { PlaybookFields } from "./PlaybookFields";
import { isPlaybookEmpty } from "../lib/meeting/playbook";
import { TodoRow } from "./sidebar/TodosPanel";
import { useMeetingDestination } from "./useMeetingDestination";

/** Lead times the draft offers, in minutes before the start. */
const LEAD_CHOICES = [0, 5, 10, 15, 30] as const;

/** A field's label with its hint behind an (i). */
function LabelWithInfo({ label, info }: Readonly<{ label: string; info: string }>) {
  const { t } = useI18n();
  return (
    <span className="flex items-center gap-1.5">
      <FieldTitle label={label} />
      <InfoTip label={t("settings.info")}>{info}</InfoTip>
    </span>
  );
}

/** The draft's header: its name, then one row of meta controls — the start
 *  time, how long before it to be reminded, and where the recording files. */
function DraftHeader() {
  const { t } = useI18n();
  const title = useStore((s) => s.meetingTitle);
  const setTitle = useStore((s) => s.setMeetingTitle);
  const meetingAt = useStore((s) => s.meetingAt);
  const setMeetingAt = useStore((s) => s.setMeetingAt);
  const setMeetingEndAt = useStore((s) => s.setMeetingEndAt);
  const lead = useStore((s) => s.reminderLeadMin);
  const setLead = useStore((s) => s.setReminderLeadMin);
  const { destination, mode, fresh, pickDestination } = useMeetingDestination();

  function addTime() {
    const { start, end } = defaultMeetingTime();
    setMeetingAt(start);
    setMeetingEndAt(end);
    // The first time a time is set is when asking makes sense.
    void ensureNotificationPermission();
  }

  function clearTime() {
    setMeetingAt(null);
    setMeetingEndAt(null);
  }

  return (
    <div className="flex flex-col gap-3">
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t("floating.untitled")}
        aria-label={t("floating.titleLabel")}
        className="-mx-1.5 w-[calc(100%+0.75rem)] min-w-0 rounded-md bg-transparent px-1.5 py-0.5 text-lg leading-[1.5] font-medium text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 hover:bg-muted/40 focus-visible:bg-muted/40"
      />
      <div className="flex flex-wrap items-center gap-2">
        {meetingAt == null ? (
          <button
            type="button"
            onClick={addTime}
            className="flex h-8 items-center gap-1.5 rounded-[8px] border border-dashed border-[#dadee5] bg-background px-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground dark:border-input"
          >
            <CalendarPlus className="size-3.5" />
            {t("draft.addTime")}
          </button>
        ) : (
          <>
            <div className="flex min-w-0 items-center">
              <MeetingTimePicker />
              <button
                type="button"
                aria-label={t("draft.whenClear")}
                title={t("draft.whenClear")}
                onClick={clearTime}
                className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <label className="flex h-8 items-center gap-1.5 rounded-[8px] border border-[#dadee5] bg-background pl-2.5 text-sm dark:border-input">
              <BellRing aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <select
                aria-label={t("draft.lead")}
                value={lead}
                onChange={(e) => setLead(Number(e.target.value))}
                className="h-full cursor-pointer rounded-[8px] bg-transparent pr-2 text-sm outline-none"
              >
                {LEAD_CHOICES.map((m) => (
                  <option key={m} value={m}>
                    {m === 0 ? t("draft.lead.atStart") : t("draft.lead.before", { minutes: String(m) })}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <DestinationField
          form
          gateOnSync
          verb="save"
          title={t("dest.title.save")}
          value={destination}
          mode={mode}
          fresh={fresh}
          onChange={pickDestination}
          chip={{ empty: t("floating.addFolder") }}
        />
      </div>
    </div>
  );
}

/** The agenda: its checklist, and a "+ Add" that opens the input. */
function AgendaField() {
  const { t } = useI18n();
  const todos = useStore((s) => s.todos);
  const addTodo = useStore((s) => s.addTodo);
  const [input, setInput] = useState("");
  return (
    <Field>
      <LabelWithInfo label={t("draft.agenda")} info={t("draft.agendaHint")} />
      {todos.length > 0 && (
        <div className="-mx-1.5 flex flex-col gap-0.5">
          {todos.map((todo) => (
            <TodoRow key={todo.id} todo={todo} />
          ))}
        </div>
      )}
      <AddReveal
        label={t("draft.agenda.add")}
        isEmpty={!input.trim()}
        onSubmit={() => {
          addTodo(input);
          setInput("");
        }}
        onCancel={() => setInput("")}
      >
        <Input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t("todos.addPlaceholder")}
          aria-label={t("draft.agenda")}
          className="h-8 rounded-[8px] border-[#dadee5] text-sm dark:border-input"
        />
        <AddSubmit label={t("draft.playbook.add")} disabled={!input.trim()} />
      </AddReveal>
    </Field>
  );
}

/**
 * The meeting draft ("新增會議草稿"): the per-meeting prep — name, time,
 * context, folder, agenda, playbook — filled in ahead of a meeting. 儲存草稿 files it
 * into the saved drafts (總覽's 即將開始) and clears the fields for the next;
 * a saved draft opens here again from that list (editingDraftId).
 *
 * The fields are the main window's prep slice, so a new draft closed unsaved is
 * still the prep 直接錄音 rides. A running meeting took its own copy when it
 * started (meeting/liveSession.ts), so the sheet works during a meeting too. Closing while editing a saved one
 * leaves that draft as it was.
 */
export function MeetingDraftSheet() {
  const { t } = useI18n();
  const open = useStore((s) => s.draftOpen);
  const setDraftOpen = useStore((s) => s.setDraftOpen);
  const resetPrep = useStore((s) => s.resetPrep);
  // Same test the title bar uses to offer its "clear prep" item.
  const hasDraft = useStore(
    (s) =>
      !!s.meetingFolderId ||
      s.meetingAt != null ||
      !!s.meetingTitle.trim() ||
      !!s.meetingContext.trim() ||
      !!s.meetingTarget.trim() ||
      s.todos.length > 0 ||
      !isPlaybookEmpty(s.meetingPlaybook)
  );
  const editingId = useStore((s) => s.editingDraftId);
  const language = useStore((s) => s.settings.language);

  /** File the draft into 即將開始 and close. Recording it is a separate act:
   *  開始 on 總覽, or 開始錄音 on its reminder. */
  function save() {
    const saved = useStore.getState().saveDraft();
    setDraftOpen(false);
    if (!saved) return;
    const meetingAt = saved.meetingAt;
    toast.success(
      meetingAt == null
        ? t("draft.saved")
        : t("draft.savedWithTime", {
            time: new Date(meetingAt).toLocaleString(language === "en" ? "en-US" : "zh-TW", {
              month: "numeric",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            }),
          }),
    );
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setDraftOpen(next);
        // Closing a saved draft without saving leaves it as it was.
        if (!next) useStore.getState().discardDraftEdit();
      }}
    >
      <SheetContent
        closeLabel={t("common.close")}
        title={editingId ? t("draft.editTitle") : t("draft.title")}
        // Esc in an open add form folds that form, not the sheet.
        onEscapeKeyDown={(e) => {
          if (e.target instanceof Element && e.target.closest(`[${ADDING_ATTR}]`)) e.preventDefault();
        }}
        footer={
          <>
            {editingId ? (
              <Button
                size="sm"
                variant="ghost"
                className="mr-auto h-8 text-destructive hover:text-destructive"
                onClick={() => {
                  useStore.getState().deleteDraft(editingId);
                  setDraftOpen(false);
                  toast.success(t("draft.deleted"));
                }}
              >
                <Trash2 className="size-3.5" />
                {t("draft.delete")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="mr-auto h-8 text-muted-foreground"
                disabled={!hasDraft}
                onClick={resetPrep}
              >
                <Eraser className="size-3.5" />
                {t("draft.clear")}
              </Button>
            )}
            <Button size="sm" className="h-8" disabled={!hasDraft} onClick={save}>
              <Save className="size-3.5" />
              {t("draft.save")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-6 px-4 py-4">
          <DraftHeader />
          <MeetingContextField form rows={3} />
          <AgendaField />
          <div className="border-t pt-4">
            <PlaybookFields />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
