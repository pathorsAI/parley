// Core domain types for Parley.

/**
 * Who produced a given chunk of speech. "mix" is the combined mic+system stream
 * used with diarizing providers, where speakers are told apart by diarization
 * rather than by capture source.
 */
export type Source = "me" | "them" | "mix" | ExtensionSource;

/**
 * A live source an extension added to the meeting (a meeting bot's
 * transcript, a phone line): `ext:<extension id>`. Its lines are neither the
 * user's mic nor the computer's audio, so nothing that reasons about "me" vs
 * "them" counts them.
 */
export type ExtensionSource = `ext:${string}`;

export function isExtensionSource(source: string): source is ExtensionSource {
  return source.startsWith("ext:") && source.length > 4;
}

/** The extension id behind an `ext:<id>` source, else null. */
export function extensionIdOf(source: string): string | null {
  return isExtensionSource(source) ? source.slice(4) : null;
}

/** Speech-to-text providers (mirrors the Rust `SttProvider` ids). */
export type SttProviderId = "soniox" | "deepgram" | "assemblyai" | "openai" | "gemini" | "parley" | "local";

/**
 * A single transcript segment from a realtime transcription session.
 * Non-final segments are mutated in place as new tokens arrive; once `isFinal`
 * is true the text is locked and the segment is considered settled.
 */
export interface TranscriptSegment {
  id: string;
  source: Source;
  /** Diarized speaker number within the source (0 = unknown / single speaker). */
  speaker: number;
  text: string;
  isFinal: boolean;
  /** Milliseconds since the meeting started. */
  startMs: number;
  endMs: number;
}

/** Severity attached to an evaluation result. */
export type Severity = "info" | "warn" | "critical";

/** Lifecycle status of an evaluation. */
export type EvalStatus = "idle" | "running" | "ok" | "flag" | "error";

/** A single piece of evidence backing an evaluation finding. */
export interface EvalEvidence {
  quote: string;
  source: Source;
  reason: string;
}

/** Structured result produced by running an evaluation over the transcript. */
export interface EvalResult {
  /** True when the evaluation considers the situation worth surfacing. */
  flagged: boolean;
  severity: Severity;
  summary: string;
  evidence: EvalEvidence[];
}

/**
 * The editable definition of an evaluation — what it is and what to look for.
 * Lives in Settings so it persists and syncs across windows.
 */
export interface EvalDef {
  id: string;
  name: string;
  description: string;
  /** The instruction handed to the LLM, describing what to look for. */
  prompt: string;
}

/** A definition plus its live runtime state, held in the store during a meeting. */
export interface Evaluation extends EvalDef {
  status: EvalStatus;
  lastRunAt?: number;
  result?: EvalResult;
}

/**
 * Strategic-angle taxonomy for reply options. Used by the per-finding solution
 * engine ({@link SolutionReply}) to tag each suggested reply and drive its accent
 * colour + i18n label (`wargame.kind.*`).
 */
export type WargameStrategyKind = "rebut" | "reframe" | "trade" | "concede_redirect";

/**
 * A per-finding "how should I reply" solution. Given ONE notable moment, the
 * engine returns a few ready-to-use reply options — minimal prose, no diagnosis
 * of what went wrong. LIVE advice is bounded to what ME knew at that moment;
 * REPLAY may include explicitly labeled hindsight in the consideration.
 */

/** One concrete way ME could reply at this moment, with a one-line consideration. */
export interface SolutionReply {
  /** Reuses the war-game angle taxonomy so accent colors + i18n labels carry over. */
  kind: WargameStrategyKind;
  /** The actual line ME should say — verbatim, ready to use at the table. */
  reply: string;
  /** ONE short line: the key trade-off / what this reply does for the overall negotiation. */
  consideration: string;
}

/** The full solution for one finding: a few distinct reply options. */
export interface FindingSolution {
  findingId: string;
  /** 2-3 distinct ready-to-use reply options, spanning angles where sensible. */
  replies: SolutionReply[];
}

/** Lazy per-finding solution cache entry, keyed by TimelineEvent.id in the store. */
export interface FindingSolutionEntry {
  status: "idle" | "running" | "done" | "error";
  solution: FindingSolution | null;
  error: string | null;
}

