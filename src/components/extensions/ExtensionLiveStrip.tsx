import { Puzzle } from "lucide-react";
import { useStore } from "../../lib/store";
import { actionsAt, extensionName, localized, useExtensions } from "../../lib/extensions/store";
import { useI18n } from "../../i18n";
import { ExtensionActionButtons } from "./ExtensionActionButtons";

/**
 * The live screen's extension row: the sources extensions added to this
 * meeting ("Meet bot · Recall"), what running extensions say about themselves,
 * and their live-meeting buttons. Renders nothing when no extension has
 * anything to show.
 */
export function ExtensionLiveStrip() {
  const { t, language } = useI18n();
  const extensions = useExtensions((s) => s.extensions);
  const liveSources = useExtensions((s) => s.liveSources);
  const meetingId = useStore((s) => s.liveMeetingId);
  const recording = useStore((s) => s.meetingStatus === "recording" || s.meetingStatus === "paused");

  const sources = Object.entries(liveSources);
  const statuses = (extensions ?? []).flatMap((ext) => {
    if (!ext.enabled || ext.state !== "running" || !ext.status) return [];
    const text = localized(ext.status.text, language);
    return text ? [{ ext, text, error: ext.status.state === "error" }] : [];
  });
  const actionsContext = recording && meetingId ? ({ on: "live", meetingId } as const) : null;
  const hasActions = !!actionsContext && actionsAt(extensions, "live").length > 0;

  if (sources.length === 0 && statuses.length === 0 && !hasActions) return null;
  return (
    <div className="mx-3 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      {sources.map(([source, live]) => {
        const name = extensionName(extensions, live.extensionId, language);
        return (
          <span
            key={source}
            title={t("extensions.live.sourceTitle", { name })}
            className="inline-flex h-6 items-center gap-1 rounded-full border bg-muted/40 px-2 text-[11px] text-muted-foreground"
          >
            <Puzzle className="size-3" />
            <span className="text-foreground">{live.label || name}</span>
            {live.label && <span>· {name}</span>}
          </span>
        );
      })}
      {statuses.map(({ ext, text, error }) => (
        <span
          key={ext.id}
          className={`min-w-0 truncate text-[11px] ${error ? "text-destructive" : "text-muted-foreground"}`}
        >
          {t("extensions.live.status", { name: localized(ext.name, language), text })}
        </span>
      ))}
      {actionsContext && <ExtensionActionButtons place="live" context={actionsContext} className="ml-auto" />}
    </div>
  );
}
