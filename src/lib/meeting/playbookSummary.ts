// The meeting draft's collapsed playbook row reads as one muted line: how many
// responses and topics it holds ("3 responses · 1 topic"), or "Optional" while
// it is empty. Pure, so the counting and the singular/plural pick are testable.

import type { TranslationKey } from "../../i18n/messages";
import type { MeetingPlaybook } from "./playbook";

type Translate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

/** "1 topic" / "2 topics": the `.one` key for exactly one, `.other` otherwise. */
function counted(t: Translate, n: number, one: TranslationKey, other: TranslationKey): string {
  return t(n === 1 ? one : other, { n });
}

export function playbookSummary(playbook: MeetingPlaybook, t: Translate): string {
  const parts: string[] = [];
  const responses = playbook.branches.length;
  const topics = playbook.topics.length;
  if (responses > 0) {
    parts.push(counted(t, responses, "draft.playbook.responseCount.one", "draft.playbook.responseCount.other"));
  }
  if (topics > 0) {
    parts.push(counted(t, topics, "draft.playbook.topicCount.one", "draft.playbook.topicCount.other"));
  }
  return parts.length > 0 ? parts.join(" · ") : t("draft.playbook.optional");
}
