import Foundation
import ParleyKit
import os
import SwiftUI

/// One live meeting, from the tap on Start to the recording landing in the
/// cloud. The Android counterpart is `meeting/MeetingSession.kt`, and this is
/// deliberately the same shape.
///
/// ## Why this is an object and not a handful of `@State`
///
/// The record button used to drive `start()` straight from the view, holding
/// the capture, the relay, and the uploader in `@State`, and flipping
/// `isRecording` only once everything was up. Between the tap and that flip sat
/// a WebSocket handshake — on a cold cellular radio, seconds — during which the
/// button still read "Start recording" and still did what it said. A second tap
/// in that window ran `start()` again: two `AVAudioEngine`s tapping the mic,
/// **two relay sockets transcribing the same room** into one transcript, and
/// two uploaders, of which only the last was still referenced. That is the
/// duplicated-transcript bug, and no amount of care inside `start()` fixes it
/// while "am I recording?" is a variable set at the end.
///
/// So the state machine is the type. `phase` moves to `.starting`
/// *synchronously* on the tap, every entry point is guarded by it, and the
/// button reads it rather than a success flag.
///
/// ## What is allowed to fail
///
/// Only the microphone is load-bearing. The relay is not: if it never connects,
/// or dies mid-meeting, the audio file keeps being written and is uploaded at
/// the end. `MeetingUploader` then measures the transcript against the audio
/// (`TranscriptCoverage`) and, when it comes up short, transcribes the whole
/// recording again from the file. So a relay failure is a line of status text
/// and a reconnect, never the end of a recording — and never a transcript with
/// a hole in it either.
///
/// That last step used to be missing, and the status copy promised it anyway:
/// a meeting whose relay died quietly at minute five uploaded 49 minutes of
/// audio with five minutes of transcript, and nothing ever went back for the
/// rest. If the sentence above is ever true only in this comment again, that
/// is the bug.
@MainActor
final class MeetingRecorder: ObservableObject {

    enum Phase: Equatable {
        case idle
        /// Microphone opening and relay connecting. Already recording as far as
        /// the user is concerned, and already un-startable.
        case starting
        case recording
        /// The person paused. The microphone stays open and the socket stays
        /// up, but nothing reaches the file or the relay: see `pause()`.
        case paused
        /// Draining the relay's last utterance.
        case finishing
        case uploading
    }

    @Published private(set) var phase: Phase = .idle {
        didSet {
            Self.holdsTheMicrophone = Self.holdsMic(phase)
            syncSilenceGuard()
        }
    }

    /// Whether *any* meeting anywhere in the app currently has the microphone.
    ///
    /// A static because the recorder is a `@StateObject` inside `LiveView`, and
    /// the thing that needs the answer is on another tab: `PlaybackController`
    /// refuses to start while a recording is running, and there is no path from
    /// a pushed detail screen to the live screen's object. Derived from `phase`
    /// rather than set by hand at each of the twelve transitions, so it cannot
    /// drift from the state machine it describes.
    ///
    /// `.uploading` is excluded on purpose: the microphone is already closed by
    /// then and a person who has stopped recording should be able to play
    /// something back while the upload finishes.
    private(set) static var holdsTheMicrophone = false

    private static func holdsMic(_ phase: Phase) -> Bool {
        switch phase {
        case .starting, .recording, .paused, .finishing: return true
        case .idle, .uploading: return false
        }
    }

    @Published private(set) var segments: [TranscriptSegment] = []
    @Published private(set) var micLevel: Float = 0
    /// Bumped once per audio chunk. `micLevel` alone cannot drive a scrolling
    /// waveform: two silent chunks publish the same value and `onChange` never
    /// fires, so the field would stop moving exactly when it should show silence.
    @Published private(set) var micSample: Int = 0
    #if DEBUG
        private var demoLevelTimer: Timer?
    #endif
    /// How long this meeting has been recording, for the live screen's timer.
    /// Started on the tap rather than when the microphone finally opens — the
    /// timer and the record control have to agree about when the recording
    /// began, and the control flips on the tap (see the type doc). Nil between
    /// meetings.
    ///
    /// Dates rather than a ticking count: the view hands `timerAnchor` to
    /// `Text(_:style:.timer)` and the system redraws the digits, so nothing here
    /// publishes once a second. It changes on pause and resume only.
    @Published private(set) var clock: RecordingClock?
    /// One line under the transcript. `nil` when there is nothing to say.
    @Published private(set) var status: String?
    /// The microphone could not be recovered. The view watches this and ends
    /// the meeting, which is what gets the audio captured so far onto disk and
    /// into the cloud instead of leaving a dead recording on screen.
    @Published private(set) var lostMicrophone = false
    /// The system holds the microphone — a call, Siri, an alarm, another app
    /// recording — and the meeting is waiting to take it back. The clock is
    /// stopped and nothing is being written, exactly as in a pause, but this
    /// one undoes itself: see `MeetingHold`.
    @Published private(set) var heldBySystem = false {
        didSet { syncSilenceGuard() }
    }
    /// The last start was refused because the microphone permission is off.
    /// Its own flag rather than a reading of `status`: the view needs to put
    /// the way to Settings under the sentence, and asking again cannot — once
    /// someone has said no, iOS never shows the prompt a second time, so a
    /// record button pressed again fails exactly the same way. Cleared by the
    /// next start that gets the grant, or by `recheckMicrophonePermission()`
    /// when the user comes back from Settings having turned it on.
    @Published private(set) var micDenied = false
    /// How the live transcript is doing, separately from `status`, so the view
    /// can draw "reconnecting" as the temporary state it is instead of styling
    /// it like the sentence that says the transcript is over.
    @Published private(set) var transcription: TranscriptionHealth = .idle {
        didSet { syncSilenceGuard() }
    }
    /// The silence guard's question, while it is up: nobody has spoken for a
    /// quarter of an hour, and the meeting ends itself unless someone says it
    /// is still going. See `SilenceGuard`.
    @Published private(set) var silencePrompt: SilencePrompt?

