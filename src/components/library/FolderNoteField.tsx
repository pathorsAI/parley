import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { FOLDER_NOTE_MAX } from "../../lib/history/folders";

/**
 * One line under a folder's header for the user's own note about what goes in
 * it ("看影集練英文"). The filing suggestion reads it, so a folder can be judged
 * by what it is for rather than by the literal words of its name.
 *
 * Saves on blur or Enter, only when the text actually changed; Escape puts the
 * saved note back. Re-seeds when another folder is opened or the note changes
 * underneath (another window, the cloud mirror).
 */
export function FolderNoteField({
  folderId,
  note,
  onSave,
}: Readonly<{
  folderId: string;
  note: string;
  onSave: (note: string) => void;
}>) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(note);
  useEffect(() => setDraft(note), [folderId, note]);

  const commit = () => {
    const clean = draft.trim();
    if (clean !== note.trim()) onSave(clean);
    setDraft(clean);
  };

  return (
    <div className="shrink-0 border-b px-4 py-1.5">
      <input
        value={draft}
        maxLength={FOLDER_NOTE_MAX}
        onChange={(ev) => setDraft(ev.target.value)}
        onBlur={commit}
        onKeyDown={(ev) => {
          if (ev.key === "Enter") ev.currentTarget.blur();
          if (ev.key === "Escape") {
            setDraft(note);
            // Blur after the reset lands, so commit sees nothing to save.
            requestAnimationFrame(() => (ev.target as HTMLInputElement).blur());
          }
        }}
        aria-label={t("library.folderNote.label")}
        placeholder={t("library.folderNote.placeholder")}
        className="h-6 w-full bg-transparent text-xs text-muted-foreground outline-none placeholder:text-muted-foreground/50 focus:text-foreground"
      />
    </div>
  );
}
