import { useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "../../i18n";
import { useStore } from "../../lib/store";
import { DEFAULT_GETTING_STARTED } from "../../lib/store";
import { isTauri } from "../../lib/tauriEvents";
import { log } from "../../lib/log";
import { catalog } from "../../lib/releaseNotes/catalog";
import { GETTING_STARTED_FEATURE, defaultTab, localeFor, settingsBundle } from "../../lib/releaseNotes/model";
import { readAnnouncementState } from "../../lib/releaseNotes/state";
import { FeatureView, ListedNoteView } from "../../components/releaseNotes/Entries";
import type { GettingStartedStep } from "../../lib/types";
import { Section } from "../fields";

const RELEASES_URL = "https://github.com/pathorsAI/parley/releases";

function openReleases() {
  if (isTauri()) {
    openUrl(RELEASES_URL).catch((error) => log.warn("whats-new: open releases failed", { error: String(error) }));
  } else {
    window.open(RELEASES_URL, "_blank", "noopener,noreferrer");
  }
}

/**
 * Settings › What's New: the notes this version carries, newest first, next to
 * the feature guide. Both come from the bundled `announcements/` folder, so this
 * page works offline and says exactly what this build has. It opens on the guide
 * for the first two weeks after a fresh install (model.ts `defaultTab`).
 */
export function WhatsNewCategory({ appVersion }: Readonly<{ appVersion: string }>) {
  const { t, language } = useI18n();
  const locale = localeFor(language);
  const gettingStarted = useStore((s) => s.settings.gettingStarted) ?? DEFAULT_GETTING_STARTED;
  const [tab, setTab] = useState(() => defaultTab(readAnnouncementState()?.installedAt, Date.now()));
  const { updates, guide } = useMemo(
    () => settingsBundle(catalog.notes, catalog.features, appVersion || "0"),
    [appVersion],
  );
  const doneFeatures = useMemo(() => {
    const done = new Set<string>();
    for (const [step, id] of Object.entries(GETTING_STARTED_FEATURE)) {
      if (gettingStarted[step as GettingStartedStep]) done.add(id);
    }
    return done;
  }, [gettingStarted]);

  return (
    <Section title={t("settings.nav.whatsNew")}>
      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList>
          <TabsTrigger value="updates">{t("whatsNew.tab.updates")}</TabsTrigger>
          <TabsTrigger value="guide">{t("whatsNew.tab.guide")}</TabsTrigger>
        </TabsList>
        <TabsContent value="updates">
          {updates.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">{t("whatsNew.empty")}</p>
          ) : (
            <div className="divide-y">
              {updates.map((note) => (
                <ListedNoteView key={note.id} note={note} locale={locale} />
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={openReleases}
            className="-ml-2 mt-2 inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t("whatsNew.allReleases")}
            <ArrowUpRight className="size-3.5" />
          </button>
        </TabsContent>
        <TabsContent value="guide">
          <div className="divide-y">
            {guide.map((feature) => (
              <FeatureView key={feature.id} feature={feature} locale={locale} done={doneFeatures.has(feature.id)} />
            ))}
          </div>
        </TabsContent>
      </Tabs>
    </Section>
  );
}