    struct SilencePrompt: Equatable {
        /// When the meeting ends itself if nobody answers. Nil while the
        /// guard's clock is stopped (a call holding the microphone): the
        /// question stays up, with no countdown to be wrong about.
        let endsAt: Date?
    }
    /// The recording that has landed in the cloud, and what it landed as. Nil
    /// until an upload settles, and nil again the moment the next meeting
    /// starts.
    ///
    /// This is the beat the record screen hands the meeting to its result
    /// page on (`TabRouter.openEndedMeeting`), and so the beat the filing
    /// suggestion hangs off, rather than the microphone stopping: opening a
    /// recording, renaming or re-filing it are all things the server has to
    /// already hold it for. Cleared by `clearEndedMeeting` once handed over.
    /// See `FilingSuggestionModel`.
    @Published private(set) var settled: Settled?

    /// The meeting's name, as typed on the live screen while it records. Blank
    /// lands the recording under its clock name, as before. Written by the
    /// view and read once, by `upload`, so the recording is saved under it —
    /// the same as the desktop, whose meeting window saves `meetingTitle`.
    @Published var meetingTitle = ""
    /// Where the user said this meeting goes, picked on the live screen. Nil
    /// = the app's default destination (`AppState.defaultSave`). Saved
    /// straight into, like the title: a choice that waited for the filing
    /// card after stop would be lost to a locked phone or a failed pass.
    @Published var meetingFolder: ChosenFolder?
    /// The context the meeting was prepared with: a draft's 補充背景, when
    /// the meeting was started from one (`TabRouter.startDraft`). Not shown
    /// on the live screen; saved into the recording's `meetingContext`, as
    /// the desktop's meeting carries its prep's. Blank for a meeting started
    /// from the record button. Cleared with the title.
    var meetingContext = ""
    /// The draft the meeting was started from, and its folder's name, for the
    /// live screen's 查看會議草稿 sheet. nil for a meeting started from the
    /// record button. Cleared with the title.
    @Published var meetingDraft: (draft: CloudMeetingDraft, folder: String?)?
    /// The agenda of the draft the meeting was started from, ticked while
    /// it runs — the desktop's meeting `todos`. Saved into the recording's
    /// `agenda`; the draft itself is never written. Cleared with the title.
    @Published var agenda: [AgendaItem] = []
    /// When this meeting started, for the date on the live screen's heading.
    @Published private(set) var startedAt: Date?

    /// A folder picked for the meeting in progress, with the label the picker
    /// drew it under (the chip shows that, not a lookup).
    struct ChosenFolder: Equatable {
        let destination: SaveDestination
        let label: String
    }

    /// How many times this meeting's microphone had to be rebuilt and came
    /// back — an interruption survived, a route change, a media-server reset.
    ///
    /// Counted here, where the capture reports each one (`.resumed`, and the
    /// `.running` a quiet rebuild reports), rather than inside `AudioCapture`:
    /// the capture outlives nothing and knows nothing about meetings, and the
    /// question is per meeting. Five or more in one meeting is the
    /// `mic_recovery` prompt — a microphone that keeps dropping is a recording
    /// with holes in it, and the user may not have noticed.
    @Published private(set) var micRecoveries = 0

    /// The meeting that just ended, as the feedback prompts need to see it.
    /// Set once the recording exists as a recording — uploaded, or safely in
    /// the queue — and cleared when the next meeting starts.
    @Published private(set) var finished: FinishedMeeting?

    struct FinishedMeeting: Equatable {
        let id: String
        let durationMs: Double
        let micRecoveries: Int
        let transcriptSegments: Int
        let lastSegmentEndMs: UInt64
        /// The silence guard ended this meeting because nobody answered its
        /// question. The screens that show the meeting next say so, in one
        /// line: a recording that stopped by itself needs a reason.
        var endedBySilence = false

        /// Whether this meeting's microphone dropped often enough to ask about,
        /// and the prompt has not been used up on it. Shared by the two places
        /// the prompt can appear: the result page, for a meeting whose upload
        /// settled, and the record screen for one that did not.
        @MainActor var offersMicRecoveryPrompt: Bool {
            FeedbackConditions.isMicRecoveryWorthAsking(micRecoveries)
                && FeedbackCenter.shared.mayOffer(.micRecovery, recordingId: id)
        }

        /// Send the `mic_recovery` report for this meeting.
        @MainActor func sendMicRecoveryReport() {
            let context = FeedbackDiagnostics.Context(
                recordingId: id, recordingDurationMs: Int(durationMs),
                transcriptSegments: transcriptSegments,
                lastSegmentEndMs: Int(lastSegmentEndMs),
                micRecoveries: micRecoveries)
            let id = id
            Task {
                await FeedbackCenter.shared.send(.micRecovery, recordingId: id, context: context)
            }
        }
    }

    /// A recording the cloud has accepted. Carries the transcript too: the pass
    /// reads it, and reading it off `segments` instead would be reading a
    /// property the next meeting is free to clear.
    struct Settled {
        let id: String
        let title: String
        let folderId: String?
        let segments: [TranscriptSegment]
        /// The user named the meeting, or picked its folder, while it was
        /// recording: the filing card does not offer that half again.
        var named = false
        var filed = false
        /// The meeting went to an organization (a shared copy), which the
        /// phone can neither rename nor re-file — no card at all.
        var sharedToOrg = false
    }

    /// The live transcript's side of the meeting. None of these ends the
    /// recording: the audio file is written from the tap and uploaded either
    /// way (see the type doc).
    enum TranscriptionHealth: Equatable {
        /// No relay this meeting — signed out, or nothing started yet.
        case idle
        case connecting
        case live
        /// The socket dropped; audio is being held for the next leg.
        case reconnecting
        /// Out of reach. The recording continues and the cloud transcribes the
        /// upload; only the *live* transcript is over.
        case stopped
    }

    /// A meeting is open: starting, recording, or paused. What the record
    /// button reflects, true from the tap rather than from the moment the
    /// socket came up. Paused counts, because a paused meeting is still one
    /// Stop has to end and Start must not open a second of.
    var isInMeeting: Bool { phase == .starting || phase == .recording || phase == .paused }
    var isPaused: Bool { phase == .paused }
    /// The meeting is winding down; the button is a spinner, not a control.
    var isBusy: Bool { phase == .finishing || phase == .uploading }

    private var capture: AudioCapture?
    private var relay: ParleyStreamClient?
    private var uploader: MeetingUploader?
    /// The audio thread writes here, not to a client it captured once. A
    /// reconnect swaps the client behind it; a tap closure holding the old one
    /// directly would keep feeding a socket nobody reads. It also *holds* the
    /// audio spoken while there is no socket, so a blip costs a pause in the
    /// live transcript rather than the sentence that was said during it.
    private let audio = RelayAudioBridge()
    /// Whether microphone chunks go anywhere. Read on the audio thread for
    /// every chunk, so a lock rather than main-actor state. False while
    /// paused: the chunk is dropped before the file or the relay sees it.
    private let feeding = OSAllocatedUnfairLock(initialState: true)