/**
 * What kind of meeting a recording WAS — auto-detected from the transcript,
 * overridable per recording. Picks both the analysis lens (what the outputs look
 * like) and the evaluation template (what gets watched for). See analysis/lens.ts.
 */
export type MeetingKind = "internal" | "sales" | "pricing" | "rivalry";

/** The SHAPE of an analysis: which finding fields and brief sections apply. */
export type AnalysisLens = "decision" | "opportunity" | "adversarial";

/** A decision-lens finding's bucket: settled / still open / merely established. */
export type FindingCategory = "decision" | "open" | "fact";

/**
 * One time-anchored finding from the whole-recording analysis, rendered as a
 * marker on the replay timeline.
 *
 * Which fields are populated depends on the lens (see analysis/lens.ts):
 * adversarial and opportunity findings carry a me/them `side` (two lanes);
 * decision findings carry a `category` and NO side, because a working meeting
 * has no opposing party to lane them against.
 */
export interface TimelineEvent {
  id: string;
  /** Moment on the recording timeline (ms). */
  atMs: number;
  /** My problem vs their move → which lane the marker sits in. Absent under the
   *  decision lens, where there is only one lane. */
  side?: "me" | "them";
  /** 決議 / 未解 / 事實 — decision lens only. */
  category?: FindingCategory;
  severity: "info" | "warn" | "critical";
  /** From a configured evaluation, or an AI-caught "extra" moment. */
  source: "eval" | "extra";
  /** The evaluations this moment matches — a single moment can match several;
   *  absent/empty for an "extra" moment. */
  evalIds?: string[];
  /** Short label (eval name, or the AI's label). */
  title: string;
  /** One or two sentences explaining the moment. */
  detail: string;
  /** ADVERSARIAL lens only: true when ME meaningfully mitigated / repaired this
   *  moment elsewhere in the conversation. A mere reply or weak concession is not
   *  enough. Rendered GREEN ("resolved") instead of the severity colour, and its
   *  {@link resolution} is fed to the reply coach as labeled hindsight. */
  resolved?: boolean;
  /** One short line on HOW ME handled it — present only when {@link resolved}. */
  resolution?: string;
  /** Supporting verbatim quotes from the transcript. */
  quotes?: string[];
  /** Which analyst wrote this marker: absent = Parley's own pipeline; an MCP
   *  client stamps its agent name (e.g. "claude") so external and built-in
   *  findings stay distinguishable side by side. */
  author?: string;
}

/** A meeting to-do / agenda item to make sure gets covered. */
export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  /** Who ticked it: the AI tracking the meeting (checkTodos) or the user (a
   *  click, an MCP client). Absent while unticked, and on items saved before
   *  the field existed. */
  doneBy?: "ai" | "user";
  /** Where in the recording the AI heard it covered (meeting-relative ms, the
   *  transcript's clock) — what the agenda's 「AI · mm:ss」 tag jumps to. Only
   *  on AI ticks, and only when the model named a line. */
  doneAtMs?: number;
  /** The user unticked an item the AI had ticked: the AI judged wrong, so it
   *  stops checking this one for the rest of the meeting — it is the user's. */
  aiDismissed?: boolean;
}

/**
 * A post-meeting action item generated from the replay analysis — a concrete
 * next step / follow-up, optionally linked back to the finding that motivated it.
 * Deliberately distinct from TodoItem (a pre-meeting agenda checkbox): action
 * items are generated and link to a moment on the recording.
 */
export interface ActionItem {
  id: string;
  /** The concrete next step / follow-up. */
  text: string;
  /** Why it matters — e.g. "because at 12:30 you conceded the price floor". */
  done: boolean;
  /** The TimelineEvent it derives from, or null for a general item. */
  linkedEventId: string | null;
  /** Seek target on the recording (from the linked event/cited time), or null. */
  atMs: number | null;
  /** Carried from the linked finding, for the chip color. */
  severity?: Severity;
  /** Whose follow-up it is: "us" = the user's own side, "them" = the other
   *  party. Absent on items made before sides existed (and on phone-made ones) —
   *  those render as one flat list. */
  side?: ActionItemSide;
  /** Who should do it, by the name the meeting used (a speaker name or a name
   *  someone said). Absent when the transcript doesn't make it clear. */
  owner?: string;
  /** The speaker key `owner` is, when the owner is one of the speakers — so a
   *  later rename of that speaker renames the owner (speakers/owners.ts). */
  ownerKey?: string;
}

