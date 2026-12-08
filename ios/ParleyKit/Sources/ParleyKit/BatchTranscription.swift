import Foundation

/// Hosted batch transcription through Parley Cloud (`POST /stt/batch`).
///
/// The desktop already walks this endpoint in `src-tauri/src/replay.rs`
/// (`parley_batch`); this is the same four steps in Swift — upload, poll, fetch,
/// delete — so an imported file transcribes identically on the phone and on the
/// Mac. Where the two could drift the Rust is the reference: the token grouping
/// below is a line-for-line port of `group_tokens`, and the poll cadence and cap
/// are the same numbers.

// MARK: wire shapes

/// One token from the cloud transcript, in Parley's own token shape
/// (`?format=parley`: `text`, `start_ms`, `end_ms`, `speaker`, `language`,
/// `confidence`). The decoder stays permissive on purpose — `speaker` may be
/// absent, or written as a string rather than a number (see `SpeakerId` in
/// `replay.rs`) — because a token that decodes strictly would decode nothing
/// at all.
public struct BatchToken: Decodable, Equatable, Sendable {
    public let text: String
    public let startMs: UInt64
    public let endMs: UInt64
    /// `nil` means the token carried no speaker — which is not the same as
    /// speaker 0. `groupBatchTokens` keeps such tokens in the current run.
    public let speaker: Int?

    public init(text: String, startMs: UInt64, endMs: UInt64, speaker: Int?) {
        self.text = text
        self.startMs = startMs
        self.endMs = endMs
        self.speaker = speaker
    }

    /// The timing keys are snake_case on the wire (`start_ms`, exactly what
    /// `replay.rs` reads). This
    /// decoder used to read `startMs`, which is never sent: every token fell back
    /// to 0, so every batch-transcribed recording — an import, or a meeting whose
    /// live transcript was backfilled — synced with all of its lines at 00:00
    /// (issue #576). The camelCase spelling is still accepted as a fallback.
    enum CodingKeys: String, CodingKey {
        case text, speaker
        case startMs = "start_ms"
        case endMs = "end_ms"
        case camelStartMs = "startMs"
        case camelEndMs = "endMs"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        startMs = Self.millis(c, .startMs) ?? Self.millis(c, .camelStartMs) ?? 0
        endMs = Self.millis(c, .endMs) ?? Self.millis(c, .camelEndMs) ?? 0
        // `decode` rather than `decodeIfPresent`: an absent key and a key of the
        // wrong type both need to fall through, and only the last fall-through
        // means "no speaker".
        if let n = try? c.decode(Int.self, forKey: .speaker) {
            speaker = n
        } else if let s = try? c.decode(String.self, forKey: .speaker) {
            // A string speaker that isn't a number is treated as 0, matching the
            // Rust's `parse().unwrap_or(0)` — an unparseable label still means
            // "somebody spoke", so dropping the token would lose words.
            speaker = Int(s.trimmingCharacters(in: .whitespaces)) ?? 0
        } else {
            speaker = nil
        }
    }

    /// A timestamp the provider may write as an integer or as a fractional
    /// number of milliseconds; `nil` when the key is absent or not a number, so
    /// the caller can try the other spelling. One odd token must not fail the
    /// whole response.
    private static func millis(
        _ c: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys
    ) -> UInt64? {
        if let n = try? c.decode(UInt64.self, forKey: key) { return n }
        if let d = try? c.decode(Double.self, forKey: key), d.isFinite, d >= 0 {
            return UInt64(d)
        }
        return nil
    }
}

public struct BatchTranscriptResponse: Decodable, Sendable {
    /// The `format` the transcript route is asked for: Parley's own token
    /// shape rather than whatever the recognizer behind the service returns.
    public static let format = "parley"

    public let tokens: [BatchToken]

    public init(tokens: [BatchToken]) { self.tokens = tokens }

    enum CodingKeys: String, CodingKey { case tokens }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tokens = try c.decodeIfPresent([BatchToken].self, forKey: .tokens) ?? []
    }
}