    /// Bumped for every relay connection this recording makes. Events carry the
    /// leg they came from so a socket that dies slowly cannot write into a
    /// transcript its replacement has already moved on from.
    private var leg = 0
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempts = 0
    /// The person's pause and the system's hold, and what each change of them
    /// means for the clock and the relay. See `MeetingHold`.
    private var hold = MeetingHold()
    /// The relay was closed on purpose because the system took the microphone.
    /// A close or an error from the leg being drained is then expected, and
    /// must not start the reconnect ladder against a microphone that is not
    /// producing anything — the leg comes back when the microphone does.
    private var relaySuspended = false
    /// The user asked to stop, so a socket close is the expected end of the
    /// stream rather than something to reconnect from.
    private var finishRequested = false

    /// Asks whether a meeting nobody is talking in is over, and ends it when
    /// nobody answers. Lives from the microphone opening to the upload being
    /// filed, which is the last thing to ask it anything (where to cut).
    private var silence: SilenceGuard?
    private var silenceTask: Task<Void, Never>?
    /// How the meeting was ended, when the guard had a hand in it.
    private var silenceEnding: SilenceEnding?
    /// Samples the microphone has fed the file, counted where the guard is
    /// (the main actor), so a loud chunk can be placed on the recording.
    private var fedSamples = 0
    /// For the guard's own End: `stop` needs the account to file the
    /// recording, and the guard fires with the phone locked, when no view is
    /// around to hand it over. Weak: the app owns the recorder's screen.
    private weak var app: AppState?
    /// Kept for the recorder's life, which is the app's: the record screen
    /// holds it as a `@StateObject` on a tab that is never torn down.
    private var silenceActions: [NSObjectProtocol] = []

    private enum SilenceEnding {
        /// Nobody answered the question.
        case timedOut
        /// Someone answered "End meeting".
        case confirmed
    }

    init() {
        // The notification's two buttons. They arrive with the phone locked,
        // so they come straight here rather than through a view.
        let center = NotificationCenter.default
        silenceActions = [
            center.addObserver(forName: SilenceNotifications.keepRecording, object: nil, queue: .main) {
                [weak self] _ in
                Task { @MainActor in self?.keepRecording() }
            },
            center.addObserver(forName: SilenceNotifications.endMeeting, object: nil, queue: .main) {
                [weak self] _ in
                Task { @MainActor in await self?.endFromSilencePrompt() }
            },
        ]
    }

    /// How often and how fast to redial. The offset each new leg needs comes
    /// from the bridge rather than the wall clock — the bridge is what knows
    /// where in the recording the audio it held was spoken. `.meeting` never
    /// runs out: a meeting redials for as long as it records.
    private static let reconnect = ReconnectPolicy.meeting

    // MARK: control

    /// Begin recording. A second call while a meeting is live is a no-op — the
    /// guard that makes the double-tap harmless.
    func start(token: String?, app: AppState) async {
        guard phase == .idle else { return }
        self.app = app
        // The dictation keyboard may be holding the microphone open for its
        // window. There is one microphone: take it before opening a meeting's
        // own capture, rather than leaving two `AudioCapture`s to rebuild the
        // audio session out from under each other.
        await DictationCoordinator.shared.yieldMicrophone()
        phase = .starting
        // Warm the haptic engine on the tap, for the beat that answers it a
        // permission check and an engine start later. Unconditional and
        // unchecked — a device with haptics off ignores it, and nothing below
        // waits on it (see `Haptics`).
        Haptics.prepareForRecording()
        status = String(localized: "Starting…")
        let now = Date()
        clock = RecordingClock(startedAt: now)
        startedAt = now
        // Not the title or the folder: the Record screen offers both before
        // the meeting starts, and what was typed there is this meeting's.
        // They are cleared once the last meeting has been saved under them
        // (`upload`), and by a discard.
        segments = []
        // Whatever the last meeting left on screen belongs to the last meeting.
        settled = nil
        finished = nil
        micRecoveries = 0
        finishRequested = false
        lostMicrophone = false
        _ = hold.apply(.stopped)
        heldBySystem = false
        relaySuspended = false
        leg = 0
        reconnectAttempts = 0
        transcription = .idle
        stopSilenceGuard()
        audio.reset()
        feeding.withLock { $0 = true }

        guard await AudioCapture.requestPermission() else {
            phase = .idle
            clock = nil
            micDenied = true
            // What to do, not only what went wrong: the button under it is
            // the way to Settings, and the sentence says why it is there.
            status = String(localized: "Parley can't use the microphone. Turn it on in Settings.")
            return
        }
        micDenied = false
        // `stop()` can land while the permission sheet is up.
        guard phase == .starting else { return }

        let recorder = try? MeetingUploader()
        uploader = recorder

        // The relay client exists before it is connected, and buffers what the
        // microphone gives it in the meantime. That is what lets the mic open
        // first: the handshake stops being something the user waits through.
        let client = token.map { makeRelay(token: $0, leg: 0, timeOffsetMs: 0) }
        relay = client
        if let client { audio.attach(client) }

        let cap = AudioCapture(
            onChunk: { [weak self, audio, feeding] samples, level in
                guard feeding.withLock({ $0 }) else { return }
                recorder?.append(samples)
                audio.send(samples)
                let count = samples.count
                Task { @MainActor in
                    self?.micLevel = level
                    self?.micSample &+= 1
                    self?.noteAudio(level: level, samples: count)
                }
            },
            onStatus: { [weak self] captureStatus in
                Task { @MainActor in self?.handle(captureStatus) }
            })

        do {
            try await cap.start()
        } catch {
            uploader = nil
            relay = nil
            audio.discard()
            client?.cancel()
            phase = .idle
            clock = nil
            status = String(localized: "Audio error: \(error.localizedDescription)")
            return
        }
        guard phase == .starting else {
            // Stopped during the mic open; unwind rather than leave it running.
            await cap.stop()
            return
        }

        capture = cap
        phase = .recording
        startSilenceGuard()
        // The microphone is open, which is the first moment that is actually
        // true: the button flipped on the tap and the timer has been running
        // since, so a rise fired there would have been a claim about a capture
        // that could still fail. See `Haptics.recordingStarted`.
        Haptics.recordingStarted()

        guard let client else {
            status = String(localized: "Not signed in — microphone test only")
            return
        }
        transcription = .connecting
        status = String(localized: "Connecting transcription…")
        await connect(client, leg: 0)
    }