export type ActionItemSide = "us" | "them";

/** A named, reusable checklist you can apply to a meeting. */
export interface TodoTemplate {
  id: string;
  name: string;
  builtin?: boolean;
  items: string[];
}

/** High-level meeting lifecycle state. "paused" keeps the capture + STT
 *  sockets open but drops every chunk (nothing transcribed/recorded/billed)
 *  until resume — see the backend's `set_meeting_paused`. */
export type MeetingStatus = "idle" | "recording" | "paused" | "stopped";

/** Which LLM provider to route inference through. */
export type LlmProvider =
  | "anthropic"
  | "openai"
  | "gemini"
  | "groq"
  | "qwen"
  | "kimi"
  | "ollama"
  | "openrouter"
  | "parley"
  // Any OpenAI-compatible endpoint the user hosts themselves (vLLM, LM Studio,
  // LiteLLM, a private gateway). Unlike every other entry its base URL is not
  // fixed by the registry — it comes from `Settings.customBaseUrl`.
  | "custom";

/** Reasoning depth for reasoning-capable models (e.g. Groq gpt-oss). */
export type ReasoningEffort = "low" | "medium" | "high";

/**
 * LLM workload lanes (#131). Realtime = everything a human is waiting on
 * mid-meeting (live evals, coach feed, ask bar, reply suggestions) — latency
 * first. Deep = pre/post-meeting analysis (report, briefing, replay passes) —
 * quality first.
 */
export type LlmWorkload = "realtime" | "deep";

/**
 * Which product feature a hosted LLM call bills to, sent to Parley Cloud as
 * `X-Parley-Feature` so credit usage is attributed per feature. A call without
 * one (the connection test) is recorded as "other".
 */
export type LlmFeature = "voice_typing" | "ask" | "meeting" | "report";

/** Separate reasoning depths per workload lane. */
export interface ModelReasoningEfforts {
  realtime: ReasoningEffort;
  deep: ReasoningEffort;
}

/** UI language. */
export type AppLanguage = "zh-TW" | "en";

/** UI color theme preference. */
export type AppTheme = "light" | "dark" | "system";

/** Live-screen posture, switched from the titlebar-center segmented control:
 *  coach = transcript rail | coach feed | agenda checklist (default);
 *  transcript = full-width transcript + findings.
 *  (Pre-redesign values, and the removed "glance", migrate to "coach".) */
export type AppLayout = "coach" | "transcript";

/** Push-to-talk key for the global voice-typing listener on macOS. The picker is
 *  the single source of truth — exactly one is live at a time.
 *  - `alt-space` (legacy id) and `combo:<mods+Key>` (a user-recorded combo, e.g.
 *    `combo:control+shift+KeyD` — tokens are W3C KeyboardEvent.code names) are
 *    registered as OS global shortcuts and need NO extra permission.
 *  - The single hold-friendly modifier keys (`fn` / `right-*`) are watched by a
 *    HID event tap and need Input Monitoring. */
export type VoiceTypingShortcut =
  | "alt-space"
  | "fn"
  | "right-option"
  | "right-command"
  | "right-control"
  | `combo:${string}`;

/** How the push-to-talk trigger behaves:
 *  - `hold`: hold the key to dictate, release to finish + paste (default).
 *  - `toggle`: tap once to start, tap again to finish + paste (release ignored). */
export type VoiceTypingMode = "hold" | "toggle";

/** How hard the AI pass after dictation rewrites the transcript:
 *  - `off`: paste the transcript as recognised.
 *  - `tidy`: filler and false starts out, clauses reordered, lists laid out,
 *    every sentence kept (`POLISH_SYSTEM_PROMPT`). The default.
 *  - `concise`: tidy, and then verbal tics, hedges and pleasantries go too,
 *    down to the shortest wording that keeps every fact
 *    (`CONCISE_SYSTEM_PROMPT`).
 *  The same three strings iOS stores (`PolishStyle`). */
export type VoiceTypingPolishStyle = "off" | "faithful" | "tidy" | "concise";
/** How long a delivered dictation's recording is kept on this device (a
 *  dictation waiting on a retry keeps its recording either way). */
export type VoiceTypingKeepRecordings = "7d" | "24h" | "off";