/// A job's state as the cloud reports it. `status` is left as the raw string
/// rather than an enum: the cloud normalizes several upstream vocabularies into
/// `queued` / `processing` / `completed` / `error`, and a value we don't know
/// yet has to read as "still working", not as a decode failure.
public struct BatchJobStatus: Decodable, Sendable {
    public let status: String
    public let errorMessage: String?
    public let durationMs: UInt64?

    public init(status: String, errorMessage: String? = nil, durationMs: UInt64? = nil) {
        self.status = status
        self.errorMessage = errorMessage
        self.durationMs = durationMs
    }
}

// MARK: service

/// The four calls `BatchTranscriber` needs. `CloudClient` conforms; tests use a
/// fake. Splitting them out keeps the polling loop testable without a network —
/// this package has no URL-protocol stubbing and does not want any.
public protocol BatchTranscriptionService: Sendable {
    /// `terms` biases recognition toward the user's own words, the batch
    /// counterpart of the streaming `hints.terms`. `audioDurationMs`, when
    /// known, travels as `X-Parley-Audio-Duration-Ms` so the cloud can refuse
    /// a recording past `HostedUploadLimit` before transcribing it.
    func startBatchJob(
        audio: Data, diarization: Bool, languages: [String], terms: [String],
        audioDurationMs: Int64?
    ) async throws -> String
    func batchJobStatus(id: String) async throws -> BatchJobStatus
    func batchTranscript(id: String) async throws -> BatchTranscriptResponse
    /// Best effort, and deliberately not `throws`: by the time this runs the
    /// transcript is already in hand, so a failed cleanup must not fail the
    /// transcription.
    func deleteBatchJob(id: String) async
}

// MARK: limits

/// The longest recording hosted transcription accepts as one upload: 2.5 h.
/// Mirrors the server's `MAX_UPLOAD_AUDIO_SECONDS` — past it `POST /stt/batch`
/// answers 413 `audio_too_long` — and the desktop's `HOSTED_MAX_UPLOAD_SECONDS`.
/// An import past it is refused when the file is picked; a batch upload past
/// it is refused before a byte is sent (`BatchTranscriber.transcribe`).
/// Exactly the limit is allowed.
public enum HostedUploadLimit {
    public static let maxUploadSeconds: Double = 9000

    /// Whether `seconds` is past the limit. Unknown (nil, not finite) is not:
    /// the server is the judge then.
    public static func exceeds(seconds: Double?) -> Bool {
        guard let seconds, seconds.isFinite else { return false }
        return seconds > maxUploadSeconds
    }

    /// `exceeds(seconds:)` for a length in whole milliseconds.
    public static func exceeds(durationMs: Int64?) -> Bool {
        guard let durationMs else { return false }
        return durationMs > Int64(maxUploadSeconds) * 1000
    }
}

// MARK: errors

/// Failures that belong to the job rather than to the HTTP call. Transport and
/// status-code failures still surface as `CloudError` — see
/// `CloudError.batchTranscriptionMessage` for the user-facing wording of those.
public enum BatchTranscriptionError: Error, Equatable, LocalizedError {
    /// The cloud reported `status: "error"`; the payload is its `errorMessage`.
    case jobFailed(String)
    /// The poll cap was exhausted with the job still unsettled.
    case timedOut
    /// The audio is longer than `HostedUploadLimit` allows, so it was never
    /// uploaded. Final: the same audio is too long on every later try.
    case tooLong

    public var errorDescription: String? { message }

    /// The message to put in front of the user, localized.
    public var message: String {
        switch self {
        case .jobFailed(let reason):
            return String(
                format: String(localized: "Transcription failed: %@", bundle: .module), reason)
        case .timedOut:
            return String(localized: "Transcription timed out.", bundle: .module)
        case .tooLong:
            return Self.tooLongMessage
        }
    }

