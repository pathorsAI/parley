package com.pathors.parley.meeting

import android.app.Activity
import android.app.Application
import android.content.Context
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.StatFs
import android.os.SystemClock
import com.pathors.parley.audio.MicCapture
import com.pathors.parley.audio.MicCaptureException
import com.pathors.parley.audio.MicRecoveryState
import com.pathors.parley.audio.OggOpusEncoder
import com.pathors.parley.audio.OggTrim
import com.pathors.parley.audio.OpusEncodeException
import com.pathors.parley.audio.PlatformSilenceEdge
import com.pathors.parley.audio.StorageHeadroom
import com.pathors.parley.auth.AuthManager
import com.pathors.parley.cloud.RecordingSource
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.feedback.Log
import com.pathors.parley.kit.RelayAudioBridge
import com.pathors.parley.kit.SttRelayClient
import com.pathors.parley.kit.SttRelayEvent
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.upload.DrainResult
import com.pathors.parley.upload.EnqueueRequest
import com.pathors.parley.upload.MeetingUploader
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Where a live meeting is in its lifecycle. Everything the UI renders hangs off this. */
sealed interface MeetingState {
    /** Constructed but not started. */
    data object Idle : MeetingState

    /** Opening the relay socket and the encoder. */
    data object Connecting : MeetingState

    /** Microphone is live; audio is being encoded and streamed. */
    data object Recording : MeetingState

    /**
     * The user paused: the microphone is released, nothing reaches the file or
     * the relay, and the timer is frozen. Resuming continues the same recording.
     */
    data object Paused : MeetingState

    /** Input drained; waiting for the relay to flush the last utterance. */
    data object Finishing : MeetingState

    /**
     * Audio and transcript are in the upload queue; waiting a few seconds for
     * the push to land before settling (see `MeetingSession.save`). Never for
     * longer: an upload that takes minutes carries on in the background.
     */
    data object Uploading : MeetingState

    /**
     * Done. [recordingId] is null when the capture was dropped as a misfire
     * ([dropped]); [pendingUpload] means it is saved locally but not yet in the
     * cloud, which is a normal offline outcome, not a failure.
     *
     * [interruptedBy] is set when the meeting was saved because something ended
     * it rather than because the user did — the mic was taken, the process lost
     * the foreground service, an unexpected exception reached the capture loop.
     * The recording is real and complete up to that moment; the flag is there so
     * the UI can say so instead of implying the user stopped when they did not.
     *
     * [waitingForQuota] narrows [pendingUpload] to "the cloud said 402": the
     * recording stays queued (see `MeetingUploader.dispositionOf`), and the
     * screen has to say it waits for the quota to reset, not for a network that
     * is fine. [sharedToOrgName] is the organization the default save location
     * copied it into, so the status can say where it went — both iOS
     * `MeetingRecorder.upload`'s endings.
     */
    data class Finished(
        val recordingId: String?,
        val pendingUpload: Boolean,
        val dropped: Boolean,
        val interruptedBy: MeetingFailure? = null,
        val waitingForQuota: Boolean = false,
        val sharedToOrgName: String? = null,
        /**
         * Narrows [pendingUpload] to "the cloud refused it": the recording is
         * parked on the phone (never deleted) and the screen must say it is
         * not uploaded, with a way to retry, rather than "synced" or "waiting
         * for the network".
         */
        val uploadRefused: Boolean = false,
        /**
         * Narrows [pendingUpload] to "the upload is still under way": it did
         * not land in the moment the save waits for it, and carries on in the
         * background (the library shows how it ends). Not a failure — the
         * recording is safe in the queue, and the next meeting can start.
         */
        val uploadingInBackground: Boolean = false,
        /**
         * How many times the microphone had to be recovered during the
         * recording — five or more and the screen offers to send diagnostics
         * (`feedback/ProblemSignals.isMicRecoveryWorthAsking`).
         */
        val micRecoveries: Int = 0,
        /** The input it was recording from at the end, for those diagnostics. */
        val audioRoute: String? = null,
        /**
         * The user named the meeting on the record screen, so the recording was
         * saved under their name and the filing pass proposes no title over it.
         */
        val namedByUser: Boolean = false,
        /**
         * The place the user picked on the record screen, which the recording
         * was saved into; null = the app's default destination. Non-null also
         * means the filing pass does not second-guess the folder.
         */
        val chosenDestination: SaveDestination? = null,
    ) : MeetingState {
        val filedByUser: Boolean get() = chosenDestination != null
    }

    /** The recording could not happen (or could not be saved). */
    data class Failed(val reason: MeetingFailure, val detail: String? = null) : MeetingState
}

/** Started and not yet winding down: the meeting can be stopped or discarded. */
val MeetingState.isInProgress: Boolean
    get() = this == MeetingState.Connecting || this == MeetingState.Recording ||
        this == MeetingState.Paused

/** Why a meeting ended badly. The UI owns the (bilingual) copy for each case. */
enum class MeetingFailure {
    NOT_SIGNED_IN,
    MIC_PERMISSION,
    MIC_UNAVAILABLE,
    ENCODER_UNAVAILABLE,

    /**
     * The device ran out of room. Reported *before* the disk actually fills,
     * which is the only useful moment: the save path itself needs space to close
     * the container, write the manifest and move the file into the upload queue,
     * so a recording that discovers the problem by failing to write has already
     * lost the ability to save itself. See
     * [com.pathors.parley.audio.StorageHeadroom].
     */
    STORAGE_FULL,

    /**
     * Nobody spoke for a quarter of an hour and nobody answered when asked
     * whether the meeting was over, so the silence guard ended it
     * ([SilenceGuard]). Not a fault: the recording is saved like any other,
     * and this is only here so the screen can say why it stopped.
     */
    SILENCE,
    UPLOAD_FAILED,
    UNKNOWN,
}

/**
 * A transcription problem that did **not** stop the recording. The mic keeps
 * running and the audio is still saved and uploaded — only the live transcript
 * paused or stopped growing — so this is a status line, not an error screen.
 *
 * iOS `MeetingRecorder.TranscriptionHealth` draws the same split: a reconnect
 * is a pause the transcript comes back from, and must not be announced as the
 * end of it; everything else here is the end of the *live* transcript for this
 * meeting (the backfill pass re-transcribes the upload).
 */
enum class TranscriptionIssue {
    /** The socket dropped; the audio is held in the bridge for the next leg. */
    RECONNECTING,

    /** Out of quota: the next handshake would be refused the same way. */
    QUOTA_EXCEEDED,

    /**
     * The live transcript ended for a reason other than quota or sign-in.
     * Not raised by an ordinary drop (reconnecting never gives up); raised
     * when the relay refuses the handshake for the build itself (426, or a
     * non-skew 403 — [SttRelayEvent.Error.isFatalHandshake]).
     */
    STOPPED,

    /** Signed out mid-meeting: there is no token to redial with. */
    SIGNED_OUT,
    ;

    /** True once no leg is coming for this meeting. */
    val isTerminal: Boolean get() = this != RECONNECTING
}

/**
 * Everything the live meeting screen reads off a recording in progress.
 *
 * [MeetingSession] is the only implementation that touches a microphone; the
 * screenshot demo (`screenshot/DemoMeetingSession`) supplies the same five flows
 * from scripted fixtures, which is what lets the live screen be captured on an
 * emulator with no audio input and no network.
 */
interface LiveMeeting {
    val state: StateFlow<MeetingState>
    val segments: StateFlow<List<TranscriptSegment>>
    val issue: StateFlow<TranscriptionIssue?>

    /** Input level, 0..1 — drives the level meter. */
    val level: StateFlow<Float>
    val elapsedMs: StateFlow<Long>

    /**
     * True while the platform is handing us silence because another app took
     * the microphone.
     *
     * From Android 10 this is the *only* signal there is: `AudioRecord.read`
     * keeps returning success and keeps returning zeroes, so without watching
     * for it a meeting can record forty minutes of nothing and report no
     * problem at all. The UI turns it into a banner; the recording deliberately
     * keeps running, because the takeover usually ends by itself and what comes
     * after it is still worth having.
     */
    val micSilenced: StateFlow<Boolean>

    /**
     * Whether the microphone is ours, being fought for, or gone — see
     * [MicRecoveryState].
     *
     * Defaulted rather than abstract so the screenshot demo and any future
     * stand-in do not have to care: a fixture meeting never loses its
     * microphone, and `Holding` is the honest answer for one.
     */
    val micRecovery: StateFlow<MicRecoveryState> get() = LiveMeetingDefaults.HOLDING