    /// The user may have turned the microphone on in Settings since the last
    /// refusal. Read without prompting (`AudioCapture.permission`), so it is
    /// safe on every return to the foreground, and only acted on between
    /// meetings: the refusal's sentence is the one thing it clears, and a
    /// meeting in flight has its own.
    func recheckMicrophonePermission() {
        guard micDenied, phase == .idle, AudioCapture.permission == .granted else { return }
        micDenied = false
        status = nil
    }

    /// Stop recording without ending the meeting. Resuming continues the same
    /// audio file and the same transcript.
    ///
    /// ## The microphone stays open
    ///
    /// Only the chunks stop going anywhere: `feeding` drops each one before the
    /// file or the relay sees it, so nothing said while paused is kept, sent,
    /// or transcribed. Closing the capture instead would turn the orange dot
    /// off, and cost the recording. A meeting is often paused with the phone
    /// locked, and an app holding the `audio` background mode is only kept
    /// running while its audio session is actually doing something. A stopped
    /// engine gets the app suspended, the socket dies with it, and iOS does not
    /// let a backgrounded app start a microphone again, so Resume from the
    /// next unlock would have nothing to resume and a suspended process is one
    /// jetsam away from losing the meeting's last stretch.
    ///
    /// ## Timestamps are recorded time
    ///
    /// The file and the relay are fed the same chunks, so a pause removes the
    /// same stretch from both. The relay's clock and the bridge's sample count
    /// (which places any reconnect leg) both run on audio received, so a
    /// segment's `startMs` is a position in the saved file and playback stays
    /// in sync. The wall-clock time of the pause is in no timestamp.
    ///
    /// ## The socket stays up
    ///
    /// The client sends its keepalive every two seconds whether or not audio
    /// flows, and liveness is WebSocket ping and pong (`RelayLiveness`), so a
    /// silent leg is a healthy one. If the relay drops anyway the usual
    /// reconnect runs, paused or not: the next leg starts at the same recorded
    /// position, because no samples arrived in between.
    func pause() {
        guard phase == .recording else { return }
        feeding.withLock { $0 = false }
        phase = .paused
        apply(hold.apply(.userPaused))
        micLevel = 0
        // Whoever pressed Pause is in the room: that answers the question.
        answerSilencePrompt()
    }

    func resume() {
        guard phase == .paused else { return }
        phase = .recording
        feeding.withLock { $0 = true }
        apply(hold.apply(.userResumed))
        answerSilencePrompt()
    }

    /// End the meeting: stop the microphone, let the relay flush its last
    /// utterance, then save and upload. A second call while that runs is a
    /// no-op.
    func stop(app: AppState) async {
        guard isInMeeting else { return }
        finishRequested = true
        phase = .finishing
        endHold()
        haltSilenceGuard()
        // Here rather than after the awaits below: closing the microphone,
        // draining the relay and uploading are seconds of work, and a beat that
        // waited for them would be answering a later question than the one that
        // was asked.
        //
        // Fired and forgotten, which is load-bearing nowhere and matters most
        // at the second door into this method: the Live Activity's ⏹ on a
        // locked screen runs in a backgrounded process, and iOS drops haptics
        // from one, so that path plays nothing at all. That is the same rule
        // `Haptics` already documents for the keyboard extension without Full
        // Access, and it is not worked around — a recording that stopped in
        // silence still stopped, and the card is what said so.
        Haptics.recordingStopped()
        reconnectTask?.cancel()
        reconnectTask = nil

        // Taken before the microphone closes: `cap.stop()` ends the audio
        // session, which is the only thing keeping a backgrounded app running,
        // and the relay drain and filing below still need a few seconds. Once
        // the audio is in the background session the system finishes it
        // whatever happens to this process (parley#727).
        let hold = BackgroundGrace.hold("meeting-stop")
        defer { hold.end() }

        let cap = capture
        capture = nil
        await cap?.stop()
        // Whatever the bridge is still holding belongs to no leg now; the
        // finalize below drains what actually reached the relay.
        audio.discard()
        micLevel = 0

        if let relay {
            status = String(localized: "Wrapping up…")
            await relay.finish()  // drain: the relay flushes the last utterance
        }
        relay = nil

        await upload(app: app)
    }

    /// Throw the meeting away: stop the microphone, drop the relay without
    /// draining it, delete the audio file, and clear the transcript. Nothing is
    /// saved and nothing is uploaded — this is the exit for a recording that
    /// should never have started, which otherwise had no way out but `stop()`
    /// and a zombie recording in the library.
    func discard() async {
        guard isInMeeting else { return }
        finishRequested = true
        phase = .finishing
        endHold()
        stopSilenceGuard()
        // A third outcome gets the third beat, exactly as dictation's ✕ does —
        // and it is that same beat, because throwing something away is one
        // meaning (see `Haptics.recordingDiscarded`). Never from the lock
        // screen: the card has no Discard, by design, because nothing that
        // deletes recorded audio is reachable from a locked phone.
        Haptics.recordingDiscarded()
        reconnectTask?.cancel()
        reconnectTask = nil

        let cap = capture
        capture = nil
        await cap?.stop()
        audio.discard()
        micLevel = 0

        relay?.cancel()
        relay = nil
        uploader?.abandon()
        uploader = nil

        segments = []
        settled = nil
        clock = nil
        startedAt = nil
        meetingTitle = ""
        meetingFolder = nil
        meetingContext = ""
        meetingDraft = nil
        agenda = []
        status = nil
        phase = .idle
    }

    /// Put the record screen back to "before a meeting" once the meeting that
    /// just ended has been handed to its result page: its transcript, its
    /// settled upload, its finished note and its status line all belong to
    /// that page now, and leaving them here would make the Record tab read as
    /// the last meeting's screen instead of the next one's.
    ///
    /// The title and folder are not touched: `upload` already cleared them,
    /// and anything in them now was typed for the next meeting. A meeting in
    /// progress is never cleared — a new one may have started between the
    /// handoff being asked for and this running.
    func clearEndedMeeting() {
        guard !isInMeeting, phase != .finishing else { return }
        segments = []
        settled = nil
        finished = nil
        status = nil
        clock = nil
        startedAt = nil
        transcription = .idle
    }

