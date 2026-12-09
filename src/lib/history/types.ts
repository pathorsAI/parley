// Types for the local meeting history (recording + analysis saved on disk).
//
// A `HistoryEntry` is the full snapshot persisted to `meta.json`; loading one
// reconstructs a `ReplaySession` + analysis state so the replay UI works
// unchanged. `HistoryEntrySummary` is the lightweight card the history grid
// lists (written to `summary.json` so listing never parses the full entries).

import type { ShownSuggestion } from "../meeting/liveSuggest";
import type {
  ActionItem,
  DeliveryAssessment,
  FilingSuggestion,
  MeetingKind,
  TimelineEvent,
  TodoItem,
  TranscriptSegment,
} from "../types";

/** Where a saved session came from: a captured live meeting, an upload, or a
 *  recording an extension imported (a meeting bot's transcript). */
export type HistorySource = "live" | "upload" | "extension";

/** The full saved session — everything needed to replay it and show its analysis. */
export interface HistoryEntry {
  id: string;
  /** Display title — live: "即時會議 · <date>"; upload: the original file name. */
  title: string;
  source: HistorySource;
  /** source "extension": the extension that imported it, and the id that
   *  extension gave it (`externalId`), which a second import of the same
   *  meeting is matched on. */
  extensionId?: string;
  externalId?: string;
  createdAt: number;
  durationMs: number;
  /** Diarized + timestamped transcript (same shape as live/replay). */
  segments: TranscriptSegment[];
  /** Speaker-key → display-name map (`{}` if none). */
  speakerNames: Record<string, string>;
  /** Speaker-key → names that speaker had before it was renamed, so AI text
   *  written under an old name still reads under the current one (see
   *  speakers/relabel.ts). Optional: absent = none. */
  speakerAliases?: Record<string, string[]>;
  /** The speaker the user marked as themselves (這是我) — the one the 評分
   *  report scores. Optional: absent = not marked (speakers/self.ts falls back
   *  to the mic). */
  selfSpeaker?: string | null;
  /** When the user's own mic heard speech during a diarized live meeting, as
   *  [startMs, endMs] spans on the transcript's clock. Lets the 評分 report find
   *  which Speaker N is the user without asking. Absent for everything else. */
  micActivity?: [number, number][];
  /** Whole-recording analysis findings (eval-matched + AI "extra"). */
  findings: TimelineEvent[];
  /** Post-meeting follow-ups generated from the analysis. */
  actionItems: ActionItem[];
  /** True once the findings + action-items pipeline COMPLETED for this recording.
   *  The arrays alone can't distinguish "analyzed, genuinely empty" from "never
   *  analyzed" (a clean short meeting legitimately yields 0 of both), and loading
   *  must not re-spend the model on the former. Optional: entries saved before
   *  this field existed omit it → loading falls back to inferring completion from
   *  non-empty findings/actionItems. */
  analyzed?: boolean;
  /** Per-meeting free-text context + principled-negotiation setup. */
  meetingContext: string;
  meetingBatna: string;
  meetingTarget: string;
  meetingFloor: string;
  /** Recording file name within the entry folder ("audio.ogg"), or null if none. */
  audio: string | null;
  /** Saved LLM delivery assessment (tone + fillers + summary). Optional: entries
   *  saved before this field existed omit it → the panel recomputes once on open. */
  deliveryAssessment?: DeliveryAssessment | null;
  /** Acoustically measured articulation rate (syllables/sec) for the post-call
   *  pace read. Optional for back-compat; absent/0 → the panel falls back to the
   *  LLM's coarse pace label. */
  speechRateHz?: number | null;
  /** Saved study brief (the 重點 debrief markdown). Optional: entries saved before
   *  this field existed omit it → the brief page generates once on open and saves
   *  the result back, so a given recording only ever pays for it once. */
  brief?: string | null;
  /** True when the last brief generation FAILED (an error, or a response with no
   *  text) and no brief has been saved since. Exists for the same reason
   *  {@link HistoryEntry.filingSuggested} does: an absent brief alone reads as
   *  "never generated", so a brief that keeps failing would silently re-run on
   *  every open. With this set, loading restores the brief as "error" instead —
   *  the user sees it and retries by hand. Cleared by a successful generation. */
  briefFailed?: boolean;
  /** Which personal folder this entry lives in; null/absent = the personal root
   *  (個人). A folderId not in the live personal folder list renders at the root. */
  folderId?: string | null;
  /** What kind of meeting this was — detected on the first analysis pass, or set
   *  by hand from the report page. Picks the analysis lens, so it is saved with
   *  the outputs it shaped. Absent on entries predating the field (and on ones
   *  whose detection failed) → read as the decision lens. */
  meetingKind?: MeetingKind | null;
  /** The filing suggestion still waiting on the user — a better title plus the
   *  folders this recording could move to. Null once accepted or dismissed: the
   *  suggestion is a prompt, not a property of the recording, so resolving it
   *  clears it. */
  filingSuggestion?: FilingSuggestion | null;
  /** True once the filing pass COMPLETED for this recording. Exists for the same
   *  reason {@link HistoryEntry.analyzed} does: a null `filingSuggestion` can't
   *  distinguish "never ran" from "ran, and the user has since dealt with it",
   *  so without this flag every reopen would re-spend the pass. */
  filingSuggested?: boolean;
  /** The meeting draft's agenda as the meeting left it — each item ticked or
   *  not, by whom and where (TodoItem.doneBy / doneAtMs). A live meeting's
   *  save writes it once; nothing rewrites it later (the analysis overwrite
   *  keeps meta's). Absent on uploads, meetings without an agenda and entries
   *  saved before it existed: the report then shows no 沒談到的議程. */
  agenda?: TodoItem[];
  /** The meeting did not end the normal way — Parley quit, crashed or lost
   *  the page mid-meeting — and was saved by recovery. Its title carries the
   *  （已復原） mark, so the filing pass must not rename it (filingRun.ts):
   *  the name says what happened to it. Absent on every normal save. */
  recovered?: true;
  /** The live suggestions (即時建議) shown during the meeting, each with when
   *  it appeared on the transcript's clock — what the report's adoption rate
   *  compares with what the user then said (meeting/suggestAdoption.ts).
   *  Written once by the live save; absent when none were shown. */
  liveSuggestions?: ShownSuggestion[];
  /** How well the transcript was captured: the live session's coverage,
   *  reconnects and lag, and whether a batch re-transcription replaced it
   *  (meeting/transcriptHealth.ts). Numbers only, never transcript text.
   *  Written by the live save, updated by a re-transcription; absent on
   *  uploads, imports and entries saved before it existed. */
  transcriptHealth?: TranscriptHealth;
  /** Why hosted transcription refused to re-transcribe this recording, when it
   *  did: "too-long" = past the 2.5 h hosted limit (the coverage backfill or the
   *  re-transcribe button got the refusal). The replay screen says so on the
   *  transcript, and the backfill does not try again. Cleared (null) by a
   *  successful re-transcription; absent on every other entry. */
  transcriptionRefused?: "too-long" | null;
}

