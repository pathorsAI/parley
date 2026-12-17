import type { ComponentProps } from "react";
import { useDefaultLayout } from "react-resizable-panels";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@/components/ui/resizable";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import { useStore, hasSpokenSegment } from "../../lib/store";
import { isTauri } from "../../lib/tauriEvents";
import { analysisSignature, hasSides, lensOf } from "../../lib/analysis/lens";
import { useStudyArtifactDisplay } from "../../lib/analysis/studyPipeline";
import { TranscriptCopyMenu } from "../TranscriptCopyMenu";
import { AnalysisTimeline } from "../analysis/AnalysisTimeline";
import { FindingsPanel } from "../analysis/FindingsPanel";
import { selectAndSeek } from "../analysis/useAnalysis";
import { ReplayPlayerBar } from "./ReplayPlayerBar";
import { ReplayTranscript } from "./ReplayTranscript";
import { ReplaySpeakerTags } from "./ReplaySpeakerTags";
import { RetranscribeButton, RetranscribeConfirm, useRetranscribe } from "./RetranscribeButton";
import { useReplayPlayerControls, type ReplayPlayerControls } from "./useReplayPlayer";
import { getReplayPlayheadMs, useReplayPlayheadMs, useReplaySession, useReplayTrim } from "./spine";
import { useCommandScope, useCommandShortcut } from "../../lib/commands/bind";
import { seekTarget, type SeekCommandId } from "../../lib/replay/seek";
import { safeExportFileName } from "../../lib/replay/exportName";

/**
 * One of the six seek commands, wired to this screen's player. A hook rather
 * than six copies of the same body — the command id is the only thing that
 * varies, and it is what decides both the chord (registry) and the arithmetic
 * (lib/replay/seek). Called unconditionally, once per id, from a list that is a
 * module constant, so the hook order never moves.
 */
function useSeekCommand(id: SeekCommandId, player: ReplayPlayerControls, durationMs: number): void {
  useCommandShortcut(id, () => player.seek(seekTarget(id, getReplayPlayheadMs(), durationMs)));
}

/** The analysis timeline with its playhead: subscribes to the playhead itself,
 *  so the ~5×/s ticks re-render only the timeline, not the whole screen. */
function ReplayAnalysisTimeline(props: Omit<ComponentProps<typeof AnalysisTimeline>, "playheadMs">) {
  const playheadMs = useReplayPlayheadMs();
  return <AnalysisTimeline {...props} playheadMs={playheadMs} />;
}

/**
 * The REPLAY workbench: play a recording and check the evidence — transcript on
 * the left, findings on the right, timeline on top. The analysis runs ONCE on
 * load (see lib/analysis/studyPipeline.ts); dragging the playhead is navigation/viewing only
 * — it never re-runs anything. Clicking a finding seeks the audio and opens its
 * "how it should have been done" drilldown. The RESULTS (brief, action items,
 * delivery) live on the study report page; Ask is the study-wide drawer.
 */
