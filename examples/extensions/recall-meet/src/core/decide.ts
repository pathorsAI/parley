// Host-independent event handling: "given a Parley event, should we send a bot,
// and with what?" Kept free of transport details so any host for this extension
// (this desktop process, or a server receiving the same events) can reuse it.

import type { ActionInvokedData, DraftRef, MeetingStartedData, ParleyEvent } from "./parley.ts";
import { SEND_BOT_ACTION } from "./parley.ts";
import { normalizeMeetUrl } from "./meet.ts";
import { joinAtFor } from "./recall.ts";

export interface BotPlan {
  meetingUrl: string;
  joinAt: string | null;
  title?: string;
  draftId?: string;
  /** Desktop only: the Parley meeting to attach a live source to. */
  meetingId?: string;
  /** Parley meeting start, used to align Recall timestamps with Parley's clock. */
  meetingStartedAt?: string;
  trigger: "action" | "draft" | "meeting";
}

export interface DecideOptions {
  /** Send bots automatically for upcoming drafts and detected meetings, not only on button press. */
  autoJoin: boolean;
  now?: Date;
}

export type Decision = { kind: "send-bot"; plan: BotPlan } | { kind: "ignore"; reason: string };

function draftOf(d: ActionInvokedData): DraftRef {
  return { ...d, ...(d.draft ?? {}) };
}

export function decide(event: ParleyEvent, opts: DecideOptions): Decision {
  const now = opts.now ?? new Date();
  switch (event.type) {
    case "action.invoked": {
      const data = event.data as unknown as ActionInvokedData;
      if (data.actionId !== SEND_BOT_ACTION) return { kind: "ignore", reason: `unknown action ${data.actionId}` };
      const draft = draftOf(data);
      const meetingUrl = normalizeMeetUrl(draft.meetingUrl);
      if (!meetingUrl) return { kind: "ignore", reason: "action has no Google Meet URL" };
      return {
        kind: "send-bot",
        plan: {
          meetingUrl,
          // A button press means "now" unless the draft is far enough out to schedule.
          joinAt: joinAtFor(draft.startsAt, now),
          title: draft.title,
          draftId: draft.draftId ?? draft.id,
          meetingId: data.meetingId,
          trigger: "action",
        },
      };
    }
    case "draft.upcoming": {
      if (!opts.autoJoin) return { kind: "ignore", reason: "auto-join disabled" };
      const draft = event.data as unknown as DraftRef;
      const meetingUrl = normalizeMeetUrl(draft.meetingUrl);
      if (!meetingUrl) return { kind: "ignore", reason: "draft has no Google Meet URL" };
      return {
        kind: "send-bot",
        plan: {
          meetingUrl,
          joinAt: joinAtFor(draft.startsAt, now),
          title: draft.title,
          draftId: draft.draftId ?? draft.id,
          trigger: "draft",
        },
      };
    }
    case "meeting.started": {
      if (!opts.autoJoin) return { kind: "ignore", reason: "auto-join disabled" };
      const data = event.data as unknown as MeetingStartedData;
      const meetingUrl = normalizeMeetUrl(data.meetingUrl);
      if (!meetingUrl) return { kind: "ignore", reason: "meeting.started carries no Google Meet URL" };
      return {
        kind: "send-bot",
        plan: {
          meetingUrl,
          joinAt: null,
          title: data.title,
          meetingId: data.meetingId,
          meetingStartedAt: data.startedAt,
          trigger: "meeting",
        },
      };
    }
    default:
      return { kind: "ignore", reason: `not handled: ${event.type}` };
  }
}

/** Recall `metadata` (string map) carried on the bot so webhooks can be routed without extra storage. */
export function botMetadata(plan: BotPlan, extra: Record<string, string> = {}): Record<string, string> {
  const m: Record<string, string> = { source: "parley-recall-meet", trigger: plan.trigger, ...extra };
  if (plan.title) m.title = plan.title.slice(0, 200);
  if (plan.draftId) m.draftId = plan.draftId;
  if (plan.meetingId) m.meetingId = plan.meetingId;
  return m;
}