/** Per-recording transcription diagnostics, kept in meta.json. */
export interface TranscriptHealth {
  v: 1;
  /** The live transcription provider id ("parley", "soniox", …). */
  provider: string;
  /** Which transcript the entry holds now. */
  source: "live" | "batch";
  live: LiveTranscriptHealth;
  /** Set once a batch re-transcription ran over the recording, replacing the
   *  live transcript or not. */
  batch?: BatchTranscriptHealth;
}

export interface LiveTranscriptHealth {
  /** The recording's length the coverage is measured over. */
  durationMs: number;
  coverage: {
    gapMs: number;
    longestGapMs: number;
    /** Up to 20 of the largest gaps as [startMs, endMs], in time order. */
    gaps: [number, number][];
  };
  /** Reconnect episodes per source (a source going from live to
   *  reconnecting; the redials inside one episode count once). */
  reconnects: { me: number; them: number; mix?: number };
  /** Every dropped leg by its short cause ("send failed", "HTTP 429", …). */
  dropReasons?: Record<string, number>;
  /** Final-segment lag: wall-clock recorded time when the final line reached
   *  the transcript minus the audio position it ends at. */
  lag?: { samples: number; p50Ms: number; p95Ms: number; maxMs: number };
}

export interface BatchTranscriptHealth {
  /** When the batch transcript was judged (epoch ms). */
  at: number;
  /** Whether it replaced the transcript the entry held. */
  replaced: boolean;
  /** The batch transcript's own coverage of the recording. */
  gapMs: number;
  longestGapMs: number;
  /** The coverage backfill's try that produced it (1-based). */
  attempts?: number;
}

/** The card shown in the history grid — small, so listing stays cheap. */
export interface HistoryEntrySummary {
  id: string;
  title: string;
  source: HistorySource;
  /** Mirrors {@link HistoryEntry.extensionId} / externalId. */
  extensionId?: string;
  externalId?: string;
  createdAt: number;
  durationMs: number;
  /** Distinct speaker count among spoken segments. */
  speakerCount: number;
  /** Number of analysis findings. */
  findingsCount: number;
  /** Number of post-meeting action items. Optional: entries saved before this
   *  field existed simply omit it (the card then hides the action-item stat). */
  actionItemsCount?: number;
  hasAudio: boolean;
  /** Mirrors {@link HistoryEntry.analyzed} so an MCP client can find
   *  not-yet-analyzed recordings from the cheap list alone. Optional: summaries
   *  written before this field existed omit it (state unknown). */
  analyzed?: boolean;
  /** First spoken line of the transcript, for a preview. */
  snippet: string;
  /** Personal folder this entry lives in; null/absent = the personal root. */
  folderId?: string | null;
}