/** Model ids for one provider: a low-latency realtime model, a stronger deep one. */
export interface ProviderModels {
  realtime: string;
  deep: string;
}

/** Onboarding's two routes; see {@link Settings.setupMode}. */
export type SetupMode = "cloud" | "local";

export interface Settings {
  language: AppLanguage;
  theme: AppTheme;
  layout: AppLayout;
  /** False until the first-run onboarding wizard is completed or skipped. */
  onboarded: boolean;
  /** Legacy: the old four-step wizard's position (0 intro, 1 account, 2 perms,
   *  3 done). Read only to resume a wizard started before `onboardingStepId`
   *  existed; reset to 0 with it. */
  onboardingStep: number;
  /** Current onboarding wizard step by id ("" = not started), persisted so
   *  granting a permission (which often needs an app restart) resumes where
   *  you left off instead of step 1. An id, not an index, because which steps
   *  show depends on the build and on being signed in. */
  onboardingStepId: string;
  /** Which way this install runs, chosen on onboarding's first real step.
   *  "cloud": signed in, transcription and AI are Parley's hosted models, and
   *  the MCP connection Parley hands out is the remote one (api.parley.tw).
   *  "local": the user's own keys or an on-device model, Parley's hosted
   *  models are not offered, and MCP means the server built into this app.
   *  Always "local" in the OSS build (no cloud to choose). Saved states from
   *  before it existed derive it once on rehydrate (see resolveSetupMode). */
  setupMode: SetupMode;
  /** Your name — helps the AI recognize when you're speaking or addressed. */
  userName: string;
  /** Your role / title — tailors the assistance to your seat at the table. */
  userRole: string;
  /** Your company / org — optional extra context. */
  userCompany: string;
  /** Free-text background on you / your side — product, goals, the deal, etc.
   *  Injected into every analysis prompt so the model knows which side is "us". */
  userBackground: string;
  /** The speaker background onboarding wrote from Claude Code's memory files
   *  ("how you work"), as it was written. Prompts read the background itself;
   *  this only records that it was done, so revisiting the step doesn't call
   *  the model again (and rewrite the user's edits). Empty: not yet. */
  aiMemoryNotes: string;
  /** When aiMemoryNotes was last written from the memory files (epoch ms; 0 =
   *  never). Shown as 語境庫's "更新 …"; a per-line delete doesn't move it. */
  aiMemoryUpdatedAt: number;
  /** Which provider serves each workload lane (#131) — realtime and deep can
   *  point at different vendors (e.g. Groq live, Anthropic for reports). */
  llmProviders: Record<LlmWorkload, LlmProvider>;
  anthropicApiKey: string;
  openaiApiKey: string;
  geminiApiKey: string;
  groqApiKey: string;
  qwenApiKey: string;
  kimiApiKey: string;
  /** Optional — only needed for a remote/secured Ollama; local needs none. */
  ollamaApiKey: string;
  openrouterApiKey: string;
  /** Unused — the hosted "parley" provider authenticates with the Better Auth
   *  session token, not an API key. Present so it satisfies the closed
   *  apiKeyField union (every provider has a key field). */
  parleyApiKey: string;
  /** Base URL of the "custom" (self-hosted, OpenAI-compatible) endpoint, e.g.
   *  `http://localhost:8000/v1`. Empty until the user fills it in; the provider
   *  is not considered ready without it. No `/v1` is appended automatically —
   *  gateways disagree about the prefix, so the user's URL is used verbatim
   *  (minus trailing slashes). */
  customBaseUrl: string;
  /** Optional — many self-hosted OpenAI-compatible servers accept no key. */
  customApiKey: string;
  /** Reasoning depth per model role for reasoning-capable models. */
  reasoningEffort: ModelReasoningEfforts;
  /** Per-provider model ids (ids differ between Anthropic and OpenRouter). */
  models: Record<LlmProvider, ProviderModels>;
  /** Active speech-to-text provider. */
  transcriptionProvider: SttProviderId;
  sonioxApiKey: string;
  deepgramApiKey: string;
  assemblyaiApiKey: string;
  /** Gemini Model ID for FILE transcription (re-transcribing a saved
   *  recording) when `transcriptionProvider` is "gemini"; empty = the app's
   *  default. Google retires model ids, so the user can type the current one.
   *  Live transcription uses a different (Live API) model family and ignores it. */
  geminiSttModel: string;
  /** On-device (whisper.cpp) model id used when `transcriptionProvider` is
   *  "local" — one of the catalog ids `local_stt_models` returns. It can name a
   *  model that is not downloaded yet: the user picks first, then downloads, and
   *  every start path refuses until it is installed (see
   *  lib/transcription/localModels.ts). */
  localSttModel: string;
  /** The user has picked a local model themselves. Until then `localSttModel`
   *  follows the hardware recommendation (see `autoLocalModelChoice`); after,
   *  it is never changed for them. */
  localSttModelChosen: boolean;
  /** Microphone input device name; empty = system default. */
  inputDevice: string;
  /** Master switch for the study/replay auto-analysis pipeline (findings →
   *  action items → brief → delivery). Off → a recording stays
   *  UNANALYZED so an external AI can own the analysis and write it back over
   *  MCP (see set_recording_analysis; list_recordings' `analyzed` flag is how it
   *  finds them). Manual "regenerate" is unaffected — it still analyzes the one
   *  recording on demand. Default on (the prior behavior). */
  autoStudyAnalysis: boolean;
  /** Voice typing: whether push-to-talk dictation is active. Option+Space works
   *  without extra permission; fn/Globe additionally needs Input Monitoring.
   *  While enabled, releasing the key always auto-pastes (simulated ⌘V, needs
   *  Accessibility) with the clipboard as fallback — not a separate setting. */
  voiceTypingEnabled: boolean;
  /** Voice typing push-to-talk key. Defaults to Option+Space (no extra
   *  permission); can be switched to a hold-friendly modifier key. */
  voiceTypingShortcut: VoiceTypingShortcut;
  /** Whether the trigger is hold-to-talk (default) or tap-to-toggle. */
  voiceTypingMode: VoiceTypingMode;
  /** Voice typing: run the transcript through the `realtime` model lane before
   *  pasting, in this style. Costs the round trip — the paste waits for it,
   *  bounded by `POLISH_TIMEOUT_MS` — so it is a setting rather than a given.
   *  Off unless the realtime lane has a usable provider, whatever this says.
   *  Default `tidy`. Replaced the boolean `voiceTypingPolish` (false → `off`,
   *  true → `tidy`; see `migrateVoiceTypingPolishStyle`). */
  voiceTypingPolishStyle: VoiceTypingPolishStyle;
  /** Voice typing: the user's own instructions for the polish pass ("use
   *  bullet points", "keep English terms in English", "formal tone"), appended
   *  to the style's prompt within its rules (see `CUSTOM_INSTRUCTIONS_LINE`).
   *  Empty = the built-in prompt alone. Default "". */
  voiceTypingCustomInstructions: string;
  /** Voice typing: per-app polish style overrides, most specific wins (see
   *  `voiceTyping/appStyle.ts`). Empty = the global style everywhere. Default
   *  []. */
  voiceTypingAppStyles: import("./voiceTyping/appStyle").AppStyleRule[];
  /** Voice typing: the global shortcut that pastes the last dictation again
   *  ("combo:super+shift+KeyV", see `voiceTyping/pasteLast.ts`). "" = none,
   *  the default: it must never take another app's shortcut unasked. */
  voiceTypingPasteLastShortcut: string;
  /** Voice typing: how long delivered dictations' recordings stay on disk
   *  (`voiceTyping/audioStore.ts`). Default "7d". */
  voiceTypingKeepRecordings: VoiceTypingKeepRecordings;
  /** Voice typing: after the paste, put back whatever was on the clipboard
   *  before the dictation. Off by default — the dictation stays on the
   *  clipboard, ready to paste again elsewhere (there is no Copy button on the
   *  overlay any more). On borrows the clipboard only for the paste (see
   *  src-tauri/src/voice_typing/clipboard.rs). */
  voiceTypingRestoreClipboard: boolean;
  /** Voice typing: let the polish see the text already before the caret in
   *  the field being dictated into (at most 1000 chars, read at the press by
   *  `ax_observe::read_field_context`), so names and terms match what the
   *  dictation continues. Sent with the dictation, never stored. Default on. */
  voiceTypingFieldContext: boolean;
  /** The active evaluation set used in meetings (the runtime copy lives in the store). */
  evaluations: EvalDef[];
  /** Library of TODO/agenda templates (built-in + custom) you can apply. */
  todoTemplates: TodoTemplate[];
  /** Per-metric opt-in for live delivery coaching (see DeliveryToggles). */
  delivery: DeliveryToggles;
  /** Whether to sync personal recordings + folders to Parley Cloud while signed in.
   *  Off → this device keeps everything local (no automatic push/pull); explicit
   *  org sharing still works. Default on (preserves the prior signed-in behavior). */
  syncEnabled: boolean;
  /** Where a finished meeting is saved by default. */
  defaultSaveLocation: DefaultSaveLocation;
  /** Home "getting started" checklist. Each flag flips once from a real event
   *  (see src/lib/onboarding/gettingStarted.ts); never from "I've read this". */
  gettingStarted: GettingStartedState;
  /** One-time contextual hints the user has already seen (or closed). */
  hintsSeen: HintId[];
  /** Ask whether to record when another app starts a call (issue #606): the
   *  backend watches which apps use the microphone (see
   *  src-tauri/src/meeting_detect.rs). Default on. */
  meetingDetectEnabled: boolean;
  /** Apps the user said not to ask about ("不要再對 Zoom 詢問"). */
  meetingDetectMutedApps: MutedMeetingApp[];
}