    /// What a recording past `HostedUploadLimit` is told, whether this client
    /// measured it or the cloud answered 413 `audio_too_long`.
    public static var tooLongMessage: String {
        String(
            localized:
                "This recording is longer than 2.5 hours and can't be uploaded. Trim it or split it into shorter parts, then try again.",
            bundle: .module)
    }

    /// What a saved recording says once hosted transcription has refused to
    /// re-transcribe it as too long — its own transcript stays as it is.
    public static var tooLongToTranscribeMessage: String {
        String(
            localized: "This recording is longer than 2.5 hours and can't be transcribed.",
            bundle: .module)
    }

    /// Whether `error` is hosted transcription refusing a recording as longer
    /// than it takes: this client's own check (`.tooLong`) or the cloud's 413
    /// `audio_too_long`. The plain 413 byte cap is not this.
    public static func isTooLongRefusal(_ error: Error) -> Bool {
        if let batch = error as? BatchTranscriptionError, batch == .tooLong { return true }
        return (error as? CloudError)?.isAudioTooLong == true
    }
}

/// The saved recordings hosted transcription has refused for good as too long,
/// so a recording's screen can say why it was never re-transcribed: the queue
/// forgets the request the moment it is refused. Persisted by the app beside
/// its re-transcription ledger.
public struct TranscriptionRefusals: Codable, Equatable, Sendable {
    public private(set) var tooLong: Set<String> = []

    public init() {}

    public func isRefusedTooLong(_ id: String) -> Bool { tooLong.contains(id) }

    public mutating func markTooLong(_ id: String) { tooLong.insert(id) }

    /// The recording got a transcript after all, or is gone.
    public mutating func forget(_ id: String) { tooLong.remove(id) }
}

extension CloudError {
    /// Turn a failed batch request into something the user can act on. These
    /// strings land in an alert, so each one names the next step: the status is
    /// what distinguishes "your session died" from "you're out of quota" from
    /// "this file is simply too big", and those need different actions.
    /// Unrecognized statuses keep the cloud's own `{"error": …}` code so a bug
    /// report still carries detail. Ported from `parley_batch_error` in
    /// `src-tauri/src/replay.rs`.
    public var batchTranscriptionMessage: String {
        switch status {
        case 401:
            return String(
                localized: "Sign in to Parley Cloud to transcribe recordings.", bundle: .module)
        case 402:
            return String(
                localized:
                    "Your monthly hosted transcription quota is used up — upgrade your plan or wait for it to reset.",
                bundle: .module)
        // The cloud caps how many transcriptions one account can have in flight,
        // counting live meetings too — so this usually means "you're recording
        // right now", which is a wait, not a failure.
        case 429:
            return String(
                localized:
                    "Too many transcriptions running at once — wait for a meeting or an earlier upload to finish, then try again.",
                bundle: .module)
        // 413 is two refusals: `audio_too_long` (past 2.5 h) and the byte cap.
        case 413 where isAudioTooLong:
            return BatchTranscriptionError.tooLongMessage
        case 413:
            return String(
                localized:
                    "This recording is too large for hosted transcription — split it into shorter files and upload them separately.",
                bundle: .module)
        case 502:
            return String(
                localized:
                    "Parley Cloud couldn't reach the transcription service — try again in a few minutes.",
                bundle: .module)
        default:
            let code = errorCodeFromBody
            if code.isEmpty {
                return String(
                    format: String(
                        localized: "Hosted transcription failed (HTTP %lld)", bundle: .module),
                    Int64(status))
            }
            return String(
                format: String(
                    localized: "Hosted transcription failed (HTTP %lld): %@", bundle: .module),
                Int64(status), code)
        }
    }

    /// `message` is the raw response body. The cloud answers errors with
    /// `{"error": "some_code"}`; anything else (an HTML error page, an empty
    /// body) yields "" and the caller falls back to the bare status.
    /// The cloud's `{ "error" }` for a batch upload past `HostedUploadLimit`.
    static let audioTooLongCode = "audio_too_long"

