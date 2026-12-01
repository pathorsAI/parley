import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/**
 * Inline editor for a speaker's name — 回放's speaker badges and 後續行動's
 * group headers. Commits on Enter or blur, cancels on Escape. Stops
 * click/keydown from bubbling so editing never triggers a row seek.
 */
export function SpeakerNameInput({
  defaultValue,
  placeholder,
  onCommit,
  onCancel,
  className,
}: Readonly<{
  defaultValue: string;
  placeholder: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
  className?: string;
}>) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      type="text"
      defaultValue={defaultValue}
      placeholder={placeholder}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") onCommit(e.currentTarget.value);
        else if (e.key === "Escape") onCancel();
      }}
      onBlur={(e) => onCommit(e.currentTarget.value)}
      className={cn(
        "mb-0.5 h-5 w-28 rounded-md border border-input bg-background px-1.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-ring",
        className,
      )}
    />
  );
}