    /**
     * The input it is recording from, in the route vocabulary of
     * `feedback/AudioRouteLabel` (built-in, Bluetooth, wired, USB); null before
     * the microphone first opened, and for a stand-in with no microphone. Read
     * when the record screen's microphone menu draws, not observed.
     */
    val inputRoute: String? get() = null

    /**
     * True when the device is low enough on storage that the recording is
     * heading for [MeetingFailure.STORAGE_FULL]. A warning, not a failure: the
     * recording is still running and there is still time to free some room.
     *
     * Defaulted for the same reason as [micRecovery].
     */
    val storageLow: StateFlow<Boolean> get() = LiveMeetingDefaults.NOT_LOW

    /**
     * True while the meeting is being asked whether it is over: nothing has
     * been said for a quarter of an hour, and it ends itself in two minutes
     * unless someone speaks or answers. See [SilenceGuard].
     *
     * Defaulted for the same reason as [micRecovery].
     */
    val silencePrompt: StateFlow<Boolean> get() = LiveMeetingDefaults.NOT_ASKING
}

/**
 * The stand-in flows [LiveMeeting]'s defaulted members hand back. Shared
 * singletons rather than a fresh flow per property read, which would allocate on
 * every recomposition and never emit.
 */
internal object LiveMeetingDefaults {
    val HOLDING: StateFlow<MicRecoveryState> = MutableStateFlow(MicRecoveryState.Holding)
    val NOT_LOW: StateFlow<Boolean> = MutableStateFlow(false)
    val NOT_ASKING: StateFlow<Boolean> = MutableStateFlow(false)
}

private const val TAG = "MeetingSession"

/**
 * The scope a session runs on when the caller does not supply one.
 *
 * The [CoroutineExceptionHandler] is the point of it. A [SupervisorJob] only
 * stops the session's jobs from cancelling *each other*; an exception none of
 * them catches still reaches the thread's default handler, which on Android
 * means the process dies. The ticker, the relay event collector and the
 * reconnect job all run here, so without this a stray throw in any of them
 * would crash the app in the middle of a recording instead of, at worst,
 * losing a live transcript.
 */
private fun defaultSessionScope(): CoroutineScope = CoroutineScope(
    SupervisorJob() + Dispatchers.IO +
        CoroutineExceptionHandler { _, t -> Log.e(TAG, "unhandled in session scope", t) },
)

/**
 * One live meeting: microphone → Ogg/Opus file **and** microphone → STT relay,
 * from the same chunk stream, plus the upload that follows. See [CapturePipeline]
 * for the fan-out and for why only one of those two branches is allowed to fail
 * loudly.
 *
 * Hosted by [MeetingService] so the capture survives the screen going away; the
 * UI observes the flows and never touches the pipeline directly beyond [stop],
 * [pause] and [resume].
 *
 * The session owns its own coroutine scope: it must outlive the composable that
 * shows it. The upload after the save outlives the session as well — it runs on
 * the application scope, backed by the system job, and the session settles as
 * soon as the recording is safe in the queue rather than when the upload ends,
 * so the next meeting can start while the last one is still going up.
 *
 * ## Saving is the default; deleting takes a decision
 *
 * There are four ways out — [stop], [stopInterrupted], [discard], [dispose] —
 * and only [discard] removes the audio. Every other ending closes the container
 * and hands the file to the upload queue, including the endings that are
 * failures: a microphone taken away forty minutes in has ended the *recording*,
 * not the *recorded*. [CaptureEnding] holds that table.
 */