    // MARK: relay

    /// The personal dictionary biases a meeting's recognition too, as the
    /// desktop's does (`src/lib/meeting/start.ts` passes the same vocabulary):
    /// a name the keyboard learned is a name people say in meetings.
    private func makeRelay(token: String, leg: Int, timeOffsetMs: UInt64) -> ParleyStreamClient {
        ParleyStreamClient(
            options: .init(
                bearerToken: token, vocabulary: LexiconStore.recognitionTerms(),
                feature: "meeting",
                // Every leg numbers its own segments from zero, so without a
                // per-leg prefix a reconnect would overwrite the opening of the
                // meeting with its own first sentence.
                idPrefix: leg == 0 ? nil : "mix@\(leg)",
                timeOffsetMs: timeOffsetMs)
        ) { [weak self] event in
            Task { @MainActor in self?.handle(event, from: leg) }
        }
    }

    private func connect(_ client: ParleyStreamClient, leg: Int) async {
        do {
            try await client.start()
            guard self.leg == leg, !relaySuspended, phase == .recording || phase == .paused
            else { return }
            reconnectAttempts = 0
            transcription = .live
            status = String(localized: "Transcribing live")
        } catch {
            guard self.leg == leg else { return }
            if (error as? ParleyStreamClient.Rejected)?.isQuotaExceeded == true,
                phase == .recording || phase == .paused
            {
                // Refused at the handshake for quota: the next one would be
                // refused the same way.
                DiagnosticsJournal.record("stt_handshake_402", "live transcription refused")
                relay = nil
                client.cancel()
                giveUpOnTranscription(
                    String(
                        localized:
                            "You're out of transcription quota — live transcription stopped. The recording keeps running, and the audio is transcribed in full after it syncs."
                    ))
                return
            }
            if (error as? ParleyStreamClient.Rejected)?.isFatalForRedial == true,
                phase == .recording || phase == .paused
            {
                // App signature v1: 426 (no signature) or a non-skew 403 (a key
                // the cloud refuses) is refused identically on every redial.
                // Stop here with the generic copy rather than redial forever.
                DiagnosticsJournal.record("stt_handshake_refused", "live transcription refused")
                relay = nil
                client.cancel()
                giveUpOnTranscription(
                    String(localized: "Live transcription stopped — the recording is still running"))
                return
            }
            // The handshake failed, so this leg never carried anything: hand
            // the audio back to the hold buffer for the next one.
            audio.hold()
            scheduleReconnect()
        }
    }

    private func handle(_ event: SttRelayEvent, from eventLeg: Int) {
        guard eventLeg == leg else { return }
        switch event {
        case .segment(let seg):
            upsert(seg)
        case .closed(let reason):
            guard !finishRequested, !relaySuspended, isInMeeting else { return }
            let code = Self.closeCode(reason)
            AppLog.recording.error(
                "relay leg \(eventLeg, privacy: .public) closed: \(code, privacy: .public)")
            DiagnosticsJournal.record(code, "live transcription dropped")
            scheduleReconnect()
        case .error(_, let relayCode):
            // The message is wire text ("relay error 402: …"), never something
            // to put in front of someone. While recording the reconnect path
            // owns the copy; once the meeting is winding down the stop path
            // does, and neither wants this overwriting it.
            guard !finishRequested, !relaySuspended, isInMeeting else { return }
            let code = "stt_relay_error_\(relayCode ?? "unknown")"
            AppLog.recording.error(
                "relay leg \(eventLeg, privacy: .public) error: \(code, privacy: .public)")
            DiagnosticsJournal.record(code, "live transcription error")
            guard !event.isQuotaExceeded else {
                // Out of quota is the one failure a redial cannot fix: the
                // next handshake is refused the same way.
                let dying = relay
                relay = nil
                dying?.cancel()
                giveUpOnTranscription(
                    String(
                        localized:
                            "You're out of transcription quota — live transcription stopped. The recording keeps running, and the audio is transcribed in full after it syncs."
                    ))
                return
            }
            scheduleReconnect()
        }
    }

