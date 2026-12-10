import { Dialog as DialogPrimitive } from "radix-ui";
import { useI18n } from "../i18n";
import { localeFor, type Note } from "../lib/releaseNotes/model";
import { openSettings } from "../lib/nav/settings";
import { NoteBody } from "./releaseNotes/Entries";
import { Button } from "@/components/ui/button";

interface WhatsNewDialogProps {
  note: Note;
  onClose: () => void;
}

/**
 * The one note shown after an update (lib/releaseNotes `decide`): the newest
 * one this version ships, once. "Every update" opens Settings › What's New,
 * where the rest of the list and the feature guide live.
 */
export function WhatsNewDialog({ note, onClose }: Readonly<WhatsNewDialogProps>) {
  const { t, language } = useI18n();
  const locale = localeFor(language);
  const copy = note.copy[locale];

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[70] bg-black/40 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-[71] flex max-h-[80vh] w-[calc(100%-3rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border bg-background shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <DialogPrimitive.Title className="sr-only">{copy.title}</DialogPrimitive.Title>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-2 pt-6">
            <NoteBody note={note} locale={locale} />
          </div>
          <footer className="flex items-center gap-2 px-6 pb-5 pt-5">
            <button
              type="button"
              onClick={() => {
                onClose();
                openSettings("whatsNew");
              }}
              className="-ml-2 inline-flex h-8 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t("whatsNew.everyUpdate")}
            </button>
            <Button size="sm" className="ml-auto h-8 px-4" onClick={onClose} autoFocus>
              {copy.button}
            </Button>
          </footer>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
