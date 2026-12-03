import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { EvalDef } from "../../lib/types";
import { useI18n } from "../../i18n";
import { Section } from "../fields";
import type { SettingsPanelProps } from "./types";

/** Settings › Evaluations: edit the active items used in meetings. */
export function EvaluationsCategory({ settings, patch }: Readonly<SettingsPanelProps>) {
  const { t } = useI18n();
  return (
    <Section title={t("settings.evaluations.title")}>
      <p className="text-[11px] text-muted-foreground">
        {t("settings.evaluations.activeHelp")}
      </p>
      <div className="flex flex-col gap-4">
        {settings.evaluations.map((ev) => (
          <EvalEditor
            key={ev.id}
            ev={ev}
            onChange={(p) => patch({ evaluations: settings.evaluations.map((x) => (x.id === ev.id ? { ...x, ...p } : x)) })}
            onDelete={() => patch({ evaluations: settings.evaluations.filter((x) => x.id !== ev.id) })}
          />
        ))}
      </div>
      <Button
        variant="outline"
        size="sm"
        className="w-fit"
        onClick={() =>
          patch({
            evaluations: [
              ...settings.evaluations,
              { id: crypto.randomUUID(), name: t("settings.evaluations.defaultNewName"), description: "", prompt: "" },
            ],
          })
        }
      >
        <Plus className="size-3.5" /> {t("settings.evaluations.newEvaluation")}
      </Button>
    </Section>
  );
}

function EvalEditor({
  ev,
  onChange,
  onDelete,
}: Readonly<{
  ev: EvalDef;
  onChange: (p: Partial<EvalDef>) => void;
  onDelete: () => void;
}>) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <Input value={ev.name} onChange={(e) => onChange({ name: e.target.value })} placeholder={t("settings.evaluations.namePlaceholder")} className="h-8 font-medium" />
        <Button variant="ghost" size="icon" className="size-8 shrink-0" onClick={onDelete}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      <Input value={ev.description} onChange={(e) => onChange({ description: e.target.value })} placeholder={t("settings.evaluations.descriptionPlaceholder")} className="h-8 text-xs" />
      <Textarea value={ev.prompt} onChange={(e) => onChange({ prompt: e.target.value })} placeholder={t("settings.evaluations.promptPlaceholder")} rows={3} className="max-h-40 overflow-y-auto resize-none text-xs" />
    </div>
  );
}
