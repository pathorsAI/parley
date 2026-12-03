import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Marks an open add form, so the sheet around it lets Esc close the form
 *  instead of itself (see MeetingDraftSheet's onEscapeKeyDown). */
export const ADDING_ATTR = "data-draft-adding";

/**
 * A "+ Add" text button that turns into its add form: the meeting draft keeps
 * empty inputs off the screen until someone wants to add an item. The form's
 * first input takes focus as it opens (give it `autoFocus`). Enter adds and
 * keeps the form open for the next item; Esc, or leaving the form while it is
 * empty, folds it back into the button.
 */
export function AddReveal({
  label,
  isEmpty,
  onSubmit,
  onCancel,
  className,
  children,
}: Readonly<{
  label: string;
  /** Nothing typed yet: leaving the form closes it. */
  isEmpty: boolean;
  onSubmit: () => void;
  /** Clear what was typed; the form is closing. */
  onCancel: () => void;
  className?: string;
  children: ReactNode;
}>) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Esc hands focus back to the button; a blur already went somewhere else.
  const refocus = useRef(false);

  useEffect(() => {
    if (!open && refocus.current) {
      refocus.current = false;
      buttonRef.current?.focus();
    }
  }, [open]);

  const formRef = useRef<HTMLFormElement>(null);
  const closeRef = useRef<(returnFocus: boolean) => void>(() => {});

  // Esc anywhere in the open form folds it back. Listened on the element so
  // the form itself stays a plain container in the markup.
  useEffect(() => {
    const form = formRef.current;
    if (!open || !form) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        closeRef.current(true);
      }
    };
    form.addEventListener("keydown", onKey);
    return () => form.removeEventListener("keydown", onKey);
  }, [open]);

  function close(returnFocus: boolean) {
    refocus.current = returnFocus;
    onCancel();
    setOpen(false);
  }
  closeRef.current = close;

  if (!open) {
    return (
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen(true)}
        className="-mx-1.5 inline-flex h-7 w-fit items-center gap-1 rounded-md px-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
      >
        <Plus className="size-3.5" />
        {label}
      </button>
    );
  }

  return (
    <form
      ref={formRef}
      {...{ [ADDING_ATTR]: "" }}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
        // Clicking the add button moved focus onto it; the next item starts in
        // the first input again.
        e.currentTarget.querySelector("input")?.focus();
      }}
      onBlur={(e) => {
        if (isEmpty && !e.currentTarget.contains(e.relatedTarget as Node | null)) close(false);
      }}
      className={cn("flex items-center gap-2", className)}
    >
      {children}
    </form>
  );
}

/** The add form's submit button. */
export function AddSubmit({ label, disabled }: Readonly<{ label: string; disabled: boolean }>) {
  return (
    <Button
      type="submit"
      size="icon"
      aria-label={label}
      title={label}
      className="size-8 shrink-0 rounded-[8px]"
      disabled={disabled}
    >
      <Plus className="size-4" />
    </Button>
  );
}