/** An app the call prompt no longer asks about. */
export interface MutedMeetingApp {
  /** The backend's lowercase app id (bundle id, exe or package name). */
  id: string;
  /** The name it was muted under, for the Settings chip. */
  name: string;
}

/** The four items of the Home "getting started" checklist, in display order. */
export type GettingStartedStep = "recorded" | "filed" | "replayed" | "handedOff";

export interface GettingStartedState {
  /** A recording exists (live save, import, or the bundled sample). */
  recorded: boolean;
  /** A recording was put in a folder (personal or org). */
  filed: boolean;
  /** The user sought in replay (transcript click or scrubber). */
  replayed: boolean;
  /** Copied the transcript with the analysis prompt, or an MCP client made its
   *  first successful call. */
  handedOff: boolean;
  /** Epoch ms when the user closed the list, or null. */
  dismissedAt: number | null;
}

/** One-time contextual hints, each shown until seen/closed once. */
export type HintId =
  | "report.filing" // "one customer, one folder" line on the Report page
  | "replay.seek" // "click any line to jump" line in Replay
  | "copy.handoff" // explainer above the copy menu's "with analysis prompt" item
  | "speakers.whoAmI" // "which one is you?" when naming speakers the first time
  | "home.voiceTyping"; // banner after the checklist completes

