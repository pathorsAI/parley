import { Puzzle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ExtensionActionPlace } from "../../lib/ipc/commands";
import { actionsAt, localized, missingRequirement, useExtensions } from "../../lib/extensions/store";
import { invokeExtensionAction, type DraftForExtension } from "../../lib/extensions/bridge";
import { useI18n } from "../../i18n";
import { cn } from "@/lib/utils";

/** What a pressed button tells its extension, by place. */
export type ExtensionActionContext =
  | { on: "draft"; draft: DraftForExtension }
  | { on: "recording"; recordingId: string }
  | { on: "live"; meetingId: string };

/**
 * The buttons running extensions declared for one place (a draft row, a
 * recording's header, the live screen). Renders nothing when there are none.
 * Each button's tooltip names the extension it belongs to.
 */
export function ExtensionActionButtons({
  place,
  context,
  className,
}: Readonly<{ place: ExtensionActionPlace; context: ExtensionActionContext; className?: string }>) {
  const { t, language } = useI18n();
  const extensions = useExtensions((s) => s.extensions);
  const placed = actionsAt(extensions, place);
  if (placed.length === 0) return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-1", className)}>
      {placed.map(({ extension, action }) => {
        const label = localized(action.label, language);
        const missing = missingRequirement(action, context);
        let title = t("extensions.action.title", { label, name: localized(extension.name, language) });
        if (missing) {
          const why =
            missing === "meetingUrl"
              ? t("extensions.action.needsMeetingUrl")
              : t("extensions.action.needs", { field: missing });
          title = `${title} · ${why}`;
        }
        // The tooltip sits on a wrapper: a disabled button takes no pointer
        // events, and the reason it is disabled is what the user needs to see.
        return (
          <span key={`${extension.id}:${action.id}`} title={title} className="inline-flex">
            <Button
              type="button"
              size="xs"
              variant="outline"
              aria-label={title}
              disabled={!!missing}
              onClick={() => void invokeExtensionAction(extension.id, action.id, context)}
            >
              <Puzzle className="size-3" />
              {label}
            </Button>
          </span>
        );
      })}
    </span>
  );
}
