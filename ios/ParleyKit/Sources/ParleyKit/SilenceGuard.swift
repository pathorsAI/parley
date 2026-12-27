import Foundation

/// The silence guard: a meeting nobody is talking in any more gets asked
/// whether it is over, and ends itself if nobody answers. The phone's port of
/// the desktop's `src/lib/meeting/silenceGuard.ts` (parley#615, parley#887).
///
/// ## The failure this exists for
///
/// A meeting only stops when someone presses End. Put the phone down without
/// pressing it and the recording runs on: the `audio` background mode keeps the
/// app alive for exactly as long as the microphone is open, so it records the
/// empty room for hours. The cloud holds recordings of 17.8 h and 14.2 h made
/// that way, and live transcription legs of three hours without a word.
///
/// ## What counts as someone talking
///
/// Transcribed words, while the live transcript is running: a quiet room is
/// never digitally silent, and a transcript is the only evidence that what the
/// microphone hears is speech. When no transcript is coming — the account is
/// out of quota, live transcription has stopped for good, or it has been
/// redialling for `Config.reconnectingLimit` — the guard falls back to the
/// microphone level, with a threshold low enough that it would rather never
/// fire than end a meeting somebody is speaking in.
///
/// ## What does not count as silence
///
/// A pause, a call holding the microphone, and a relay that is reconnecting.
/// The guard's clock simply does not run through them: it measures *counted*
/// time, which only advances while `Conditions.isCounting`. That is why there
/// is no wall-clock arithmetic outside `advance(to:)`, and why resuming never
/// has to "reset" anything — the fifteen minutes are fifteen minutes of
/// recording with nothing said.
///
/// A value with the clock passed in, so the sequences that matter are a few
/// lines in a test rather than seventeen minutes on a device. Every method
/// takes `now`; nothing here reads the time, a timer, or the audio stack.
public struct SilenceGuard: Sendable, Equatable {

    public struct Config: Sendable, Equatable {
        /// Nothing said for this long → ask whether the meeting is over.
        public var promptAfter: TimeInterval
        /// Unanswered for this long after asking → end the meeting.
        public var grace: TimeInterval
        /// Recording kept past the last words when the guard ends a meeting.
        public var trimMarginMs: UInt64
        /// A relay that has been redialling this long is treated as one that
        /// is not coming back: the guard stops waiting for it and listens to
        /// the microphone instead. Without this a phone left recording offline
        /// would hold its meeting open for ever, which is the failure the
        /// guard exists to end. The desktop's `RECONNECTING_PROMPT_MS`.
        public var reconnectingLimit: TimeInterval
        /// RMS level (0…1, as `AudioCapture` reports it) at or above which a
        /// chunk counts as someone speaking, when the microphone is the only
        /// evidence there is. −40 dBFS: speech across a table sits well above
        /// it and a still room below it. Deliberately low — a door, a cough or
        /// a fan near the phone each restart the clock, and that is the right
        /// way to be wrong.
        public var speechLevel: Float

        public init(
            promptAfter: TimeInterval = 15 * 60,
            grace: TimeInterval = 2 * 60,
            trimMarginMs: UInt64 = 30_000,
            reconnectingLimit: TimeInterval = 60 * 60,
            speechLevel: Float = 0.01
        ) {
            self.promptAfter = promptAfter
            self.grace = grace
            self.trimMarginMs = trimMarginMs
            self.reconnectingLimit = reconnectingLimit
            self.speechLevel = speechLevel
        }

        public static let standard = Config()
    }

    /// The live transcript's side of the meeting, as the guard needs it.
    public enum Link: Sendable, Equatable {
        /// Words are arriving, or about to (the first handshake).
        case live
        /// The socket dropped and is being redialled.
        case reconnecting
        /// No transcript will arrive: out of quota, refused, signed out.
        case none
    }

    public struct Conditions: Sendable, Equatable {
        /// Audio is reaching the file: recording, not paused by the person and
        /// not held by the system.
        public var capturing: Bool
        public var link: Link

        public init(capturing: Bool, link: Link) {
            self.capturing = capturing
            self.link = link
        }
    }

    public enum Step: Sendable, Equatable {
        case none
        /// Ask whether the meeting is over.
        case prompt
        /// Someone spoke after the question: take it down.
        case dismiss
        /// Nobody answered: end the meeting.
        case end
    }

    public let config: Config
    public private(set) var conditions: Conditions

    /// Seconds of the meeting the guard has counted — recording time with a
    /// transcript to wait for, or a microphone to listen to.
    private var counted: TimeInterval = 0
    private var seenAt: Date
    /// When the relay started redialling. nil while it is not.
    private var reconnectingSince: Date?
    /// The last words, the last sound over `speechLevel`, and the last time
    /// the person said they are still here — all in counted time.
    private var lastSpeech: TimeInterval = 0
    private var lastSound: TimeInterval = 0
    private var lastAnswer: TimeInterval = 0
    /// When the question was asked, in counted time. nil = not asking.
    private var promptedAt: TimeInterval?
    /// Where in the recording the last sound over `speechLevel` ended.
    private var lastSoundRecordedMs: UInt64?

    public init(config: Config = .standard, conditions: Conditions, now: Date) {
        self.config = config
        self.conditions = conditions
        seenAt = now
        if conditions.link == .reconnecting { reconnectingSince = now }
    }

    /// Whether the question is up.
    public var isPrompting: Bool { promptedAt != nil }