/**
 * The default destination for auto-saved meetings. A personal folder (or the
 * personal root), or an org folder — in which case the meeting is saved locally at
 * the personal root AND auto-shared (copied) into that org folder after analysis
 * settles, so teammates see it immediately while the user keeps their own copy.
 */
export interface DefaultSaveLocation {
  scope: "personal" | "org";
  /** Target org id when scope === "org". */
  orgId?: string | null;
  /** Target folder id within the scope, or null for the scope's root. */
  folderId: string | null;
}

/**
 * Which live delivery-coaching signals are active. All scored on the user's own
 * mic ("me") only (issue #22). Pace + pauses are free (timing/DSP) so default on;
 * pitch (monotony) and tone (an LLM call) are opt-in.
 */
export interface DeliveryToggles {
  /** Speech-rate gauge + "slow down" nudge (derived from transcript timing). */
  pace: boolean;
  /** Pitch-variation gauge + "you've gone flat" nudge (Rust F0 DSP). */
  pitch: boolean;
  /** Pause / silence / talk-time signals + steamroll / dead-air nudges. */
  pauses: boolean;
  /** LLM-judged delivery: aggressive/rude tone + over-frequent filler words.
   *  An extra, cheap eval call; also drives the post-call delivery section. */
  tone: boolean;
}

/**
 * Live prosody metrics for the "me" mic stream, mapped from the backend
 * `audio://prosody` event. Pitch/pause fields come from the Rust DSP analyzer;
 * `null` in the store until the first event of a meeting arrives.
 */