    /// A 413 `audio_too_long`: the audio is longer than hosted transcription
    /// accepts, as opposed to the plain 413 byte cap.
    public var isAudioTooLong: Bool { status == 413 && code == Self.audioTooLongCode }

    private var errorCodeFromBody: String {
        guard let data = message.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let code = obj["error"] as? String
        else { return "" }
        return code
    }
}

// MARK: grouping

/// Group a flat token stream into speaker runs. A change of speaker closes the
/// current run and starts a new one; whitespace is preserved as the provider
/// supplies it. Empty / whitespace-only runs are dropped.
///
/// Port of `group_tokens` in `src-tauri/src/replay.rs` — behaviour must match it
/// exactly, or the same file transcribed on the phone and on the Mac would come
/// back split into different speakers.
public func groupBatchTokens(_ tokens: [BatchToken], source: String) -> [TranscriptSegment] {
    var segments: [TranscriptSegment] = []
    var segIndex = 0

    // -1 is "no run open yet", which is why this is signed and the trailing
    // emit clamps it back to 0.
    var curSpeaker = -1
    var curText = ""
    var curStart: UInt64 = 0
    var curEnd: UInt64 = 0

    func isBlank(_ s: String) -> Bool {
        s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    for tok in tokens {
        // No marker tokens to skip: `?format=parley` never carries any.

        // Tokens without a speaker (e.g. some punctuation/spacing tokens) should
        // stay in the CURRENT speaker's run — snapping them to speaker 0 would
        // close the run and fragment the transcript into spurious extra speakers.
        let spk: Int
        if let s = tok.speaker {
            spk = s
        } else if curSpeaker >= 0 {
            spk = curSpeaker
        } else {
            spk = 0
        }

        if curSpeaker == -1 {
            curSpeaker = spk
            curStart = tok.startMs
        } else if spk != curSpeaker {
            if !isBlank(curText) {
                segments.append(
                    TranscriptSegment(
                        id: "\(source)-\(segIndex)", source: source, speaker: curSpeaker,
                        text: curText, isFinal: true, startMs: curStart, endMs: curEnd))
                segIndex += 1
            }
            curSpeaker = spk
            curText = ""
            curStart = tok.startMs
        }
        curText += tok.text
        curEnd = tok.endMs
    }

    if !isBlank(curText) {
        segments.append(
            TranscriptSegment(
                id: "\(source)-\(segIndex)", source: source, speaker: max(curSpeaker, 0),
                text: curText, isFinal: true, startMs: curStart, endMs: curEnd))
    }

    return segments
}

// MARK: the transcriber

public struct BatchTranscriptionResult: Sendable {
    public let segments: [TranscriptSegment]
    public let durationMs: UInt64

    public init(segments: [TranscriptSegment], durationMs: UInt64) {
        self.segments = segments
        self.durationMs = durationMs
    }
}

/// Drives one hosted transcription from raw bytes to grouped segments.
///
/// The cadence — sleep first, then poll, 1500 ms apart, at most 800 times — is
/// the desktop's, which puts the ceiling a little over 20 minutes of waiting.
///
/// Given a `BatchResume`, the job id is written down as soon as the upload is
/// accepted and read back on the next attempt for the same key: a job that is
/// still on the server is polled again rather than paid for twice. iOS cuts a
/// poll loop short whenever the app is suspended, so for a long recording the
/// first attempt rarely sees its own job finish.
public struct BatchTranscriber: Sendable {
    /// iOS records one mixed stream, so every segment a phone produces carries
    /// this source (see the doc comment on `TranscriptSegment`).
    public static let source = "mix"

    private let service: any BatchTranscriptionService
    private let pollInterval: Duration
    private let maxPolls: Int
    private let now: @Sendable () -> Date

    public init(
        service: BatchTranscriptionService,
        pollInterval: Duration = .milliseconds(1500),
        maxPolls: Int = 800,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.service = service
        self.pollInterval = pollInterval
        self.maxPolls = maxPolls
        self.now = now
    }

    /// Upload (or resume) → poll → fetch → group → best-effort delete.
    ///
    /// `audioDurationMs` is the audio's length when the caller knows it: past
    /// `HostedUploadLimit` this throws `BatchTranscriptionError.tooLong` before
    /// touching the network; otherwise it travels with the upload.
    public func transcribe(
        audio: Data, diarization: Bool = true, languages: [String] = [], terms: [String] = [],
        resume: BatchResume? = nil, audioDurationMs: Int64? = nil
    ) async throws -> BatchTranscriptionResult {
        if HostedUploadLimit.exceeds(durationMs: audioDurationMs) {
            throw BatchTranscriptionError.tooLong
        }
        if let resume, let result = try await resumed(audio: audio, resume: resume) {
            return result
        }
        let jobId = try await service.startBatchJob(
            audio: audio, diarization: diarization, languages: languages, terms: terms,
            audioDurationMs: audioDurationMs.flatMap { $0 >= 0 ? $0 : nil })
        if let resume {
            resume.store.save(
                BatchJobRecord(jobId: jobId, audioBytes: audio.count, createdAt: now()),
                for: resume.key)
        }
        return try await collect(jobId: jobId, resume: resume)
    }

    /// The job a previous attempt left behind, carried to the end — or `nil`
    /// when there is none worth trying, or the server no longer has it (404)
    /// or reports it failed, in which case the caller uploads afresh. Any
    /// other failure (no network, the task cancelled again) is thrown with the
    /// record kept, so the attempt after this one can try the same job.
    private func resumed(audio: Data, resume: BatchResume) async throws
        -> BatchTranscriptionResult?
    {
        guard let record = resume.store.job(for: resume.key) else { return nil }
        guard record.isResumable(audioBytes: audio.count, now: now()) else {
            resume.store.clear(resume.key)
            return nil
        }
        do {
            return try await collect(jobId: record.jobId, resume: resume)
        } catch let error as CloudError where error.status == 404 {
            resume.store.clear(resume.key)
            return nil
        } catch BatchTranscriptionError.jobFailed {
            return nil
        }
    }

    /// Poll a created job to completion, fetch and group its transcript, and
    /// forget it. A job that reports `error` is forgotten too: it will never
    /// produce a transcript, and the next attempt should upload.
    private func collect(jobId: String, resume: BatchResume?) async throws
        -> BatchTranscriptionResult
    {
        let audioDurationMs: UInt64
        do {
            audioDurationMs = try await poll(jobId: jobId)
        } catch let error as BatchTranscriptionError {
            if case .jobFailed = error, let resume { resume.store.clear(resume.key) }
            throw error
        }

        let transcript = try await service.batchTranscript(id: jobId)
        if let resume { resume.store.clear(resume.key) }

        // Fire and forget so the cloud isn't left holding the audio.
        await service.deleteBatchJob(id: jobId)

        let segments = groupBatchTokens(transcript.tokens, source: Self.source)
        // The job's own duration can undershoot the transcript (a trailing token
        // may end past it) and can be absent entirely, so take whichever is
        // longer — same reconciliation the Rust does.
        let durationMs = max(segments.map(\.endMs).max() ?? 0, audioDurationMs)

        return BatchTranscriptionResult(segments: segments, durationMs: durationMs)
    }

    /// The job's reported audio duration once it has completed.
    ///
    /// The cloud normalizes upstream states into the four handled here, so a
    /// status we don't recognize is treated as "still working" rather than a
    /// hard failure.
    private func poll(jobId: String) async throws -> UInt64 {
        for _ in 0..<maxPolls {
            try await Task.sleep(for: pollInterval)
            let job = try await service.batchJobStatus(id: jobId)
            switch job.status {
            case "completed":
                return job.durationMs ?? 0
            case "error":
                throw BatchTranscriptionError.jobFailed(job.errorMessage ?? "unknown error")
            default:
                continue
            }
        }
        throw BatchTranscriptionError.timedOut
    }
}
