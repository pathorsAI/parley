// Parley extension contract types (draft interface; may change before release).
// Desktop extensions receive these events as JSON-RPC notifications.

export type ParleyEventType =
  | "meeting.started"
  | "meeting.stopped"
  | "draft.upcoming"
  | "action.invoked"
  | "recording.analyzed";

/** An event from Parley: `{ type, data }`. */
export interface ParleyEvent<T = Record<string, unknown>> {
  type: ParleyEventType | (string & {});
  data: T;
}

export interface MeetingStartedData {
  meetingId: string;
  startedAt: string;
  app?: string;
  /** Not sent by Parley yet. Read if provided (e.g. from the browser tab). */
  meetingUrl?: string;
  title?: string;
}

export interface MeetingStoppedData {
  meetingId: string;
  stoppedAt?: string;
  recordingId?: string;
}

/** Draft fields an extension may see with `drafts:read`. Shape assumed; see README. */
export interface DraftRef {
  draftId?: string;
  id?: string;
  title?: string;
  startsAt?: string;
  meetingUrl?: string;
  folderId?: string | null;
  orgId?: string | null;
}

export interface DraftUpcomingData extends DraftRef {}

export interface ActionInvokedData {
  actionId: string;
  /** Where the button was pressed: "draft" | "recording" | "live". */
  on?: string;
  /** The object the button belongs to. We also accept draft fields at the top level. */
  draft?: DraftRef;
  meetingId?: string;
  meetingUrl?: string;
  draftId?: string;
  title?: string;
  startsAt?: string;
}

/** One transcript segment, shared by `live.push` and the import body. */
export interface Segment {
  startMs: number;
  endMs: number;
  speaker: string;
  text: string;
  isFinal?: boolean;
}

export interface Participant {
  name: string;
  email?: string;
}

/** Params of the `recordings.import` request. */
export interface ImportBody {
  externalId: string;
  title: string;
  startedAt: string;
  durationMs: number;
  platform: string;
  meetingUrl?: string;
  draftId?: string | null;
  folderId?: string | null;
  orgId?: string | null;
  participants: Participant[];
  segments: Segment[];
  audio?: { upload: true };
}

export interface ImportResult {
  id: string;
  source?: string;
  extensionId?: string;
  audioUpload?: { url: string; multipart?: boolean } | null;
}

export const EXTENSION_ID = "recall-meet";
export const SEND_BOT_ACTION = "send-bot";

export function idempotencyKey(externalId: string): string {
  return `${EXTENSION_ID}:${externalId}`;
}