export interface ProsodyMetrics {
  /** Latest voiced pitch in Hz (0 while unvoiced). */
  f0Hz: number;
  /** Std-dev of F0 (semitones) over the rolling window — the monotony signal. */
  pitchVarSemitones: number;
  /** Convenience 0..1 (1 = very monotone); 0 until enough voiced frames. */
  monotonyScore: number;
  /** Mic-anchored speech rate (syllable nuclei per second) over the window. */
  speechRateHz: number;
  /** Whole-session articulation rate (nuclei per voiced second) over the mic so
   *  far — the mic-only stand-in for measuring the saved recording, which in
   *  diarized meetings is a mix of both sides. 0 until any voiced speech. */
  sessionRateHz: number;
  /** Fraction of the window that was voiced (0..1). */
  voicedRatio: number;
  /** Current trailing silence in ms (0 while speaking). */
  silenceMs: number;
  /** Longest pause within the window in ms. */
  longestPauseMs: number;
  /** Whether the most recent frame was voiced. */
  speaking: boolean;
  /** One-shot edge: a filled pause ("um/uh/呃/痾") was just detected acoustically
   *  (STT drops these, so this mic-derived flag is the only source). */
  filledPause: boolean;
  /** Whether the counterpart's (system-audio) stream is currently audible —
   *  dead air means NOBODY is talking, so the nudge must hold while they speak.
   *  Always false when there's no system capture. */
  farendActive: boolean;
}

/** Kind of live delivery nudge surfaced to the speaker (see DeliveryNudge). */
export type DeliveryNudgeKind =
  | "pace"
  | "monotone"
  | "steamroll"
  | "deadair"
  | "tone"
  | "filler"
  | "filledpause";

/** A transient, peripheral coaching nudge shown mid-call. */
export interface DeliveryNudge {
  kind: DeliveryNudgeKind;
  /** Localized one-liner, e.g. "Slow down" / "Your tone is sharpening". */
  message: string;
  /** Severity drives the accent color (info = gentle, warn = stronger). */
  severity: "info" | "warn";
  /** Optional short evidence (used by the tone nudge: the quoted phrase). */
  evidence?: string;
}

/** Tone bands, ordered mild → hostile. "firm" is healthy pushback, not a problem. */
export type ToneVerdict = "neutral" | "warm" | "firm" | "sharp" | "aggressive" | "rude";

/**
 * Filler-word / verbal-tic assessment of the user's own speech. By design we only
 * distinguish "ok" from "frequent": everyone uses some fillers, so mere presence
 * is never flagged — only an unusually dense stretch is.
 */
export interface FillerAssessment {
  /** "frequent" only when fillers are dense enough to distract; else "ok". */
  level: "ok" | "frequent";
  /** The actual tics observed (e.g. ["就是", "然後"] / ["um", "like"]). */
  examples: string[];
  /** Short human note about the dense stretch; empty when level is "ok". */
  note: string;
}

/**
 * The user's delivery assessment from the LLM pass — tone + filler frequency +
 * an overall one-liner. Computed live (rolling, over recent speech) and once
 * post-call (whole transcript). Always about the USER's own speech (issue #22).
 */
export interface DeliveryAssessment {
  tone: ToneVerdict;
  /** A short verbatim quote backing the tone read; empty if none. */
  toneEvidence: string;
  fillers: FillerAssessment;
  /** Overall speaking pace read (mainly meaningful post-call). */
  pace?: "slow" | "comfortable" | "fast";
  /** One-line plain-language summary of how the user is coming across. */
  summary: string;
}

/**
 * One suggested home for a finished recording. `folderId` null means the model
 * proposed a folder that does NOT exist yet — accepting the chip creates it.
 * At most one such new-folder suggestion is ever offered (see resolveFilingFolders).
 */
export interface FilingFolderSuggestion {
  /** Existing personal folder this points at, or null for a not-yet-created one. */
  folderId: string | null;
  name: string;
  /** One short clause saying why this folder fits — shown as the chip's tooltip. */
  reason: string;
}

/**
 * The post-transcription filing suggestion: what this recording should be CALLED
 * and where it should LIVE. Generated once per recording off the transcript alone
 * (it needs no findings), because both doors into a finished recording name it
 * badly — a live meeting gets "即時會議 · <date>" and an upload gets its file
 * name, and the ingest wizard asks for the folder BEFORE transcription, when
 * nobody yet knows what the meeting was about.
 */
export interface FilingSuggestion {
  /** Proposed display title. Empty string = the model had nothing better. */
  title: string;
  /** 1–3 candidate folders, best first. */
  folders: FilingFolderSuggestion[];
}