    /// Reopen the relay while the microphone keeps running. The audio file is
    /// untouched by any of this — the only thing at stake is how much of the
    /// transcript appears live rather than after the upload, and the bridge
    /// keeps the words spoken in between for the leg that comes next.
    private func scheduleReconnect() {
        guard reconnectTask == nil, isInMeeting, !finishRequested, !relaySuspended else { return }

        let previous = relay
        relay = nil
        audio.hold()
        previous?.cancel()

        guard let token = KeychainStore.get(AppState.tokenKey) else {
            giveUpOnTranscription(
                String(
                    localized: "Live transcription stopped — the recording is still running"))
            return
        }
        guard case .retry(let backoff) = Self.reconnect.decide(attempt: reconnectAttempts + 1)
        else {
            giveUpOnTranscription(
                String(
                    localized:
                        "Live transcription stopped. The recording keeps running, and the audio is transcribed in full after it syncs."
                ))
            return
        }

        reconnectAttempts += 1
        leg += 1
        let nextLeg = leg
        transcription = .reconnecting
        status = String(localized: "Transcription dropped — reconnecting…")

        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: backoff)
            guard !Task.isCancelled, let self else { return }
            await self.performReconnect(token: token, leg: nextLeg)
        }
    }

    /// No leg is coming. Drop the held audio rather than carry a buffer nobody
    /// will ever read for the rest of the meeting — the recording itself is
    /// unaffected, and the cloud transcribes it after the upload.
    private func giveUpOnTranscription(_ message: String) {
        audio.discard()
        transcription = .stopped
        status = message
    }

    private func performReconnect(token: String, leg targetLeg: Int) async {
        reconnectTask = nil
        guard leg == targetLeg, isInMeeting, !finishRequested, !relaySuspended else { return }
        // The bridge decides the offset, because the bridge is what knows where
        // in the recording the audio it is holding was actually spoken. A leg
        // offset to "now" would file a gap's worth of speech after the words
        // that followed it.
        guard
            let client = audio.attach({ offsetMs in
                self.makeRelay(token: token, leg: targetLeg, timeOffsetMs: offsetMs)
            })
        else { return }
        relay = client
        await connect(client, leg: targetLeg)
    }

    /// `stt_ws_closed_1006` out of the relay's `close code=1006 …`, and the two
    /// closes that have no code of their own. The reason text is the server's
    /// and never user content, but only the code goes into the journal: it is
    /// what the admin inbox groups by.
    static func closeCode(_ reason: String) -> String {
        if let range = reason.range(of: #"code=(\d+)"#, options: .regularExpression) {
            return "stt_ws_closed_" + reason[range].dropFirst("code=".count)
        }
        if reason.hasPrefix("no response") { return "stt_ws_silent" }
        return "stt_ws_closed"
    }

    // MARK: microphone status

    private func handle(_ captureStatus: AudioCapture.Status) {
        guard isInMeeting else { return }
        switch captureStatus {
        case .running:
            // Only a rebuild reports `.running` — the first open does not go
            // through `onStatus` — so this is a recovery too, just one the
            // user never saw a status line for. A media-services reset ends
            // this way rather than with `.resumed`, so it releases a hold too.
            micRecoveries += 1
            AppLog.capture.notice("microphone rebuilt (\(self.micRecoveries, privacy: .public) this meeting)")
            micCameBack()
        case .interrupted:
            micLevel = 0
            AppLog.capture.notice("microphone interrupted by the system")
            DiagnosticsJournal.record("mic_interrupted")
            micTaken()
        case .resumed:
            micRecoveries += 1
            AppLog.capture.notice("microphone resumed (\(self.micRecoveries, privacy: .public) this meeting)")
            status = String(localized: "Microphone is back — still recording")
            micCameBack()
        case .lost(.takenBySystem):
            // The capture's ladder ran out while something else still holds
            // the input — a call longer than half a minute, as a rule. This
            // used to end the meeting, which is the "a call stops the
            // recording for good" report. The capture is still armed: the
            // call's `.ended`, the app coming forward, or a media-services
            // reset each start a fresh rebuild. So the meeting keeps waiting,
            // with the same file and the same transcript.
            AppLog.capture.notice("microphone still held by the system; waiting")
            DiagnosticsJournal.record("mic_held_by_system")
            micLevel = 0
            micTaken()
        case .lost(.broken(let message)):
            // The audio stack itself refused, and nothing is going to hand the
            // microphone back. Everything captured so far is still good, so
            // hand the view the cue to end the meeting properly rather than
            // leave a recording that records nothing.
            AppLog.capture.error("microphone lost: \(message, privacy: .public)")
            DiagnosticsJournal.record("mic_lost_broken", message)
            status = String(localized: "Lost the microphone: \(message)")
            micLevel = 0
            apply(hold.apply(.micBroken))
        }
    }

    private func micTaken() {
        heldBySystem = true
        status = String(
            localized:
                "Recording paused while a call or another app uses the microphone. It picks up again on its own."
        )
        apply(hold.apply(.micTaken))
    }

    private func micCameBack() {
        guard heldBySystem else { return }
        heldBySystem = false
        status = String(localized: "Microphone is back — still recording")
        apply(hold.apply(.micBack))
    }

    /// Carry out what `MeetingHold` decided. The single place the clock and
    /// the relay learn about a pause, the person's or the system's.
    private func apply(_ effects: MeetingHold.Effects) {
        switch effects.clock {
        case .pause: clock?.pause(at: Date())
        case .resume: clock?.resume(at: Date())
        case nil: break
        }
        switch effects.relay {
        case .suspend: suspendRelay()
        case .reconnect: resumeRelay()
        case nil: break
        }
        if effects.endMeeting { lostMicrophone = true }
    }

    /// Stop transcribing while the system holds the microphone. A call can
    /// last an hour; an idle leg is closed by the server well before that, and
    /// the reconnect ladder would then spend the call redialling a relay with
    /// nothing to send. So the live leg is drained — the words said right
    /// before the call still get their final transcript — and no new one is
    /// dialled until the microphone is back.
    private func suspendRelay() {
        guard !relaySuspended else { return }
        relaySuspended = true
        reconnectTask?.cancel()
        reconnectTask = nil
        // Nothing is being captured, so nothing is held; `hold()` only makes
        // sure no chunk can reach the leg being drained.
        audio.hold()
        guard let dying = relay else { return }
        relay = nil
        Task { await dying.finish() }
    }

    /// The microphone is back: dial a fresh leg, if live transcription was
    /// still running when the call came in. The bridge places it at the
    /// recorded position, so the transcript's timeline skips the call exactly
    /// as the audio file does.
    private func resumeRelay() {
        guard relaySuspended else { return }
        relaySuspended = false
        switch transcription {
        case .idle, .stopped:
            // Signed out, or live transcription had already given up: the
            // upload transcribes the file either way.
            audio.discard()
            return
        case .connecting, .live, .reconnecting:
            break
        }
        guard let token = KeychainStore.get(AppState.tokenKey) else {
            giveUpOnTranscription(
                String(localized: "Live transcription stopped — the recording is still running"))
            return
        }
        reconnectAttempts = 0
        leg += 1
        transcription = .reconnecting
        let nextLeg = leg
        Task { await performReconnect(token: token, leg: nextLeg) }
    }

    /// The meeting is ending: a hold has nothing left to wait for.
    private func endHold() {
        _ = hold.apply(.stopped)
        heldBySystem = false
        relaySuspended = false
    }

    // MARK: transcript

    /// Mirrors the desktop's `upsertSegment` (src/lib/store.ts): segments are
    /// upserted by id, so a growing run keeps replacing itself and the `-tail`
    /// row updates in place.
    private func upsert(_ seg: TranscriptSegment) {
        // An empty tail clears the row (same contract as the desktop UI).
        if seg.id.hasSuffix("-tail") && seg.text.isEmpty {
            segments.removeAll { $0.id == seg.id }
            return
        }
        if let i = segments.firstIndex(where: { $0.id == seg.id }) {
            segments[i] = seg
        } else {
            segments.append(seg)
        }
        if SilenceGuard.isSpeech(seg) { silence?.heardSpeech(at: Date()) }
        // Keep the tail rendered last, matching the live feed's reading order.
        segments.sort { a, b in
            if a.id.hasSuffix("-tail") != b.id.hasSuffix("-tail") {
                return b.id.hasSuffix("-tail")
            }
            return a.startMs < b.startMs
        }
    }

    // MARK: upload

    /// File the meeting in the on-device queue, then make the first upload
    /// attempt.
    ///
    /// Queued first and unconditionally: being signed out, offline or out of
    /// quota decides when a meeting reaches the cloud, never whether it is
    /// kept. The audio goes through a background `URLSession`, so locking the
    /// phone the moment a meeting ends no longer cuts the upload off: the
    /// system finishes the transfer and relaunches the app for the meta push
    /// (parley#727). The wait for it runs under a background task; when that
    /// runs out the transfer carries on regardless.
    private func upload(app: AppState) async {
        // Where the guard says the meeting really ended, asked now that the
        // relay has drained: its last sentence may only just have arrived.
        let ending = silenceEnding
        let keepMs = ending == nil ? nil : silence?.keepMs(segments: segments)
        stopSilenceGuard()
        guard let uploader else {
            phase = .idle
            status = nil
            meetingTitle = ""
            meetingFolder = nil
            meetingContext = ""
            meetingDraft = nil
            agenda = []
            return
        }
        self.uploader = nil
        phase = .uploading
        defer {
            phase = .idle
            // Saved under them (or kept on the phone under them): the next
            // meeting starts unnamed and unfiled.
            meetingTitle = ""
            meetingFolder = nil
            meetingContext = ""
            meetingDraft = nil
            agenda = []
        }

        let queued: MeetingUploader.Queued
        do {
            guard
                let filed = try await uploader.finishAndQueue(
                    segments: segments,
                    defaultSave: meetingFolder?.destination ?? app.defaultSave,
                    title: meetingTitle, filedByUser: meetingFolder != nil,
                    meetingContext: meetingContext, agenda: agenda, keepMs: keepMs)
            else {
                status = String(localized: "That recording was too short to keep")
                return
            }
            queued = filed
        } catch {
            // Could not move the audio into the queue (a full disk). The Ogg
            // is still in the temporary directory, and the next launch adopts
            // it as an orphaned recording.
            AppLog.sync.error("queueing the recording failed: \(error.localizedDescription, privacy: .public)")
            status = String(
                localized:
                    "Sync failed for now. The recording is safe on this phone and will retry automatically."
            )
            return
        }
        // Queued, not lost: the recording exists under this id and will arrive
        // with it, so a report about it can name it.
        noteFinished(
            id: queued.id, durationMs: uploader.durationMs, endedBySilence: ending == .timedOut)
        if ending == .timedOut {
            AppLog.recording.notice(
                "meeting ended by the silence guard, kept \(Int(uploader.durationMs), privacy: .public) ms")
            DiagnosticsJournal.record("meeting_ended_by_silence_guard")
            SilenceNotifications.announceEnded()
        }
        app.refreshUploadCounts()

        guard app.hasAccount else {
            status = String(
                localized: "Saved on this phone. It uploads once you sign in.")
            return
        }
        status = String(localized: "Uploading…")
        await sendFirstAttempt(queued, app: app)
        app.refreshUploadCounts()
    }

    private func sendFirstAttempt(_ queued: MeetingUploader.Queued, app: AppState) async {
        let cloud = app.cloud
        let orgs = app.orgs
        do {
            let outcome = try await BackgroundGrace.run("meeting-upload") {
                try await MeetingUploader.upload(queued, cloud: cloud, orgs: orgs)
            }
            status =
                outcome.sharedToOrgName.map { String(localized: "Synced, and shared to “\($0)”") }
                ?? String(localized: "Synced to the cloud")
            settled = Settled(
                id: outcome.recordingId, title: outcome.title,
                folderId: outcome.folderId, segments: segments,
                named: !meetingTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                filed: meetingFolder != nil,
                sharedToOrg: outcome.sharedToOrgName != nil)
        } catch let e as CloudError where e.status == 402 {
            status = String(
                localized:
                    "You're out of quota. The recording is safe on this phone and will sync once the quota resets."
            )
        } catch is BackgroundAudioUpload.StillUploading {
            // The audio is with the system, which keeps sending it with the
            // phone locked and finishes the sync when it lands.
            status = String(
                localized: "Uploading in the background. You can lock your phone; it finishes on its own.")
        } catch is CancellationError {
            // The background task ran out while waiting; same story.
            status = String(
                localized: "Uploading in the background. You can lock your phone; it finishes on its own.")
        } catch {
            status = String(
                localized:
                    "Sync failed for now. The recording is safe on this phone and will retry automatically."
            )
        }
    }

    private func noteFinished(id: String, durationMs: Double, endedBySilence: Bool) {
        finished = FinishedMeeting(
            id: id, durationMs: durationMs, micRecoveries: micRecoveries,
            transcriptSegments: FeedbackConditions.transcriptSegmentCount(segments),
            lastSegmentEndMs: FeedbackConditions.lastSegmentEndMs(segments),
            endedBySilence: endedBySilence)
    }

    // MARK: silence guard

    /// The guard's timings. Fifteen minutes and two, as on the desktop.
    private static var silenceConfig: SilenceGuard.Config {
        var config = SilenceGuard.Config.standard
        #if DEBUG
            // `-ParleySilencePromptSeconds 20 -ParleySilenceGraceSeconds 15`:
            // the whole sequence in under a minute, for a simulator run.
            let defaults = UserDefaults.standard
            let prompt = defaults.double(forKey: "ParleySilencePromptSeconds")
            let grace = defaults.double(forKey: "ParleySilenceGraceSeconds")
            if prompt > 0 { config.promptAfter = prompt }
            if grace > 0 { config.grace = grace }
            // `-ParleySilenceSpeechLevel 0.5`: a Mac's microphone hears the
            // desk it sits on, so a simulator run needs a higher bar.
            let level = defaults.float(forKey: "ParleySilenceSpeechLevel")
            if level > 0 { config.speechLevel = level }
        #endif
        return config
    }

    /// What the guard needs to know about the meeting right now.
    private var silenceConditions: SilenceGuard.Conditions {
        let link: SilenceGuard.Link
        switch transcription {
        case .connecting, .live: link = .live
        case .reconnecting: link = .reconnecting
        // Signed out, out of quota, refused: no words are coming.
        case .idle, .stopped: link = .none
        }
        return .init(capturing: phase == .recording && !heldBySystem, link: link)
    }

    private func startSilenceGuard() {
        let config = Self.silenceConfig
        silence = SilenceGuard(config: config, conditions: silenceConditions, now: Date())
        silenceEnding = nil
        fedSamples = 0
        silenceTask?.cancel()
        // Looked at every few seconds, and judged against the clock each time
        // rather than by counting ticks: the process is kept running by the
        // open microphone, but nothing promises a sleep wakes on time with the
        // phone locked, and a late look must only ask late.
        let interval: Duration = config.grace < 60 ? .seconds(1) : .seconds(5)
        silenceTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled, let self else { return }
                await self.tickSilenceGuard()
            }
        }
        #if DEBUG
            // `-ParleySilenceDemoSpeechAt 10`: stand in for the relay with one
            // final sentence that many seconds in, so a simulator run with no
            // account can show the cut landing 30 s after the last words.
            let speechAt = UserDefaults.standard.double(forKey: "ParleySilenceDemoSpeechAt")
            if speechAt > 0 {
                transcription = .live
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(speechAt))
                    guard let self, self.isInMeeting else { return }
                    let endMs = UInt64(self.fedSamples) * 1_000 / UInt64(OggOpusEncoder.sampleRate)
                    self.upsert(
                        TranscriptSegment(
                            id: "mix-demo", source: "mix", speaker: 0, text: "See you next week.",
                            isFinal: true, startMs: endMs > 2_000 ? endMs - 2_000 : 0, endMs: endMs))
                }
            }
        #endif
    }

    /// The meeting is ending: no more questions. The guard itself is kept for
    /// `upload`, which asks it where to cut.
    private func haltSilenceGuard() {
        silenceTask?.cancel()
        silenceTask = nil
        if silencePrompt != nil {
            silencePrompt = nil
            SilenceNotifications.withdrawQuestion()
        }
    }

    private func stopSilenceGuard() {
        haltSilenceGuard()
        silence = nil
        silenceEnding = nil
    }

    /// A pause, a hold or the relay's state changed. Called from the
    /// properties themselves, so no transition can forget to.
    private func syncSilenceGuard() {
        guard silence != nil else { return }
        let now = Date()
        silence?.update(silenceConditions, at: now)
        if silencePrompt != nil { silencePrompt = SilencePrompt(endsAt: silence?.autoEndDate(at: now)) }
    }

    private func noteAudio(level: Float, samples: Int) {
        guard silence != nil else { return }
        fedSamples += samples
        silence?.heardAudio(
            level: level,
            recordedMs: UInt64(fedSamples) * 1_000 / UInt64(OggOpusEncoder.sampleRate),
            at: Date())
    }

    private func tickSilenceGuard() async {
        guard isInMeeting, silence != nil else { return }
        let now = Date()
        switch silence?.tick(at: now) ?? .none {
        case .none:
            break
        case .prompt:
            AppLog.recording.notice("nobody has spoken for a while; asking whether the meeting is over")
            silencePrompt = SilencePrompt(endsAt: silence?.autoEndDate(at: now))
            SilenceNotifications.ask(grace: silence?.config.grace ?? 0)
        case .dismiss:
            AppLog.recording.notice("speech resumed; silence question withdrawn")
            silencePrompt = nil
            SilenceNotifications.withdrawQuestion()
        case .end:
            await endBySilence(.timedOut)
        }
    }

    /// "Keep recording", from the strip or the notification: the fifteen
    /// minutes start again.
    func keepRecording() {
        guard silencePrompt != nil else { return }
        AppLog.recording.notice("silence question answered: still in the meeting")
        answerSilencePrompt()
    }

    /// "End meeting", from the strip or the notification. Cut like the guard's
    /// own end — whoever answered has just confirmed the tail is an empty
    /// room — but not announced as one: they know why it ended.
    func endFromSilencePrompt() async {
        guard silencePrompt != nil else { return }
        await endBySilence(.confirmed)
    }

    /// The app came forward: the strip is on screen now, and the notification
    /// asking the same thing is one too many.
    func cameForward() {
        if silencePrompt != nil { SilenceNotifications.withdrawQuestion() }
    }

    private func answerSilencePrompt() {
        silence?.keepRecording(at: Date())
        guard silencePrompt != nil else { return }
        silencePrompt = nil
        SilenceNotifications.withdrawQuestion()
    }

    private func endBySilence(_ ending: SilenceEnding) async {
        guard isInMeeting, let app else { return }
        silenceEnding = ending
        await stop(app: app)
    }

    #if DEBUG
        /// ScreenshotDemo: put the screen in the state worth capturing — a
        /// meeting already in progress, named and filed on the live screen —
        /// with no microphone and no network. `paused` seeds the paused state.
        func seedDemo(
            segments: [TranscriptSegment], status: String, paused: Bool = false,
            title: String = "", folder: ChosenFolder? = nil
        ) {
            self.segments = segments
            self.status = status
            transcription = .live
            meetingTitle = title
            meetingFolder = folder
            // 18:42 on the clock, matching the featured recording's duration, so
            // the captured frame shows a meeting well under way rather than one
            // that started the instant the screenshot was taken.
            let started = Date(timeIntervalSinceNow: -1_122)
            startedAt = started
            clock = RecordingClock(startedAt: started)
            if paused {
                phase = .paused
                clock?.pause(at: Date())
                micLevel = 0
                return
            }
            phase = .recording
            // A simulator has no microphone, so the waveform would sit on its
            // silence line. Feed it a fixed speech-shaped level pattern at the
            // real chunk rate instead: bursts and pauses, the same every run, so
            // the captured frame is reproducible and shows what the view is for.
            demoLevelTimer?.invalidate()
            demoLevelTimer = Timer.scheduledTimer(withTimeInterval: 0.085, repeats: true) {
                [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    let pattern = Self.demoLevelPattern
                    self.micLevel = pattern[self.micSample % pattern.count]
                    self.micSample &+= 1
                }
            }
        }

        private static let demoLevelPattern: [Float] = {
            // ~6 s loop: three phrases of varying energy with pauses between.
            func phrase(_ n: Int, _ peak: Float) -> [Float] {
                (0..<n).map { i in
                    let t = Float(i) / Float(n)
                    let syllable = abs(sin(t * 3.14159 * Float(n) / 3.2))
                    return max(0.02, peak * (0.35 + 0.65 * syllable) * (0.6 + 0.4 * sin(t * 3.14159)))
                }
            }
            let pause = [Float](repeating: 0.006, count: 9)
            return pause + phrase(22, 0.22) + pause + phrase(14, 0.16) + pause + phrase(26, 0.2) + pause
        }()
    #endif
}
