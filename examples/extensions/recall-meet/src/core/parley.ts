// Parley extension protocol v1 types (see docs/design/extension-protocol.md).
// Desktop extensions receive these events as JSON-RPC `event` notifications.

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
  startedAt?: string;
  stoppedAt?: string;
  cancelled?: boolean;
}

/** A draft (planned meeting) as Parley sends it with `drafts:read`. */
export interface DraftRef {
  id?: string;
  title?: string;
  startsAt?: string | null;
  endsAt?: string | null;
  meetingUrl?: string | null;
}

export interface DraftUpcomingData {
  draft: DraftRef;
}

export interface ActionInvokedData {
  actionId: string;
  /** Where the button was pressed: "draft" | "recording" | "live". */
  on?: string;
  /** When `on` is "draft": the draft (full with `drafts:read`, else only `{ id }`). */
  draft?: DraftRef;
  /** When `on` is "live": the meeting that is recording. */
  meetingId?: string;
  /** When `on` is "recording". */
  recordingId?: string;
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
  /** True when this externalId was imported before; the existing recording is returned. */
  duplicate?: boolean;
  /** Cloud only: where to upload the audio. The desktop saves the transcript only. */
  audioUpload?: { url: string; multipart?: boolean } | null;
}

export const EXTENSION_ID = "recall-meet";
export const SEND_BOT_ACTION = "send-bot";

export function idempotencyKey(externalId: string): string {
  return `${EXTENSION_ID}:${externalId}`;
}