class MeetingSession(
    private val context: Context,
    private val auth: AuthManager,
    private val uploader: MeetingUploader,
    /** Display title for the finished recording; built by the UI layer. */
    private val title: String,
    private val scope: CoroutineScope = defaultSessionScope(),
    /**
     * The display name of an organization, by id, for the "shared to" status.
     * Null when it cannot be found, in which case the status just says synced.
     */
    private val orgName: suspend (orgId: String) -> String? = { null },
    /**
     * The personal dictionary's recognition terms, read as each relay leg
     * opens — so a word added mid-meeting is in the next leg's hints.
     */
    private val hintTerms: () -> List<String> = { emptyList() },
    /**
     * The name and folder chosen on the record screen ([MeetingDraft]), and
     * the context of the draft it was started from, read when the meeting is
     * saved — so a name typed in the last minute counts.
     */
    private val choices: () -> MeetingChoices = { MeetingChoices() },
    /** The choices are in the queue with the recording: the next meeting starts without them. */
    private val onChoicesSaved: () -> Unit = {},
    /**
     * Where the upload pass after the save runs. It must outlive this session
     * — [dispose] cancels [scope], and the session is disposed as soon as the
     * next meeting starts — so the host passes the application scope.
     */
    private val uploadScope: CoroutineScope = scope,
    /**
     * Ask the system to drain the upload queue (`BackfillJob.schedule`): the
     * backstop for the pass on [uploadScope], which the platform may freeze
     * once the foreground service has stopped and no screen is showing.
     */
    private val scheduleUploadJob: suspend () -> Unit = {},
    /**
     * The user resumed this meeting with [resume] — the voice keyboard's
     * handoff (`ime/MeetingDictationHandoff.onMeetingResumedByUser`), so it
     * lets go of a pause it no longer owns and stops a dictation that would
     * otherwise record on top of the meeting.
     *
     * Runs under the [PauseLatch] lock, atomically with the resume itself, so
     * no pause can slip in between the two. It must not block and must not
     * call back into this session.
     *
     * Returns null when nothing else holds the microphone, and the record
     * reopens at once; otherwise a [MicReopenGate] the resume waits on, off
     * the lock, before reopening it — see [reopenMic].
     */
    private val onResumedByUser: (PausableMeeting) -> MicReopenGate? = { null },
    /** How long the silence guard waits; shortened only by a debug build. */
    silenceTiming: SilenceTiming = SilenceTiming(),
) : LiveMeeting, PausableMeeting {
    private val mic = MicCapture(context)

    private val _state = MutableStateFlow<MeetingState>(MeetingState.Idle)
    override val state: StateFlow<MeetingState> = _state.asStateFlow()

    /** Pause and resume, numbered — see [PauseLatch] and [pauseForHandoff]. */
    private val pauseLatch = PauseLatch(_state)

    private val _segments = MutableStateFlow<List<TranscriptSegment>>(emptyList())
    override val segments: StateFlow<List<TranscriptSegment>> = _segments.asStateFlow()

    private val _issue = MutableStateFlow<TranscriptionIssue?>(null)
    override val issue: StateFlow<TranscriptionIssue?> = _issue.asStateFlow()

    private val _elapsedMs = MutableStateFlow(0L)
    override val elapsedMs: StateFlow<Long> = _elapsedMs.asStateFlow()

    private val _micSilenced = MutableStateFlow(false)
    override val micSilenced: StateFlow<Boolean> = _micSilenced.asStateFlow()

    /** Straight through from the microphone; the session adds nothing to it. */
    override val micRecovery: StateFlow<MicRecoveryState> get() = mic.micRecovery

    override val inputRoute: String? get() = mic.activeRoute

    private val _storageLow = MutableStateFlow(false)
    override val storageLow: StateFlow<Boolean> = _storageLow.asStateFlow()

    /** RMS of the last microphone chunk, 0..1 — drives the level meter. */
    override val level: StateFlow<Float> get() = mic.level

    /** Asks whether a meeting gone quiet is over, and ends it unanswered. */
    private val silenceGuard = SilenceGuard(now = SystemClock::elapsedRealtime, timing = silenceTiming)

    private val _silencePrompt = MutableStateFlow(false)
    override val silencePrompt: StateFlow<Boolean> = _silencePrompt.asStateFlow()

    /** Wall-clock start, carried into the recording's `createdAt`. */
    val startedAtMs: Long = System.currentTimeMillis()

    /**
     * The leg currently attached to [bridge], or null between legs. The
     * microphone never reads this — it only ever talks to the bridge — so this
     * is the session's handle for finishing or cancelling the socket.
     */
    @Volatile private var relay: SttRelayClient? = null

    /**
     * The microphone's only route to the relay, and what keeps the words spoken
     * while there is no socket. See [RelayAudioBridge]: it holds audio between
     * legs and hands the next leg its `timeOffsetMs`, so a reconnect costs a
     * pause in the live transcript rather than the sentences said during it.
     */
    private val bridge = RelayAudioBridge()
    private val bridgeSink = RelaySink { chunk -> bridge.send(chunk) }
    private var encoder: OggOpusEncoder? = null

    /**
     * The live transcript's finals on disk beside [encoder]'s file, so a
     * process that dies mid-meeting does not take the transcript with it
     * (#853). Created with the encoder; see [SegmentsSidecar].
     */
    @Volatile private var sidecar: SegmentsSidecar? = null
    private var captureJob: Job? = null

    /*
     * The relay-leg jobs below are written under the [PauseLatch] lock by
     * pause, resume and the redial paths, and read from the stop paths and
     * the relay's own collectors on other threads — hence volatile.
     */
    @Volatile private var eventsJob: Job? = null
    private var tickerJob: Job? = null
    @Volatile private var reconnectJob: Job? = null

    /** The leg [resume] is dialling; cancelled by [pause] and every ending. */
    @Volatile private var resumeDialJob: Job? = null

    /**
     * A user resume waiting for the voice keyboard to release its record
     * before reopening ours ([reopenMic]); cancelled by [pause] and every
     * ending, like [resumeDialJob].
     */
    @Volatile private var micReopenJob: Job? = null
    private var storageJob: Job? = null
    private var silenceJob: Job? = null
    private var micMonitor: AudioManager.AudioRecordingCallback? = null
    private var foregroundMonitor: Application.ActivityLifecycleCallbacks? = null

    /** Bumped for every relay connection this recording makes; each leg
     *  numbers its own segments from zero, so without a per-leg id prefix a
     *  reconnect would overwrite the opening of the meeting. */
    private var relayLeg = 0

    /** Consecutive-failure budget for redialling the relay. */
    private val reconnect = ReconnectPolicy()

    /** When there is too little room left to start, and when to stop and save. */
    private val storage = StorageHeadroom()

    /** What the ticker shows, on `elapsedRealtime`. Not the relay's offset:
     *  that comes from [bridge], which counts the audio actually captured. */
    @Volatile private var clock: RecordingClock = RecordingClock.Paused(0)

    /** A leg ended by [pause], still flushing its last utterance. */
    @Volatile private var parkedLeg: Job? = null

    @Volatile private var finishRequested = false

    /**
     * Guards the save: the user tapping Stop and the capture loop failing can
     * arrive at the same instant, and the encoder may only be finished once.
     * Whichever gets here first owns the outcome.
     */
    private val saveMutex = Mutex()
    private var saved = false

    /**
     * Committed runs and the tentative tail, keyed by segment id — the relay
     * re-emits a growing run under the same id, so this is an upsert, never an
     * append. Insertion order is transcript order.
     *
     * Every read and write holds the map's own monitor. Two collectors can
     * reach [upsert] at once — a leg parked by [pause] still flushing its tail
     * while the leg [resume] dialled delivers its first words, each on its own
     * `Dispatchers.IO` thread — and [finalSegments] reads it from the save path
     * meanwhile. An unsynchronized `LinkedHashMap` under that can lose a
     * segment or throw `ConcurrentModificationException` mid-iteration.
     */
    private val byId = LinkedHashMap<String, TranscriptSegment>()

    /** Begin capturing. Safe to call twice; the second call is a no-op. */
    fun start() {
        if (_state.value !is MeetingState.Idle) return
        _state.value = MeetingState.Connecting
        captureJob = scope.launch { runCapture() }
    }

    /**
     * The capture, with a floor under it. [capture] already maps the failures it
     * knows about; this catches everything else — a full disk, a device quirk, a
     * bug — and saves the recording rather than letting it reach the thread's
     * default handler.
     *
     * This catch-all used to be the most expensive line in the file: it deleted
     * the audio before reporting the failure, so any exception nobody had
     * thought of cost the user their meeting.
     */
    private suspend fun runCapture() {
        try {
            capture()
        } catch (e: CancellationException) {
            throw e // ordinary teardown (discard/dispose), not a failure
        } catch (t: Throwable) {
            Log.e(TAG, "meeting capture failed", t)
            interruptFromCapture(MeetingFailure.UNKNOWN, t.message)
        }
    }

    private suspend fun capture() {
        val token = auth.currentToken()
        if (token == null) {
            _state.value = MeetingState.Failed(MeetingFailure.NOT_SIGNED_IN)
            return
        }

        // Before the file, not after: refusing to start is a sentence the user
        // can act on, whereas a write that fails forty minutes in is a recording
        // that cannot even save itself. See [StorageHeadroom].
        val free = withContext(Dispatchers.IO) { freeBytesForRecording() }
        if (!storage.canStart(free)) {
            Log.w(TAG, "refusing to record: only $free bytes free")
            _state.value = MeetingState.Failed(MeetingFailure.STORAGE_FULL, "$free bytes free")
            return
        }

        val encoder = try {
            OggOpusEncoder.create(newAudioFile())
        } catch (e: OpusEncodeException) {
            _state.value = MeetingState.Failed(MeetingFailure.ENCODER_UNAVAILABLE, e.message)
            return
        }
        this.encoder = encoder
        sidecar = SegmentsSidecar(
            file = RecordingFiles.segmentsSidecarFor(encoder.file),
            scope = scope,
            snapshot = ::finalSegments,
            onFailure = { Log.w(TAG, "could not write the transcript sidecar", it) },
        )

        val client = newRelay(token, leg = 0, timeOffsetMs = 0)
        relay = client
        // Attached before the socket exists: the client queues what it is
        // handed until the upgrade lands, so the first leg needs nothing held.
        bridge.attach { client }
        // Collect before connecting: open() does not wait for the handshake, and
        // a rejected one arrives as an event rather than an exception.
        eventsJob = scope.launch { client.events.collect { onRelayEvent(client, 0, it) } }
        // `open()` rather than `connect()`: the socket does not have to be up
        // before the microphone does. Audio queued before the upgrade lands is
        // held and written in order, so the recording begins when the user
        // asked for it instead of one network round trip later.
        client.open()
        // The handshake is watched beside the capture, never waited on by it.
        scope.launch { awaitHandshake(client) }

        // stop() can win the race against everything above: the user tapped
        // Stop while we were still connecting. It has already cancelled the
        // (not yet existing) ticker and told the microphone to stay stopped, so
        // there is nothing left to start here — and it is waiting on this very
        // job before finishing the encoder we just published, which is what
        // turns the race into an ordinary dropped recording.
        if (finishRequested) return

        _state.value = MeetingState.Recording
        clock = RecordingClock.Running(SystemClock.elapsedRealtime())
        startTicker()
        startMicMonitor()
        startForegroundMonitor()
        startStorageWatch()
        startSilenceGuard()

        val pipeline = CapturePipeline(
            audio = { chunk -> encoder.append(chunk) },
            // Always the bridge, never a client: a reconnect swaps the leg
            // behind it, and while there is no leg the bridge holds the audio
            // for the next one instead of dropping it.
            relay = { bridgeSink },
        )

        try {
            mic.start().collect(pipeline::accept)
        } catch (e: MicCaptureException) {
            interruptFromCapture(micFailure(e), e.message)
        } catch (e: OpusEncodeException) {
            interruptFromCapture(MeetingFailure.ENCODER_UNAVAILABLE, e.message)
        }
    }

    /**
     * [leg] is the client that emitted [event], [legNumber] its number in this
     * recording. Segments land from any leg, so a parked leg's flushed tail is
     * kept; terminal events count only from the current one, or a parked leg
     * closing after a quick resume would tear down the new leg.
     */
    private fun onRelayEvent(leg: SttRelayClient, legNumber: Int, event: SttRelayEvent) {
        val current = leg === relay
        logTerminal(leg, legNumber, event, current)
        if (event !is SttRelayEvent.Segment && !current) return
        when (event) {
            is SttRelayEvent.Segment -> {
                upsert(event.segment)
                // The tail still being spoken counts as much as a final run:
                // either is somebody talking.
                if (event.segment.text.isNotBlank()) silenceGuard.onSpeech()
                // Throttled inside; the tentative tail is never persisted, so
                // only a final is worth a write.
                if (event.segment.isPersistedFinal()) sidecar?.changed()
                // Words arriving are the proof a reconnect worked, even when the
                // handshake outlived the wait in [scheduleReconnect] and so was
                // never counted there.
                if (_issue.value == TranscriptionIssue.RECONNECTING) _issue.value = null
            }
            // Out of quota is the one failure reconnecting cannot fix: the next
            // handshake is refused the same way, so this is the end of the live
            // transcript — and nothing is held for a leg that is never coming.
            is SttRelayEvent.QuotaExceeded -> {
                _issue.value = TranscriptionIssue.QUOTA_EXCEEDED
                bridge.discard()
                retireRelay()
            }
            // A dropped socket is a pause, not the end: [scheduleReconnect] says
            // "reconnecting" and only declares the transcript over when there is
            // genuinely no leg coming. Announcing every drop as "stopped", as
            // this used to, told the user the transcript had ended when it was
            // about to come back.
            // A handshake refused for the build itself (426, or a 403 that is
            // not a clock-skew refusal — see AppSignature) is refused the same
            // way on every redial: end the live transcript instead of
            // redialling forever. Any other error is a drop we come back from.
            is SttRelayEvent.Error -> if (event.isFatalHandshake) {
                _issue.value = TranscriptionIssue.STOPPED
                bridge.discard()
                retireRelay()
            } else {
                scheduleReconnect()
            }
            // A close after `end` is the normal end of the stream.
            is SttRelayEvent.Closed -> if (!finishRequested) scheduleReconnect()
        }
    }

    /**
     * Say who ended a leg and why. Until this the log said "relay dropped" and
     * nothing else, which could not tell the relay closing the socket from the
     * phone's network dropping it or the server idling it out (#838). The
     * session id is the relay's own, so a line here can be matched to the
     * server's log for the same stream.
     */
    private fun logTerminal(leg: SttRelayClient, legNumber: Int, event: SttRelayEvent, current: Boolean) {
        val who = "leg $legNumber (session ${leg.sessionId ?: "none"}${if (current) "" else ", not current"})"
        when (event) {
            is SttRelayEvent.Segment -> Unit
            is SttRelayEvent.Error ->
                Log.w(TAG, "relay $who error: ${event.message} (http ${event.httpStatus ?: "-"})")
            is SttRelayEvent.Closed ->
                Log.i(TAG, "relay $who closed: ${event.reason} (finishing=$finishRequested)")
            is SttRelayEvent.QuotaExceeded ->
                Log.w(TAG, "relay $who out of quota: ${event.message}")
        }
    }

    /**
     * Wait (bounded) for [leg]'s handshake and, when it completed, tell the
     * reconnect policy — for every leg: the first, a resume's and a
     * reconnect's. A ladder that only heard about reconnects kept climbing
     * across a first leg or a resumed one that had been up for an hour.
     *
     * `awaitOpen` resolves either way — a rejected upgrade arrives as an
     * event, not an exception — so `isTerminated` is what tells an open socket
     * from a refused one. The wait is bounded because a socket that never
     * resolves at all would otherwise keep this coroutine alive for the rest
     * of the meeting, and *that* case is not a success either: a leg nobody
     * ever answered has proved nothing.
     *
     * @return whether the handshake completed and the leg is still up.
     */
    private suspend fun awaitHandshake(leg: SttRelayClient): Boolean {
        val resolved = withTimeoutOrNull(HANDSHAKE_TIMEOUT_MS) { leg.awaitOpen(); true } ?: false
        if (!resolved || leg.isTerminated) return false
        // Only a handshake that actually completed starts the stability clock
        // (the ladder resets once the leg has stayed up a while).
        reconnect.recordSuccess()
        return true
    }

    private fun newRelay(token: String, leg: Int, timeOffsetMs: Long, hints: List<String> = hintTerms()) =
        SttRelayClient(meetingRelayOptions(token, leg, timeOffsetMs, hints))

    /**
     * Reopen the relay while the microphone keeps running.
     *
     * Nothing about the audio file depends on the socket, so a dropped relay
     * costs live transcript, not the recording. That is why this retries
     * quietly in the background instead of failing the meeting.
     *
     * It is NOT because the cloud transcribes the uploaded audio for us — an
     * earlier version of this comment said so and it was never true. Uploading a
     * recording stores it; nothing on the server side transcribes it again. What
     * repairs a transcript this loop failed to save is the client's own backfill
     * pass (`upload/TranscriptBackfiller`), which measures what came back
     * against the audio on disk and re-runs the whole file when it falls short.
     * Anything here that quietly gives up on the live transcript is therefore
     * spending that pass's budget, not deferring to a server that would have
     * done the work anyway.
     *
     * The schedule is [ReconnectPolicy]'s: capped exponential backoff with
     * jitter for the whole meeting, never a budget that runs out — see there
     * for why, and for why a handshake alone does not reset the ladder.
     *
     * The gap itself is no longer lost. Until the bridge landed, the dead
     * client kept receiving (and dropping) every chunk until the backoff ran
     * out, and the new leg was offset to "now", so the words spoken during a
     * blip never reached the relay at all (#284). Now the bridge holds them and
     * the next leg starts from the first held chunk.
     *
     * Under the [PauseLatch] lock, like pause and resume, so a pause cannot
     * land between retiring the leg and scheduling its replacement.
     */
    private fun scheduleReconnect() {
        pauseLatch.atomically(::scheduleReconnectLocked)
    }

    /** Under the [PauseLatch] lock; [epoch] is the pause epoch the redial belongs to. */
    private fun scheduleReconnectLocked(epoch: Long) {
        if (finishRequested || reconnectJob != null) return
        // Connecting too: offline at the tap, the first handshake can fail
        // before the session has flipped to Recording, and that must not cost
        // the whole meeting its live transcript.
        if (!isCapturing()) return

        // The leg that reported this is spent. From here the microphone's audio
        // waits in the bridge for the next one, instead of going to a client
        // that silently drops it.
        bridge.hold()
        retireRelay()

        // Never gives up: the ladder is capped (60 s, with jitter) instead of
        // budgeted, so a relay that is down for ten minutes of a three-hour
        // meeting costs ten minutes of live transcript, not the other 170.
        val backoff = reconnect.nextDelayMs()
        Log.i(TAG, "relay dropped; redialling in ${backoff}ms (failure ${reconnect.consecutiveFailures})")
        _issue.value = TranscriptionIssue.RECONNECTING
        reconnectJob = scope.launch { redial(backoff, epoch) }
    }

    private suspend fun redial(backoffMs: Long, epoch: Long) {
        delay(backoffMs)
        val self = currentCoroutineContext()[Job]
        // Only our own slot: a pause may have cleared it and a later drop filled it.
        pauseLatch.atomically<Unit> { if (reconnectJob === self) reconnectJob = null }
        if (finishRequested || !isCapturing()) return
        val token = auth.currentToken()
        if (token == null) {
            signedOut(epoch)
            return
        }
        val next = dialLeg(token, epoch) ?: return
        if (awaitHandshake(next)) _issue.value = null
    }

    /** The redial that [epoch]'s resume launched, after its token fetch. */
    private suspend fun dialAfterResume(epoch: Long) {
        if (finishRequested || _state.value != MeetingState.Recording) return
        val token = auth.currentToken()
        if (token == null) {
            signedOut(epoch)
            return
        }
        val next = dialLeg(token, epoch) ?: return
        awaitHandshake(next)
    }

    /** No token to dial with — unless a pause or resume since [epoch] made it moot. */
    private fun signedOut(epoch: Long) {
        pauseLatch.ifCurrent<Unit>(epoch) {
            bridge.discard()
            _issue.value = TranscriptionIssue.SIGNED_OUT
        }
    }

    /**
     * Attach the next leg to [bridge], listen to it and open it — only if no
     * pause or resume has applied since [epoch], the one the caller started
     * from before suspending for its token.
     *
     * The check and the install are one step under the [PauseLatch] lock: a
     * pause landing during the token fetch makes this a no-op, and one landing
     * after it finds the leg installed and parks it like any other. Nothing is
     * created before the check, so a stale dial has no client to close.
     */
    private fun dialLeg(token: String, epoch: Long): SttRelayClient? {
        // Read outside the lock: it is the dictionary, not the meeting.
        val hints = hintTerms()
        return pauseLatch.ifCurrent(epoch) {
            if (finishRequested || !isCapturing()) null else installLeg(token, hints)
        }
    }

    /** Under the [PauseLatch] lock. See [dialLeg]. */
    private fun installLeg(token: String, hints: List<String>): SttRelayClient? {
        relayLeg += 1
        val leg = relayLeg
        // The bridge decides the offset, because the bridge is what knows
        // where in the recording the audio it is holding was spoken. The
        // wall clock ("now") would file the gap's speech after the words
        // that followed it — and would drift from the file whenever the
        // microphone itself paused.
        val next = bridge.attach { offsetMs -> newRelay(token, leg, offsetMs, hints) } ?: return null
        relay = next
        eventsJob = scope.launch { next.events.collect { onRelayEvent(next, leg, it) } }
        // Never blocks: the socket connects on OkHttp's threads.
        next.open()
        return next
    }

    /**
     * Let go of the current leg: stop listening to it and close it. Called from
     * inside that leg's own event collector, which is fine — its terminal event
     * is the last thing it would have delivered anyway.
     */
    private fun retireRelay() {
        pauseLatch.atomically<Unit> {
            val events = eventsJob
            eventsJob = null
            val dying = relay
            relay = null
            events?.cancel()
            runCatching { dying?.cancel() }
        }
    }

    private fun isCapturing(): Boolean =
        _state.value.let { it is MeetingState.Recording || it is MeetingState.Connecting }

    /**
     * Watch for the platform silencing our microphone. See [LiveMeeting.micSilenced]
     * — on Android 10 and up an app only ever sees its own recordings here, so
     * "any silenced configuration" means ours.
     */
    private fun startMicMonitor() {
        if (finishRequested) return
        val audio = context.getSystemService(AudioManager::class.java) ?: return
        val edge = PlatformSilenceEdge()
        val callback = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
                val silenced = configs.any { it.isClientSilenced }
                _micSilenced.value = silenced
                // The banner was the whole response to this until now, and a
                // banner is not a recovery: the recording kept running and kept
                // writing zeroes for as long as the other app held the
                // microphone. Handing it to the capture turns the same signal
                // into an attempt to take the input back. See
                // [MicCapture.notePlatformSilenced].
                //
                // Only the *edges* go through, and only from a delivery that
                // lists a live recording. This callback also fires for our own
                // record starting and stopping — including every stop/start of
                // a rebuild — and forwarding those as "interruption ended" made
                // the capture rebuild itself in a loop for the whole meeting
                // (1.13). See [PlatformSilenceEdge].
                edge.observe(anyRecording = configs.isNotEmpty(), anySilenced = silenced)
                    ?.let(mic::notePlatformSilenced)
            }
        }
        // A Handler is required: this runs on Dispatchers.IO, which has no Looper.
        audio.registerAudioRecordingCallback(callback, Handler(Looper.getMainLooper()))
        micMonitor = callback
        // Same race as the ticker: a stop() that ran between the guard above and
        // this line found `micMonitor` still null and had nothing to
        // unregister, so unregister it here instead of leaking the callback.
        if (finishRequested) stopMicMonitor()
    }

    private fun stopMicMonitor() {
        val callback = micMonitor ?: return
        micMonitor = null
        _micSilenced.value = false
        context.getSystemService(AudioManager::class.java)
            ?.unregisterAudioRecordingCallback(callback)
    }

    /**
     * Tell the capture when Parley comes to the foreground.
     *
     * Not an audio signal at all, which is exactly why it matters: the platform
     * is markedly more willing to hand the microphone to a foreground app, so
     * this is the one moment that can turn a refusal into an acceptance. A
     * recovery that has spent its ladder is waiting for precisely this — see
     * [com.pathors.parley.kit.CaptureRecovery.Event.AppBecameActive] and iOS
     * `App/Parley/AudioCapture.swift:513-523`, which observes the same thing
     * through `didBecomeActiveNotification`.
     *
     * `registerActivityLifecycleCallbacks` rather than `ProcessLifecycleOwner`:
     * it needs no extra dependency, and "an activity resumed" is the fact we
     * want. Firing it more often than strictly necessary is free — the policy
     * answers it with `Wait` whenever the microphone is already ours.
     */
    private fun startForegroundMonitor() {
        if (finishRequested) return
        val application = context.applicationContext as? Application ?: return
        val callback = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) = mic.noteAppForegrounded()
            override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        }
        application.registerActivityLifecycleCallbacks(callback)
        foregroundMonitor = callback
        // Same race as the ticker and the mic monitor: a stop() between the
        // guard above and this line found the field still null.
        if (finishRequested) stopForegroundMonitor()
    }

    private fun stopForegroundMonitor() {
        val callback = foregroundMonitor ?: return
        foregroundMonitor = null
        (context.applicationContext as? Application)
            ?.unregisterActivityLifecycleCallbacks(callback)
    }

    /**
     * Watch the free space and stop *before* the disk fills.
     *
     * Stopping is the whole point, and so is the fact that it stops through
     * [stopInterrupted]: the recording so far is closed, queued and uploaded
     * exactly as a user-ended one would be. A recording that runs until a write
     * fails has lost the room it needed to save itself — closing the container,
     * writing the manifest and moving the file into the upload queue all want
     * disk. See [CaptureEnding] for why deleting is never the answer.
     *
     * The stop is launched as its own job rather than run here, because
     * [quiesce] cancels this one: winding down from inside the job being
     * cancelled would abandon the save half-done.
     */
    private fun startStorageWatch() {
        if (finishRequested) return
        val job = scope.launch {
            while (true) {
                delay(STORAGE_CHECK_MS)
                val free = withContext(Dispatchers.IO) { freeBytesForRecording() }
                when (storage.assess(free)) {
                    StorageHeadroom.Headroom.CRITICAL -> {
                        Log.w(TAG, "only $free bytes left; stopping and saving")
                        _storageLow.value = true
                        scope.launch {
                            stopInterrupted(MeetingFailure.STORAGE_FULL, "$free bytes free")
                        }
                        return@launch
                    }

                    StorageHeadroom.Headroom.LOW -> _storageLow.value = true
                    StorageHeadroom.Headroom.AMPLE -> _storageLow.value = false
                }
            }
        }
        storageJob = job
        if (finishRequested) job.cancel()
    }

    /**
     * Run the [SilenceGuard] for as long as the meeting records. It ticks on
     * the session's scope, which the foreground service keeps alive, so it
     * asks and ends whether or not a screen is showing.
     *
     * The end is launched as its own job, as [startStorageWatch]'s is:
     * [quiesce] cancels this one.
     */
    private fun startSilenceGuard() {
        if (finishRequested) return
        val job = scope.launch {
            launch { mic.level.collect(silenceGuard::onLevel) }
            while (true) {
                delay(SilenceGuard.TICK_MS)
                when (silenceGuard.tick(listening())) {
                    SilenceGuard.Step.PROMPT -> {
                        Log.i(TAG, "nothing heard for a while; asking whether the meeting is over")
                        _silencePrompt.value = true
                    }

                    SilenceGuard.Step.DISMISS -> {
                        Log.i(TAG, "silence prompt withdrawn")
                        _silencePrompt.value = false
                    }

                    SilenceGuard.Step.END -> {
                        val trim = silenceGuard.trimsAfterLastWords
                        scope.launch { stopForSilence(trim) }
                        return@launch
                    }

                    SilenceGuard.Step.NONE -> Unit
                }
            }
        }
        silenceJob = job
        if (finishRequested) job.cancel()
    }

    /** What the guard can go by right now — see [SilenceGuard.Listening]. */
    private fun listening(): SilenceGuard.Listening {
        val issue = _issue.value
        return when {
            _state.value == MeetingState.Paused -> SilenceGuard.Listening.PAUSED
            _state.value != MeetingState.Recording -> SilenceGuard.Listening.LINK_DOWN
            issue == TranscriptionIssue.RECONNECTING -> SilenceGuard.Listening.LINK_DOWN
            // Out of quota, refused or signed out: no transcript is coming, so
            // the microphone's level is the only witness left.
            issue != null -> SilenceGuard.Listening.AUDIO
            else -> SilenceGuard.Listening.TRANSCRIPT
        }
    }

    /**
     * The prompt's "Keep recording": the meeting is still on, and the guard
     * starts counting again from now.
     */
    fun keepRecording() {
        if (silenceGuard.keepRecording()) Log.i(TAG, "silence prompt answered: still in the meeting")
        _silencePrompt.value = false
    }

    private fun upsert(segment: TranscriptSegment) {
        synchronized(byId) {
            if (segment.text.isEmpty()) {
                // An empty tail clears the tentative row.
                byId.remove(segment.id) ?: return
            } else {
                byId[segment.id] = segment
            }
            // Published under the lock, not after it: two legs publishing
            // snapshots taken in one order and assigned in the other would
            // leave the screen on the older one until the next segment. The
            // assignment is a non-suspending O(1) write that never runs a
            // collector inline, so holding the lock for it costs nothing.
            _segments.value = byId.values.toList()
        }
    }

    private fun startTicker() {
        if (finishRequested) return
        val job = scope.launch {
            while (true) {
                publishElapsed()
                delay(TICK_MS)
            }
        }
        tickerJob = job
        // stop() cancels `tickerJob`; if it read it while it was still null we
        // have just started a loop nobody will ever stop. Cheaper to re-check
        // than to give the session a lock.
        if (finishRequested) job.cancel()
    }

    private fun publishElapsed() {
        _elapsedMs.value = clock.elapsedAt(SystemClock.elapsedRealtime())
    }

    /**
     * Pause the recording: release the microphone, freeze the timer and end the
     * relay leg. A no-op unless recording.
     *
     * No keepalive while paused. The relay meters bytes, so silence would bill
     * the pause, and the server-side STT idles out anyway. [SttRelayClient.finish]
     * flushes the last utterance, so what was said before the pause is
     * transcribed right away; [resume] dials a fresh leg.
     *
     * Segment times stay positions in the saved audio: the file holds no paused
     * audio, and [bridge] counts only chunks it was handed, so both skip the
     * pause the same way and playback sync holds. The wall-clock gap is not
     * represented.
     *
     * @return whether it paused.
     */
    fun pause(): Boolean = pauseNumbered() != null

    /**
     * [pause] on behalf of the voice keyboard, which needs to know *which*
     * pause it caused so it can later resume only that one. See [PauseLatch].
     */
    override fun pauseForHandoff(): Long? = pauseNumbered()

    override fun resumeIfStill(epoch: Long): Boolean =
        pauseLatch.toggle(PauseToggle.RESUME, expectedEpoch = epoch) { applied -> applyResume(applied) } != null

    override suspend fun awaitMicReleased(timeoutMs: Long): Boolean =
        withTimeoutOrNull(timeoutMs) { mic.released.first { it } } != null

    private fun pauseNumbered(): Long? {
        val epoch = pauseLatch.toggle(PauseToggle.PAUSE) { applyPause() } ?: return null
        // A pause is a natural moment to be current on disk: nothing new
        // arrives until resume() except the parked leg's tail. Outside the
        // lock — it schedules a write.
        sidecar?.flush()
        return epoch
    }

    /**
     * The pause's side effects, under the [PauseLatch] lock together with the
     * state change, so a resume on another thread can never interleave with
     * them. Nothing here blocks: the microphone is only *asked* to let go, and
     * the leg's flush runs on [scope].
     */
    private fun applyPause() {
        clock = clock.paused(SystemClock.elapsedRealtime())
        publishElapsed()
        mic.pause()
        // Pausing is an answer: whoever paused is here.
        silenceGuard.reset()
        _silencePrompt.value = false
        cancelRedials()
        _issue.compareAndSet(TranscriptionIssue.RECONNECTING, null)
        // Chunks still in flight are counted by the bridge but reach no leg.
        // They still reach the file, so file and relay clocks stay aligned.
        bridge.discard()
        parkLeg()
    }

    /** Under the [PauseLatch] lock: detach the current leg and let it flush its tail. */
    private fun parkLeg() {
        val client = relay
        val events = eventsJob
        relay = null
        eventsJob = null
        if (client == null) {
            events?.cancel()
            return
        }
        parkedLeg = scope.launch {
            try {
                runCatching { client.finish() }
                withTimeoutOrNull(TAIL_TIMEOUT_MS) { events?.join() }
            } finally {
                client.cancel()
                events?.cancel()
            }
        }
    }

    /**
     * Stop every pending redial — the reconnect ladder's and the one a resume
     * launched — and a resume's deferred microphone reopen.
     */
    private fun cancelRedials() {
        reconnectJob?.cancel()
        reconnectJob = null
        resumeDialJob?.cancel()
        resumeDialJob = null
        micReopenJob?.cancel()
        micReopenJob = null
    }

    /**
     * Continue a paused recording on the same file. Redials the relay unless the
     * live transcript already ended for good (quota, signed out), in which case
     * the backfill pass repairs it after upload.
     *
     * This is the user's resume, so [onResumedByUser] hears about it — in the
     * same atomic step.
     *
     * @return whether it resumed.
     */
    fun resume(): Boolean =
        pauseLatch.toggle(PauseToggle.RESUME) { epoch ->
            // First, so a dictation still capturing is already told to stop
            // and its release can gate our record reopening.
            val micGate = onResumedByUser(this)
            applyResume(epoch, micGate)
        } != null

    /**
     * The resume's side effects, under the [PauseLatch] lock — see
     * [applyPause]. The redial is launched, not run: it suspends for a token,
     * and [dialLeg] re-checks [epoch] before it installs the leg.
     */
    private fun applyResume(epoch: Long, micGate: MicReopenGate? = null) {
        clock = clock.resumed(SystemClock.elapsedRealtime())
        if (_issue.value?.isTerminal == true) {
            reopenMic(epoch, micGate)
            return
        }
        // Hold before the mic reopens, so the words said while the leg dials
        // reach it instead of the bridge dropping them.
        bridge.hold()
        reopenMic(epoch, micGate)
        resumeDialJob?.cancel()
        resumeDialJob = scope.launch { dialAfterResume(epoch) }
    }

    /**
     * Under the [PauseLatch] lock. Reopen the microphone — at once when there
     * is no [gate], as always. With one (the user resumed over a dictation
     * that was still capturing), wait for it on [scope], off every lock, and
     * reopen only if no pause, resume or ending has happened since [epoch]:
     * opening our record while the dictation's reader thread still holds its
     * own is the collision the handoff exists to avoid.
     */
    private fun reopenMic(epoch: Long, gate: MicReopenGate?) {
        micReopenJob?.cancel()
        micReopenJob = null
        if (gate == null) {
            mic.resume()
            return
        }
        micReopenJob = scope.launch {
            gate()
            pauseLatch.ifCurrent<Unit>(epoch) {
                if (finishRequested) return@ifCurrent null
                mic.resume()
            }
        }
    }

    /**
     * Stop recording, finish the transcript, then save and upload.
     *
     * Runs to completion in the caller's coroutine (the application scope — see
     * [MeetingService]), so the state flow keeps reporting progress even after
     * the service has stopped itself.
     */
    suspend fun stop() {
        if (!beginFinishing()) return
        quiesce()
        withTimeoutOrNull(CAPTURE_JOIN_TIMEOUT_MS) { captureJob?.join() }
        // Whatever the bridge still holds belongs to no leg now; the finalize
        // below drains what actually reached the relay.
        bridge.discard()
        closeRelay()
        save(interruptedBy = null, detail = null)
    }

    /**
     * Save and stop because something *else* ended the recording.
     *
     * Same path as [stop] in every respect that touches the file — the container
     * is closed, the transcript is finalised, the recording goes to the upload
     * queue — and different only in what the terminal state says afterwards.
     * That sameness is the fix: the microphone being taken, the encoder dying or
     * the foreground service being destroyed used to route to a teardown that
     * deleted the .ogg, so an interruption at minute forty cost all forty.
     *
     * Mirrors iOS, where losing the microphone sets a flag and takes the
     * ordinary stop path (`MeetingRecorder.handle(_:)`).
     *
     * @param reason what ended it, for the log and for the UI when there turns
     *   out to be nothing worth saving.
     */
    suspend fun stopInterrupted(reason: MeetingFailure, detail: String? = null) {
        if (!beginFinishing()) return
        Log.w(TAG, "meeting interrupted ($reason): $detail — saving what was recorded")
        quiesce()
        withTimeoutOrNull(CAPTURE_JOIN_TIMEOUT_MS) { captureJob?.join() }
        bridge.discard()
        closeRelay()
        save(interruptedBy = reason, detail = detail)
    }

    /**
     * Save and stop because the [SilenceGuard] asked whether the meeting was
     * over and nobody answered.
     *
     * The ordinary stop in every respect but two: the terminal state says why
     * it ended, and when [trimAfterLastWords] the recording is cut a little
     * after the last transcribed words instead of carrying the empty room that
     * followed them.
     */
    private suspend fun stopForSilence(trimAfterLastWords: Boolean) {
        if (!beginFinishing()) return
        Log.i(TAG, "meeting ended by the silence guard (trim=$trimAfterLastWords)")
        quiesce()
        withTimeoutOrNull(CAPTURE_JOIN_TIMEOUT_MS) { captureJob?.join() }
        bridge.discard()
        closeRelay()
        save(interruptedBy = MeetingFailure.SILENCE, detail = null, trimAfterLastWords = trimAfterLastWords)
    }

    /**
     * [stopInterrupted] for a failure raised *by the capture coroutine itself*.
     *
     * Identical except that it must not wait for the capture job: it is running
     * on it, and a job cannot join itself.
     */
    private suspend fun interruptFromCapture(reason: MeetingFailure, detail: String?) {
        if (!beginFinishing()) return
        Log.w(TAG, "capture ended early ($reason): $detail — saving what was recorded")
        quiesce()
        bridge.discard()
        closeRelay()
        save(interruptedBy = reason, detail = detail)
    }

    /**
     * Claim the wind-down. False when there is nothing live to wind down, either
     * because the recording never started or because somebody else got here
     * first.
     */
    private fun beginFinishing(): Boolean {
        while (true) {
            val current = _state.value
            if (!current.isInProgress) return false
            // Compare-and-set rather than a plain write: the user tapping Stop
            // and the capture loop throwing are genuinely concurrent, and
            // exactly one of them may own the wind-down.
            if (_state.compareAndSet(current, MeetingState.Finishing)) {
                finishRequested = true
                return true
            }
        }
    }

    /**
     * Everything that is not the audio file: the ticker, the reconnects, the
     * silenced-mic monitor and the microphone itself. Deliberately touches
     * neither the encoder nor the capture job — releasing the microphone is not
     * the same act as throwing the recording away. See [CaptureEnding].
     */
    private fun quiesce() {
        // Nothing is going to reconnect now, and "reconnecting" on a stopped
        // meeting would be a promise nobody keeps. A terminal issue stays: it
        // explains why the transcript on screen is short.
        _issue.compareAndSet(TranscriptionIssue.RECONNECTING, null)
        tickerJob?.cancel()
        // Under the latch, so a resume racing the stop cannot launch a redial
        // after this has cancelled the last one.
        pauseLatch.atomically<Unit> { cancelRedials() }
        storageJob?.cancel()
        storageJob = null
        silenceJob?.cancel()
        silenceJob = null
        _silencePrompt.value = false
        runCatching { stopMicMonitor() }
        runCatching { stopForegroundMonitor() }
        runCatching { mic.stop() }
    }

    /** Finalize the transcript and let the relay flush its tail, then hang up. */
    private suspend fun closeRelay() {
        // A stop from Paused still saves the sentences the parked leg flushes.
        withTimeoutOrNull(TAIL_TIMEOUT_MS) { parkedLeg?.join() }
        relay?.let { client ->
            runCatching { client.finish() }
            // The relay keeps the socket open to flush the last utterance; the
            // events flow completes when it closes. Don't wait forever for it.
            withTimeoutOrNull(TAIL_TIMEOUT_MS) { eventsJob?.join() }
            client.cancel()
        }
        eventsJob?.cancel()
    }

    /**
     * Close the container, hand the file to the upload queue, publish the
     * outcome. Runs at most once per session.
     */
    private suspend fun save(
        interruptedBy: MeetingFailure?,
        detail: String?,
        trimAfterLastWords: Boolean = false,
    ) =
        saveMutex.withLock {
            if (saved) return@withLock
            saved = true

            // The relay has flushed its tail by now: put the finished
            // transcript on disk before anything below can be killed halfway.
            val sidecar = this.sidecar
            sidecar?.let { withContext(Dispatchers.IO) { it.writeNow() } }

            // stop() can win the race against capture() reaching the encoder, so
            // there may be nothing to finish.
            val encoder = this.encoder
            val audio = encoder?.let { withContext(Dispatchers.IO) { finishEncoder(it) } }
            if (encoder == null || audio == null) {
                sidecar?.let { withContext(Dispatchers.IO) { it.delete() } }
                // The meeting the name and folder were for is over: the next
                // one must not be saved under them.
                onChoicesSaved()
                _state.value = MeetingState.Failed(
                    interruptedBy ?: MeetingFailure.ENCODER_UNAVAILABLE,
                    detail,
                )
                return@withLock
            }

            _state.value = MeetingState.Uploading
            val durationMs = savedDurationMs(audio, encoder.durationMs, trimAfterLastWords)
            val chosen = choices()
            val id = try {
                uploader.enqueue(
                    EnqueueRequest(
                        audio = audio,
                        title = chosen.typedTitle ?: title,
                        durationMs = durationMs.toDouble(),
                        segments = finalSegments(),
                        startedAtMs = startedAtMs,
                        source = RecordingSource.LIVE,
                        // Null leaves it to the default save location.
                        destination = chosen.folder?.destination,
                        namedByUser = chosen.named,
                        filedByUser = chosen.filed,
                        // A draft's context, when it was started from one.
                        meetingContext = chosen.meetingContext,
                        // The draft's agenda as ticked during the meeting.
                        agenda = chosen.agenda,
                    )
                )
            } catch (e: Throwable) {
                // The sidecar stays: the audio is still in the recordings
                // directory, and the next launch adopts it with this transcript.
                onChoicesSaved()
                _state.value = MeetingState.Failed(MeetingFailure.UPLOAD_FAILED, e.message)
                return@withLock
            }
            // In the queue with its transcript (or dropped as too short).
            sidecar?.let { withContext(Dispatchers.IO) { it.delete() } }
            // Saved under them (or dropped as too short): the next meeting
            // starts unnamed and unfiled.
            onChoicesSaved()

            // The recording is durable from here on: manifest and audio are in
            // the queue. The drain that pushes it runs on [uploadScope] and is
            // waited for only briefly — a multi-hour recording on a slow network
            // can take minutes, and the session sitting in Uploading for all of
            // them kept the next meeting from starting. A short meeting on a
            // good network still lands inside the wait and opens its result
            // page; anything longer settles as saved, uploading in the
            // background, and the pass reports to the library instead (it
            // observes [MeetingUploader.activity]). The system job is the
            // backstop: it keeps the process from being frozen while the pass
            // runs after the service has stopped, and finishes the upload if
            // the process dies first. Both drain through the uploader's mutex,
            // so they never push the same recording at once.
            val pass = id?.let { uploadScope.async { drainQuietly() } }
            if (pass != null) runCatching { scheduleUploadJob() }
                .onFailure { Log.w(TAG, "could not schedule the upload job", it) }
            val landed = pass == null ||
                withTimeoutOrNull(UPLOAD_SETTLE_GRACE_MS) { pass.join() } != null ||
                pass.isCompleted
            val result = if (pass != null && landed && !pass.isCancelled) pass.await() else null
            // Whether *this* recording reached the cloud — not whether the
            // queue happens to be empty. A refusal used to delete the recording
            // and leave the queue empty, which read here as "synced".
            val outcome = UploadOutcome.of(id, result)
            val sharedTo = id?.let { result?.shared?.get(it) }
            val terminal = terminalStateFor(
                recordingId = id,
                pendingUpload = outcome.pending,
                interruptedBy = interruptedBy,
                detail = detail,
                // A 402 keeps the recording queued (MeetingUploader.dispositionOf);
                // the screen must say it waits for the quota, not the network.
                waitingForQuota = result?.quotaExhausted == true,
                sharedToOrgName = sharedTo?.let { resolveOrgName(it) },
                health = CaptureHealth(
                    micRecoveries = mic.recoveries,
                    audioRoute = mic.activeRoute,
                ),
            )
            val settled = withUploadingInBackground(
                withUploadRefused(terminal, outcome.refused),
                uploading = !landed,
            )
            _state.value = withChoices(settled, chosen)
        }

    /** One upload pass, or null when it threw; never throws but for cancellation. */
    private suspend fun drainQuietly(): DrainResult? = try {
        uploader.drain()
    } catch (e: CancellationException) {
        throw e
    } catch (t: Throwable) {
        Log.w(TAG, "upload pass after the meeting failed", t)
        null
    }

    /**
     * The organization's name for the "shared to" status, or null. Bounded,
     * because this sits between the upload landing and the screen saying so; a
     * slow `GET /orgs/mine` costs the name, never the outcome.
     */
    private suspend fun resolveOrgName(orgId: String): String? = try {
        withTimeoutOrNull(ORG_NAME_TIMEOUT_MS) { orgName(orgId) }
    } catch (e: CancellationException) {
        throw e
    } catch (t: Throwable) {
        Log.w(TAG, "could not name org $orgId", t)
        null
    }

    /**
     * Close the Ogg container, and keep the bytes even when closing fails.
     *
     * Ogg is a streaming container and [OggOpusEncoder] writes its pages by
     * hand, so every page already on disk is complete, checksummed and decodes
     * on its own: a stream that could not be closed cleanly is a recording that
     * ends a fraction early, not a write-off. (That was the intent before the
     * container was hand-written too, but `MediaMuxer` finalises the file in
     * `stop()`, so until then this comment described something the code could
     * not actually deliver.) Since the likeliest reason `finish()`
     * throws is the disk filling up mid-meeting — precisely when the user has
     * the most to lose — "no clean close" must not mean "no recording".
     * [OggOpusEncoder.finish] deletes only a file it wrote nothing into.
     *
     * @return the file to upload, or null when there is genuinely nothing there.
     */
    private fun finishEncoder(encoder: OggOpusEncoder): File? = try {
        encoder.finish()
    } catch (e: CancellationException) {
        throw e
    } catch (t: Throwable) {
        Log.e(TAG, "could not finalise ${encoder.file.name}; keeping what is on disk", t)
        encoder.file.takeIf { it.isFile && it.length() > 0L }
    }

    /** The recording's duration as saved: as recorded, or after [trimToLastWords] when [trim]. */
    private suspend fun savedDurationMs(audio: File, recordedMs: Long, trim: Boolean): Long =
        if (trim) withContext(Dispatchers.IO) { trimToLastWords(audio, recordedMs) } else recordedMs

    /**
     * Cut [audio] a little after the last transcribed words, for a meeting the
     * silence guard ended — see [SilenceGuard.keepMs] for where, and for the
     * meetings it leaves whole. Any trouble leaves the recording as it was: a
     * file that is too long is still the meeting.
     *
     * @return the recording's duration afterwards.
     */
    private fun trimToLastWords(audio: File, durationMs: Long): Long {
        val keepMs = SilenceGuard.keepMs(finalSegments(), durationMs) ?: return durationMs
        return try {
            val kept = OggTrim.truncate(audio, keepMs) ?: return durationMs
            Log.i(TAG, "silence guard kept ${kept}ms of ${durationMs}ms")
            kept
        } catch (t: Throwable) {
            Log.w(TAG, "could not trim ${audio.name}; keeping all of it", t)
            durationMs
        }
    }

    /**
     * Throw the recording away: stop the microphone, drop the relay without
     * draining it, and delete the audio.
     *
     * The only path in the session that deletes anything, and it exists so that
     * every *other* path can safely not. Mirrors iOS `MeetingRecorder.discard()`.
     */
    fun discard() {
        // Through the same claim as every other ending, so it cannot overwrite a
        // recording that has already been saved.
        if (!beginFinishing()) return
        release(CaptureEnding.DISCARDED)
        runCatching { sidecar?.delete() }
        synchronized(byId) {
            byId.clear()
            _segments.value = emptyList()
        }
        _issue.value = null
        _state.value = MeetingState.Finished(null, pendingUpload = false, dropped = true)
    }

    /**
     * Release everything this session still holds, without touching the audio.
     *
     * Called once the UI has acknowledged a terminal state, by which point the
     * recording is either in the upload queue or was never worth keeping — so
     * there is nothing here to decide and nothing to delete.
     */
    fun dispose() {
        release(CaptureEnding.RELEASED)
        scope.coroutineContext[Job]?.cancel()
    }

    /**
     * Wind the machinery down. [ending] decides the one thing that cannot be
     * undone; see [CaptureEnding] for the table and for why it is so lopsided.
     */
    private fun release(ending: CaptureEnding) {
        quiesce()
        bridge.discard()
        parkedLeg?.cancel()
        eventsJob?.cancel()
        runCatching { relay?.cancel() }
        if (ending.deletesAudio) {
            // Before the encoder: the capture loop is the only thing that calls
            // `encoder.append`, and a chunk that arrives after `encoder.cancel()`
            // throws. `cancel()` does not wait, so the ordering is a strong hint
            // rather than a guarantee — the catch-all in [runCapture] is what
            // makes the remaining window harmless.
            captureJob?.cancel()
            runCatching { encoder?.cancel() }
        }
    }

    /** A final run, not the tentative tail — what the cloud persists. */
    private fun TranscriptSegment.isPersistedFinal(): Boolean =
        isFinal && !id.endsWith(MeetingUploader.TAIL_SUFFIX)

    /** Finals only, tentative tail dropped — what the cloud persists. */
    private fun finalSegments(): List<TranscriptSegmentDto> =
        synchronized(byId) { byId.values.toList() }
            .filter { it.isPersistedFinal() }
            .map {
                TranscriptSegmentDto(
                    id = it.id,
                    source = it.source,
                    speaker = it.speaker,
                    text = it.text,
                    isFinal = true,
                    startMs = it.startMs,
                    endMs = it.endMs,
                )
            }

    /**
     * The Ogg file this capture writes, under `filesDir` — see [RecordingFiles]
     * for why the only copy of a meeting must not live in a cache directory.
     */
    private fun newAudioFile(): File = RecordingFiles.newLiveFile(context, startedAtMs)

    /**
     * Free space where the recording is being written, or [Long.MAX_VALUE] when
     * the platform will not say.
     *
     * Fail-open on purpose: a `StatFs` that throws is not a reason to refuse a
     * meeting. The check exists to catch the phone that is *obviously* full, and
     * an unknown answer is not that.
     */
    private fun freeBytesForRecording(): Long = runCatching {
        StatFs(RecordingFiles.directory(context).absolutePath).availableBytes
    }.getOrDefault(Long.MAX_VALUE)

    private fun micFailure(e: MicCaptureException): MeetingFailure = when (e) {
        is MicCaptureException.PermissionDenied -> MeetingFailure.MIC_PERMISSION
        is MicCaptureException.DeviceUnavailable -> MeetingFailure.MIC_UNAVAILABLE
        is MicCaptureException.UnsupportedConfiguration -> MeetingFailure.MIC_UNAVAILABLE
        is MicCaptureException.ReadFailed -> MeetingFailure.MIC_UNAVAILABLE
    }

    private companion object {
        const val TICK_MS = 200L

        /**
         * How often to ask how much room is left. Six seconds is far more often
         * than it needs to be at 3 kB/s — the point is to notice a *different*
         * app filling the disk during our meeting, which can happen at any
         * speed, and a `StatFs` call is a few microseconds.
         */
        const val STORAGE_CHECK_MS = 6_000L

        /** How long to wait for the relay's flushed tail before giving up on it. */
        const val TAIL_TIMEOUT_MS = 8_000L
        const val CAPTURE_JOIN_TIMEOUT_MS = 5_000L

        /** Ceiling on waiting for a reconnect's handshake to resolve; the
         *  client's own connect timeout is shorter, so this is a backstop. */
        const val HANDSHAKE_TIMEOUT_MS = 20_000L

        /** How long the finished status waits for the shared-to org's name. */
        const val ORG_NAME_TIMEOUT_MS = 5_000L

        /**
         * How long the save waits for the upload pass before settling as
         * "uploading in the background". Long enough for a short meeting on a
         * working network to land and open its result page; short enough that
         * the next meeting is never held up by the last one's upload.
         */
        const val UPLOAD_SETTLE_GRACE_MS = 5_000L
    }
}

/**
 * The options one leg of a live meeting's relay opens with.
 *
 * The personal dictionary biases a meeting's recognition too, as on iOS
 * (`MeetingRecorder.makeRelay`) and the desktop (`src/lib/meeting/start.ts`):
 * a name someone added is a name people say in meetings. Every leg numbers its
 * own segments from zero, so a reconnected leg gets its own id prefix — without
 * it a reconnect would overwrite the opening of the meeting.
 */
internal fun meetingRelayOptions(
    token: String,
    leg: Int,
    timeOffsetMs: Long,
    hintTerms: List<String>,
): SttRelayClient.Options =
    SttRelayClient.Options(
        bearerToken = token,
        feature = SttRelayClient.Feature.MEETING,
        idPrefix = if (leg == 0) null else "${SttRelayClient.SOURCE}@$leg",
        timeOffsetMs = timeOffsetMs,
        hintTerms = hintTerms,
    )