    /// When the meeting ends itself if nobody answers the question, for a
    /// countdown. nil when nothing is being asked, and while the clock is
    /// stopped — a countdown would then be counting something that is not
    /// happening.
    public func autoEndDate(at now: Date) -> Date? {
        guard let asked = promptedAt, isCounting(at: now) else { return nil }
        let behind = now.timeIntervalSince(seenAt)
        return now.addingTimeInterval(max(0, config.grace - (counted - asked) - behind))
    }

    /// Whether the microphone, rather than the transcript, is what the guard
    /// listens to right now.
    public var listensToMicrophone: Bool { listensToMicrophone(at: seenAt) }

    // MARK: events

    /// The meeting's state changed: a pause, a hold, the relay dropping or
    /// coming back. The time up to `now` is counted under the old conditions.
    public mutating func update(_ next: Conditions, at now: Date) {
        advance(to: now)
        guard next != conditions else { return }
        if next.link == .reconnecting {
            if conditions.link != .reconnecting { reconnectingSince = now }
        } else {
            reconnectingSince = nil
        }
        conditions = next
    }

    /// A final segment with words in it arrived.
    public mutating func heardSpeech(at now: Date) {
        advance(to: now)
        lastSpeech = counted
    }

    /// One microphone chunk: its level, and where in the recording it ends.
    /// Always noted, whatever the guard is listening to — a meeting that runs
    /// out of quota mid-way is judged on the sound that came before, too.
    public mutating func heardAudio(level: Float, recordedMs: UInt64, at now: Date) {
        guard level >= config.speechLevel else { return }
        advance(to: now)
        lastSound = counted
        lastSoundRecordedMs = recordedMs
    }

    /// The person answered "keep recording".
    public mutating func keepRecording(at now: Date) {
        advance(to: now)
        lastAnswer = counted
        promptedAt = nil
    }

    /// What to do at `now`. Call it every few seconds; it is cheap, and a call
    /// that arrives late (the process was held up) only asks late.
    public mutating func tick(at now: Date) -> Step {
        advance(to: now)
        let activity = lastActivity(at: now)
        if let asked = promptedAt {
            if activity > asked {
                promptedAt = nil
                return .dismiss
            }
            guard isCounting(at: now) else { return .none }
            return counted - asked >= config.grace ? .end : .none
        }
        guard isCounting(at: now), counted - activity >= config.promptAfter else { return .none }
        promptedAt = counted
        return .prompt
    }

    // MARK: the cut

    /// How much of the recording to keep when the guard ends the meeting, on
    /// the recording's own timeline: up to the last words plus the margin.
    /// When the microphone was the evidence, the last sound over the threshold
    /// counts as well — the transcript stopped before the talking did, and the
    /// recording is the only copy of what was said after it.
    ///
    /// nil when there is nothing to anchor a cut to: nobody was transcribed
    /// and nothing was heard. The whole recording is kept then. Losing an
    /// untranscribed meeting to a cut placed at zero would be the one outcome
    /// worse than a long file.
    public func keepMs(segments: [TranscriptSegment]) -> UInt64? {
        var last = Self.lastSpokenMs(segments)
        if listensToMicrophone, let sound = lastSoundRecordedMs {
            last = max(last ?? 0, sound)
        }
        return last.map { $0 + config.trimMarginMs }
    }

    /// The end of the last final segment with words in it.
    public static func lastSpokenMs(_ segments: [TranscriptSegment]) -> UInt64? {
        segments
            .filter { $0.isFinal && !$0.id.hasSuffix("-tail") && Self.hasWords($0) }
            .map(\.endMs).max()
    }

    /// Whether a transcript update is words: a final segment that says
    /// something. A growing tail is not — it is replaced, and its last word
    /// may be the relay guessing at noise.
    public static func isSpeech(_ segment: TranscriptSegment) -> Bool {
        segment.isFinal && !segment.id.hasSuffix("-tail") && hasWords(segment)
    }

    private static func hasWords(_ segment: TranscriptSegment) -> Bool {
        !segment.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // MARK: the clock

    /// Move the guard's clock to `now`. Time only counts while the meeting is
    /// capturing and there is something to listen for.
    private mutating func advance(to now: Date) {
        let elapsed = now.timeIntervalSince(seenAt)
        guard elapsed > 0 else { return }
        defer { seenAt = now }
        guard conditions.capturing else { return }
        switch conditions.link {
        case .live, .none:
            counted += elapsed
        case .reconnecting:
            // Only the part of the outage past the limit counts.
            guard let since = reconnectingSince else { return }
            let limit = since.addingTimeInterval(config.reconnectingLimit)
            if now > limit { counted += now.timeIntervalSince(max(limit, seenAt)) }
        }
    }

    private func isCounting(at now: Date) -> Bool {
        guard conditions.capturing else { return false }
        return conditions.link != .reconnecting || outageIsOver(at: now)
    }

    /// The relay has been redialling for longer than the guard will wait.
    private func outageIsOver(at now: Date) -> Bool {
        guard conditions.link == .reconnecting, let since = reconnectingSince else { return false }
        return now.timeIntervalSince(since) >= config.reconnectingLimit
    }

    private func lastActivity(at now: Date) -> TimeInterval {
        let heard = listensToMicrophone(at: now) ? max(lastSpeech, lastSound) : lastSpeech
        return max(heard, lastAnswer)
    }

    private func listensToMicrophone(at now: Date) -> Bool {
        switch conditions.link {
        case .live: return false
        case .none: return true
        case .reconnecting: return outageIsOver(at: now)
        }
    }
}