export function ReplayScreen() {
  const { t } = useI18n();

  const session = useReplaySession();
  const durationMs = session?.durationMs ?? 0;
  // The playhead is NOT read here: it ticks ~5×/s while playing, and only the
  // player bar, the timeline and the transcript rows show it — each of them
  // subscribes on its own, so this screen (and the findings panel) stays put.
  const player = useReplayPlayerControls(durationMs, session?.audioOffsetMs ?? 0, {
    audioSrc: session?.audioSrc ?? "",
    audioPath: session?.audioPath ?? "",
  });
  // (The analysis pipeline runs from StudyScreen — landing on the report page
  // starts it too, not just this workbench.)

  // The replay keymap is live exactly while this workbench is mounted: bare ←
  // rewinds here and moves a list selection everywhere else, which is the whole
  // reason scopes exist. Holding the scope is also what tells the cheat sheet to
  // show the replay group.
  useCommandScope("replay");
  // Space is bound here rather than on the play button because the button is not
  // always where focus is — and when it IS, the browser already activates it,
  // which `activatesFocusedControl` in lib/shortcuts.ts keeps from doubling up.
  useCommandShortcut("replay.togglePlay", () => player.toggle());
  useSeekCommand("replay.back5", player, durationMs);
  useSeekCommand("replay.forward5", player, durationMs);
  useSeekCommand("replay.back10", player, durationMs);
  useSeekCommand("replay.forward10", player, durationMs);
  useSeekCommand("replay.toStart", player, durationMs);
  useSeekCommand("replay.toEnd", player, durationMs);

  // Read the working transcript + speakerNames from the STORE (seeded on
  // enterReplay, then rewritten by voice diarization / edits) — not the static
  // session snapshot — so re-diarized speakers show and stay in sync with what
  // the analysis sees.
  const segments = useStore((s) => s.segments);
  const speakerNames = useStore((s) => s.speakerNames);
  const trim = useReplayTrim();
  const findings = useStore((s) => s.findings);
  const analysisStatus = useStore((s) => s.analysisStatus);
  const analysisError = useStore((s) => s.analysisError);
  const selectedId = useStore((s) => s.selectedFindingId);
  const evaluations = useStore((s) => s.settings.evaluations);
  const analyzedEvalSig = useStore((s) => s.analyzedEvalSig);
  const meetingKind = useStore((s) => s.meetingKind);
  const findingsDisplay = useStudyArtifactDisplay("findings");
  const retranscribe = useRetranscribe();

  // Persist the dragged column proportions (transcript / findings) to
  // localStorage so they survive reloads. v2 id: the old key stored a 3-column
  // layout that no longer matches this 2-panel group.
  const saved = useDefaultLayout({ id: "parley:replay-v2", storage: globalThis.localStorage });

  if (!session) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
        {t("replay.empty")}
      </div>
    );
  }

  // Whether the findings predate a change to the meeting kind or the eval set.
  const templateStale =
    findings.length > 0 &&
    analysisStatus === "done" &&
    analysisSignature(meetingKind, evaluations) !== analyzedEvalSig;

  // Save the recording's audio out to a folder the user picks, then reveal it.
  async function exportRecording() {
    if (!isTauri()) return;
    try {
      const ext = session!.audioPath.split(".").pop() || "ogg";
      const { save } = await import("@tauri-apps/plugin-dialog");
      const dst = await save({
        // The display title can hold anything the timestamp format or the user
        // typed — `/` and `:` included, both illegal on Windows. See exportName.
        defaultPath: safeExportFileName(session!.name, ext),
        filters: [{ name: "Audio", extensions: [ext] }],
      });
      if (!dst) return;
      const ipc = await import("../../lib/ipc/commands");
      await ipc.exportRecording({ src: session!.audioPath, dst });
      const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
      await revealItemInDir(dst);
    } catch (e) {
      console.error("[export]", e);
      const message = e instanceof Error ? e.message : String(e);
      toast.error(t("replay.exportFailed", { error: message }), {
        duration: Infinity,
        action: { label: t("toast.retry"), onClick: () => void exportRecording() },
      });
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Hidden audio element — the player hook drives + observes it, including
          its errors (a recording the webview can't decode falls back to a WAV
          decoded in Rust). No src at all when there is no file: an empty src
          is itself a media error. */}
      <audio
        ref={player.audioRef}
        src={player.src || undefined}
        preload="metadata"
        onTimeUpdate={player.onTimeUpdate}
        onLoadedMetadata={player.onLoadedMetadata}
        onPlay={player.onPlay}
        onPause={player.onPause}
        onEnded={player.onEnded}
        onError={player.onError}
        className="hidden"
      >
        <track kind="captions" />
      </audio>

      <ReplayPlayerBar
        durationMs={session.durationMs}
        player={player}
        audioMissing={!session.audioSrc}
        onExport={isTauri() && session.audioSrc ? exportRecording : undefined}
        labels={{
          play: t("replay.play"),
          pause: t("replay.pause"),
          playhead: t("replay.playhead"),
          exportAudio: t("replay.export"),
          trim: t("replay.trim"),
          trimApply: t("replay.trimApply"),
          trimming: t("replay.trimming"),
          trimReset: t("replay.trimReset"),
          trimKept: t("replay.trimKept"),
          trimNote: t("replay.trimNote"),
          trimStart: t("replay.trimStart"),
          trimEnd: t("replay.trimEnd"),
          audioMissing: t("replay.audio.missing"),
          audioRepairing: t("replay.audio.repairing"),
          audioUnplayable: player.error ? t("replay.audio.unplayable", { error: player.error.message }) : "",
        }}
      />

      <ReplayAnalysisTimeline
        findings={findings}
        status={analysisStatus}
        error={analysisError}
        axisMaxMs={session.durationMs}
        selectedId={selectedId}
        onSelect={(e) => selectAndSeek(e, player.seek)}
        stale={templateStale}
        pending={findings.length === 0 && (findingsDisplay === "running" || findingsDisplay === "queued")}
        expectSides={hasSides(lensOf(meetingKind))}
      />

      <ResizablePanelGroup
        orientation="horizontal"
        className="min-h-0 flex-1"
        defaultLayout={saved.defaultLayout}
        onLayoutChanged={saved.onLayoutChanged}
      >
        <ResizablePanel id="transcript" defaultSize={62} minSize={32}>
          <div className="flex h-full min-h-0 flex-col">
            {/* Same height and title weight as the 時間軸分析 header beside it
                (FindingsPanel), so the two bars read as one line. */}
            <div className="flex h-10 shrink-0 items-center justify-between border-b px-4">
              <span className="text-xs font-semibold text-foreground">{t("replay.transcript")}</span>
              <div className="flex items-center gap-1">
                {hasSpokenSegment(segments) && <RetranscribeButton state={retranscribe} compact />}
                <TranscriptCopyMenu
                  segments={segments}
                  speakerNames={speakerNames}
                  disabled={!hasSpokenSegment(segments)}
                />
              </div>
            </div>
            <ReplaySpeakerTags segments={segments} names={speakerNames} label={t("meeting.speakers")} />
            <div className="min-h-0 flex-1">
              <ReplayTranscript
                segments={segments}
                speakerNames={speakerNames}
                trim={trim}
                playing={player.playing}
                onSeek={player.seek}
                // A loaded recording with no transcript is real now: a live
                // meeting whose transcription dropped is kept even when nothing
                // got transcribed (#570). "No recording loaded" would be wrong
                // there — the audio is right above, playable.
                emptyLabel={t(session.audioSrc ? "replay.noTranscript" : "replay.empty")}
                // A recording with audio but no transcript is exactly the one to
                // rescue (#680) — the button belongs where the transcript would be.
                emptyAction={<RetranscribeButton state={retranscribe} />}
              />
            </div>
          </div>
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="findings" defaultSize={38} minSize={22}>
          <FindingsPanel mode="replay" onSeek={player.seek} />
        </ResizablePanel>
      </ResizablePanelGroup>
      <RetranscribeConfirm state={retranscribe} />
    </div>
  );
}
