import Foundation
import ParleyKit

/// Owns one live recording. Finished audio is first moved to Application
/// Support, then synced with the desktop's audio-first contract. A failed or
/// interrupted upload remains in the on-device queue until it succeeds.
///
/// The queue is not live-only: an imported audio file, once decoded and
/// batch-transcribed, is filed through `fileImported` and rides the exact same
/// persist → upload → push → share → delete-manifest path. Both sources are
/// retried by the same `syncPending`, so an import that loses the network is no
/// more lost than a meeting that does.
final class MeetingUploader {
    let id = UUID().uuidString.lowercased()
    private let startedAt = Date()
    private var encoder: OggOpusEncoder?
    private var fileHandle: FileHandle?
    private let fileURL: URL
    private var samplesFed: Int = 0
    private let queue = DispatchQueue(label: "parley.recorder")

    init() throws {
        fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("parley-recording-\(id).ogg")
        FileManager.default.createFile(atPath: fileURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: fileURL)
        fileHandle = handle
        encoder = try OggOpusEncoder { page in
            try? handle.write(contentsOf: page)
        }
    }

    func append(_ samples: [Int16]) {
        queue.async { [self] in
            samplesFed += samples.count
            encoder?.append(samples)
        }
    }

    var durationMs: Double {
        Double(samplesFed) / Double(OggOpusEncoder.sampleRate) * 1000
    }

    /// The user threw the meeting away: close the encoder and delete the audio
    /// file so nothing is left to upload. Not persisted to the pending queue,
    /// so `syncPending` never resurrects it.
    func abandon() {
        queue.sync { [self] in
            encoder = nil
            try? fileHandle?.close()
            fileHandle = nil
            try? FileManager.default.removeItem(at: fileURL)
        }
    }

    /// Shorter than this and there is no meeting to keep. Shared with the
    /// import path so a picked file is judged by the same bar a live recording
    /// is — and so the two can never drift apart.
    static let minimumDurationMs: Double = 2_000

    /// What a finished upload left in the cloud.
    ///
    /// More than the org name it started as: the filing suggestion runs against
    /// the recording that just landed, so it needs the id to write back to and
    /// the name and folder the recording actually carries — which is the state
    /// its suggestion is accepted against.
    struct Outcome: Sendable {
        let recordingId: String
        /// The name the recording landed under: the clock name for a live
        /// meeting (`title(for:)`), the file's own name for an import.
        let title: String
        /// The personal folder it landed in; nil = the personal root.
        let folderId: String?
        var sharedToOrgName: String?
    }

    /// What one pass over the upload queue did.
    ///
    /// `@unchecked Sendable` for the one field that cannot be checked: `Error`
    /// carries no `Sendable` conformance, and this value crosses from the pass
    /// back to the main actor. Everything that reaches it is an immutable value
    /// — `CloudError`, `CancellationError`, or a finished `NSError` out of
    /// `URLSession` — so there is nothing here for two threads to disagree
    /// about.
    struct SyncResult: @unchecked Sendable {
        let uploaded: Int
        /// Manifests whose audio was already gone, dropped rather than left at
        /// the head of the queue. See `hasAudio`. Nothing with audio is ever
        /// counted here: a refused recording is parked, not discarded.
        let discarded: Int
        /// Entries the server refused on this pass, set aside with their audio
        /// (`UploadParking`) so the queue behind them keeps moving.
        let parked: Int
        let remaining: Int
        /// Why the pass stopped short, if it did; nil when it reached the end.
        /// Kept rather than swallowed so a caller has something true to say
        /// about a queue that is not draining.
        let failure: Error?
    }

    fileprivate struct PendingUpload: Codable {
        let id: String
        let startedAt: Date
        let durationMs: Double
        let segments: [TranscriptSegment]
        let defaultSave: SaveDestination
        /// Desktop's `RecordingMeta.source`: `"live"` for a meeting recorded on
        /// this phone, `"upload"` for an imported file. Drives the LIVE/UPLOAD
        /// badge in the library, on both platforms.
        let source: String
        /// The name the user should recognise. nil means "no name of its own",
        /// which is every live recording — those are named by the clock at
        /// upload time so a queued recording is stamped when it was made.
        let title: String?
        /// When this entry entered the queue. Nil on a manifest written before
        /// the field existed, which reads as `startedAt` — close enough for the
        /// only question asked of it, "has this waited more than a day?".
        var queuedAt: Date?
        /// Failed attempts in a row, and the code of the last one. Reset by
        /// nothing but success, which removes the manifest altogether.
        ///
        /// Kept on the entry rather than in a side table because the question
        /// they answer — "is *this* recording stuck?" (`sync_failed`) — is about
        /// the entry, and a side table would outlive entries it no longer has.
        var failureCount: Int = 0
        var lastError: String?
        /// Set when the server refused the upload itself (a 4xx that no later
        /// action clears — see `UploadFailureDisposition`). The entry keeps its
        /// audio and waits on `UploadParking`'s ladder instead of guarding the
        /// head of the queue. Nil for an entry that has only ever failed on
        /// the network, or never failed at all.
        var parking: UploadParking?
        /// When a background transfer landed this entry's audio on the server
        /// (parley#727). Set by `markAudioUploaded` from the session delegate,
        /// possibly in a process that was relaunched just to hear about it, so
        /// the next attempt skips the PUT and only makes the follow-up calls.
        /// Nil until then — and on every manifest written before it existed.
        var audioUploadedAt: Date?
        /// The user named the meeting, or picked its folder, on the live screen
        /// while it was recording. The title is in `title` and the folder in
        /// `defaultSave` either way; these only say the choice was theirs, so
        /// the filing pass does not propose over it (`FilingPass`). False on an
        /// import and on every manifest written before they existed.
        var namedByUser = false
        var filedByUser = false
        /// The context the meeting was prepared with — a meeting draft's, when
        /// it was started from one (`MeetingRecorder.meetingContext`). Lands
        /// in the recording's `meetingContext`. Nil on an import, on a meeting
        /// started from the record button, and on every manifest written
        /// before it existed; all of those save "".
        var meetingContext: String?
        /// The agenda as the meeting left it — a draft's todos, ticked during
        /// the meeting (`MeetingRecorder.agenda`). Lands in the recording's
        /// `agenda`. Nil when there was none, and on older manifests.
        var agenda: [AgendaItem]?
        /// A multipart upload of this entry's audio in progress (parley#755):
        /// audio over `MultipartUploadPlan.threshold` goes up in parts, each its
        /// own background transfer, and this is how a relaunched app knows
        /// which parts have landed. Nil for audio sent in one piece, and once
        /// the parts have been stitched together (`audioUploadedAt` is set).
        var multipart: MultipartUploadPlan.State?

        /// Both new fields decode with a default, because this manifest is
        /// written to disk and read back by a *later build of the app*. Someone
        /// can update Parley with recordings still sitting in the queue, and a
        /// manifest written before imports existed has neither key. Failing to
        /// decode would drop that recording on the floor for good — so an old
        /// manifest reads as exactly what it was: a clock-named live recording.
        enum CodingKeys: String, CodingKey {
            case id, startedAt, durationMs, segments, defaultSave, source, title
            case queuedAt, failureCount, lastError, parking, audioUploadedAt, multipart
            case namedByUser, filedByUser, meetingContext, agenda
        }

        init(
            id: String,
            startedAt: Date,
            durationMs: Double,
            segments: [TranscriptSegment],
            defaultSave: SaveDestination,
            source: String,
            title: String?,
            queuedAt: Date? = Date()
        ) {
            self.id = id
            self.startedAt = startedAt
            self.durationMs = durationMs
            self.segments = segments
            self.defaultSave = defaultSave
            self.source = source
            self.title = title
            self.queuedAt = queuedAt
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decode(String.self, forKey: .id)
            startedAt = try container.decode(Date.self, forKey: .startedAt)
            durationMs = try container.decode(Double.self, forKey: .durationMs)
            segments = try container.decode([TranscriptSegment].self, forKey: .segments)
            defaultSave = try container.decode(SaveDestination.self, forKey: .defaultSave)
            source = try container.decodeIfPresent(String.self, forKey: .source) ?? "live"
            title = try container.decodeIfPresent(String.self, forKey: .title)
            queuedAt = try container.decodeIfPresent(Date.self, forKey: .queuedAt)
            failureCount = try container.decodeIfPresent(Int.self, forKey: .failureCount) ?? 0
            lastError = try container.decodeIfPresent(String.self, forKey: .lastError)
            parking = try container.decodeIfPresent(UploadParking.self, forKey: .parking)
            audioUploadedAt = try container.decodeIfPresent(Date.self, forKey: .audioUploadedAt)
            namedByUser = try container.decodeIfPresent(Bool.self, forKey: .namedByUser) ?? false
            filedByUser = try container.decodeIfPresent(Bool.self, forKey: .filedByUser) ?? false
            meetingContext = try container.decodeIfPresent(String.self, forKey: .meetingContext)
            // `try?`, like `multipart`: an agenda this build cannot read is
            // dropped rather than costing the whole manifest, and the meeting.
            agenda = (try? container.decodeIfPresent([AgendaItem].self, forKey: .agenda)) ?? nil
            // `try?`: a state this build cannot read restarts the upload rather
            // than losing the recording to a decoding error.
            multipart = (try? container.decodeIfPresent(
                MultipartUploadPlan.State.self, forKey: .multipart)) ?? nil
        }

        /// The name this recording lands under.
        var displayTitle: String { title ?? MeetingUploader.title(for: startedAt) }
    }

    /// A finished recording that is safe in the on-device queue, waiting for
    /// its first upload attempt.
    struct Queued: @unchecked Sendable {
        fileprivate let pending: PendingUpload
        var id: String { pending.id }
    }

    /// Finalize the Ogg stream and place it in the durable queue — always,
    /// signed in or not, online or not. Nothing about the network or the
    /// account decides whether a meeting is kept; it only decides when it
    /// reaches the cloud. Files are deleted only after every cloud step
    /// succeeds, or when the user deletes the recording.
    ///
    /// nil means the recording was too short to keep.
    ///
    /// `title`: the name typed on the live screen, if any — nil or blank lands
    /// the recording under its clock name. `filedByUser`: `defaultSave` is the
    /// folder the user picked there rather than the app's default.
    /// `meetingContext`: what the meeting was prepared with (a draft's
    /// context), saved into the recording's meta; blank saves "".
    func finishAndQueue(
        segments: [TranscriptSegment],
        defaultSave: SaveDestination,
        title: String? = nil,
        filedByUser: Bool = false,
        meetingContext: String = "",
        agenda: [AgendaItem] = []
    ) async throws -> Queued? {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async { [self] in
                encoder?.finalize()
                try? fileHandle?.close()
                continuation.resume()
            }
        }

        guard durationMs >= Self.minimumDurationMs else {
            try? FileManager.default.removeItem(at: fileURL)
            return nil
        }

        let named = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var pending = PendingUpload(
            id: id,
            startedAt: startedAt,
            durationMs: durationMs,
            segments: segments.filter { $0.isFinal && !$0.id.hasSuffix("-tail") },
            defaultSave: defaultSave,
            source: "live",
            title: named.isEmpty ? nil : named)
        pending.namedByUser = !named.isEmpty
        pending.filedByUser = filedByUser
        if !meetingContext.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            pending.meetingContext = meetingContext
        }
        let items = agenda.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if !items.isEmpty { pending.agenda = items }
        try Self.persist(pending, audioAt: fileURL)
        // Saved on the phone is saved: whatever the upload does next, the
        // meeting is safe and the queue will deliver it.
        GettingStartedStore.markSoon(.recorded)
        return Queued(pending: pending)
    }

    /// The first upload attempt for a recording `finishAndQueue` just filed.
    /// A failure leaves it in the queue exactly as a failed retry would.
    static func upload(_ queued: Queued, cloud: CloudClient, orgs: [CloudOrg]) async throws
        -> Outcome
    {
        try await uploadCountingFailure(queued.pending, cloud: cloud, orgs: orgs)
    }

    /// File an imported recording — audio that was decoded and batch-transcribed
    /// elsewhere (`RecordingImporter`) rather than captured live.
    ///
    /// Deliberately the same three moves as `finishAndUpload`: persist the
    /// manifest and the Ogg into Application Support first, then upload. If any
    /// cloud step fails the entry survives in the queue and `syncPending` picks
    /// it up on the next foregrounding — an import is no more losable than a
    /// meeting. `ogg` is *moved* out of its temp location, not copied.
    ///
    /// nil means the audio was too short to be worth keeping, matching
    /// `finishAndUpload`; the file is discarded in that case.
    static func fileImported(
        oggAt ogg: URL,
        durationMs: Double,
        segments: [TranscriptSegment],
        title: String,
        cloud: CloudClient,
        defaultSave: SaveDestination,
        orgs: [CloudOrg]
    ) async throws -> Outcome? {
        guard durationMs >= minimumDurationMs else {
            try? FileManager.default.removeItem(at: ogg)
            return nil
        }

        // A file whose name is nothing but whitespace would land as a blank row
        // in the library, which reads as a bug. Fall back to the clock name the
        // live path uses — it is at least something the user can place.
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)

        let pending = PendingUpload(
            id: UUID().uuidString.lowercased(),
            startedAt: Date(),
            durationMs: durationMs,
            segments: segments.filter { $0.isFinal && !$0.id.hasSuffix("-tail") },
            defaultSave: defaultSave,
            source: "upload",
            title: trimmed.isEmpty ? nil : trimmed)
        try persist(pending, audioAt: ogg)
        // An import counts as a recording, the same as a live meeting.
        GettingStartedStore.markSoon(.recorded)
        return try await uploadCountingFailure(pending, cloud: cloud, orgs: orgs)
    }

    /// One pass over the upload queue, oldest first.
    ///
    /// A parked entry (one the server refused) is tried only when `trigger`
    /// and its ladder allow it, and its refusal never stops the pass. A
    /// transport failure or a 5xx stops it, because the next entry would fail
    /// the same way. Nothing here deletes audio that has not reached the cloud.
    static func syncPending(
        cloud: CloudClient, orgs: [CloudOrg], trigger: UploadParking.Trigger = .automatic
    ) async -> SyncResult {
        var uploaded = 0
        var discarded = 0
        var parked = 0
        var failure: Error?
        let now = Date()
        passLoop: for item in loadPending() {
            if let parking = item.parking, !parking.isDue(now: now, trigger: trigger) { continue }
            // The manifest outlived its audio — an interrupted `persist`, or
            // the user clearing storage out from under the queue. There is no
            // meeting left to send, and an entry that throws on every pass
            // would hold everything behind it hostage, so drop the manifest.
            guard hasAudio(at: try? audioURL(for: item.id)) else {
                removePending(id: item.id)
                discarded += 1
                continue
            }
            switch await attemptUpload(item, cloud: cloud, orgs: orgs) {
            case .uploaded:
                uploaded += 1
            case .busy:
                continue
            case .parked(let error):
                parked += 1
                failure = error
            case .stopped(let error):
                failure = error
                break passLoop
            }
        }
        // Read back rather than subtracted: `upload` retires an entry itself —
        // to the backfill queue when the transcript came up short — so the only
        // honest count of what is left is the directory's own.
        return SyncResult(
            uploaded: uploaded, discarded: discarded, parked: parked,
            remaining: loadPending().count, failure: failure)
    }

    /// How one queued entry's attempt ended.
    private enum AttemptOutcome {
        case uploaded
        /// Another pass, or the end-of-meeting upload, is already sending it.
        case busy
        /// Refused by the server and set aside with its audio.
        case parked(Error)
        /// Left in place, and the pass should stop here.
        case stopped(Error)
    }

    private static func attemptUpload(
        _ item: PendingUpload, cloud: CloudClient, orgs: [CloudOrg]
    ) async -> AttemptOutcome {
        do {
            _ = try await uploadCountingFailure(item, cloud: cloud, orgs: orgs, isRetry: true)
            return .uploaded
        } catch is UploadInFlight {
            return .busy
        } catch is BackgroundAudioUpload.StillUploading {
            // Handed to the system and still going (or waiting for a network):
            // its completion finishes the entry. Not a failure, and nothing
            // behind it is blocked by a transfer the system is running.
            return .busy
        } catch let error as CloudError
            where UploadFailureDisposition.of(httpStatus: error.status) == .park
        {
            // `noteFailure` has already written the parking onto the entry.
            AppLog.sync.error(
                "upload \(item.id, privacy: .public) parked: http_\(error.status, privacy: .public)")
            DiagnosticsJournal.record("sync_parked_http_\(error.status)", "upload parked, audio kept")
            return .parked(error)
        } catch {
            // Transport, a 5xx, a cancelled pass, or a 4xx somebody's later
            // action clears: the next item would fail the same way.
            return .stopped(error)
        }
    }

    /// Thrown when an entry is already being uploaded by someone else in this
    /// process. Not a failure of the recording, and never counted as one.
    struct UploadInFlight: Error {}

    /// Ids being uploaded right now. The end-of-meeting upload, a
    /// foregrounding and the network coming back can all reach the same entry
    /// within a second; without this the same hour of audio went up twice.
    private static let inFlight = InFlightIds()

    /// Queued entries the server refused, kept with their audio. The library
    /// shows these as "not uploaded" rows.
    struct ParkedSummary: Equatable {
        var count = 0
        /// How many of them are waiting for quota rather than refused outright.
        var waitingForQuota = 0
    }

    /// One recording waiting in the upload queue, as the queue sheet lists it.
    struct QueueItem: Identifiable, Equatable {
        let id: String
        let title: String
        let startedAt: Date
        let durationMs: Double
        /// Nil while it has only ever failed on the network, or not yet tried.
        let parking: UploadParking?
        /// The Ogg on this phone, for the share sheet.
        let audioURL: URL?
    }

    static func queueItems() -> [QueueItem] {
        loadPending().map {
            QueueItem(
                id: $0.id, title: $0.displayTitle, startedAt: $0.startedAt,
                durationMs: $0.durationMs, parking: $0.parking,
                audioURL: try? audioURL(for: $0.id))
        }
    }

    /// Try one queued recording now, whatever its parking says — the user
    /// asked for this one.
    @discardableResult
    static func retry(id: String, cloud: CloudClient, orgs: [CloudOrg]) async -> Bool {
        guard let item = loadPending().first(where: { $0.id == id }),
            hasAudio(at: try? audioURL(for: id))
        else { return false }
        if case .uploaded = await attemptUpload(item, cloud: cloud, orgs: orgs) { return true }
        return false
    }

    /// The user deleted a recording that never reached the cloud: the audio
    /// and the manifest go, and nothing will bring them back. Refused while an
    /// upload of it is in flight, so a delete can never race a send.
    @discardableResult
    static func deleteQueued(id: String) -> Bool {
        guard inFlight.claim(id) else { return false }
        defer { inFlight.release(id) }
        // The system may be reading the Ogg for a background transfer; stop it
        // before the file goes. Fire-and-forget: a transfer that slips through
        // fails on the missing file, and its completion finds no manifest to
        // touch.
        Task { await BackgroundAudioUpload.shared.cancel(id: id) }
        removePending(id: id)
        DiagnosticsJournal.record("sync_deleted_by_user", "queued recording deleted")
        return true
    }

    static var parkedSummary: ParkedSummary {
        loadPending().reduce(into: ParkedSummary()) { summary, item in
            guard let parking = item.parking else { return }
            summary.count += 1
            if parking.reason == .quota { summary.waitingForQuota += 1 }
        }
    }

    static var pendingCount: Int { loadPending().count }

    // MARK: stuck uploads (`sync_failed`)

    /// `upload`, with the failure written onto the entry when it throws.
    ///
    /// Every door into `upload` goes through here — the immediate attempt at
    /// the end of a meeting, the one after an import, and every queued retry —
    /// so "failed three times in a row" counts attempts rather than whichever
    /// of those happened to be the one that noticed. A cancelled pass is not a
    /// failure of the recording and is not counted.
    private static func uploadCountingFailure(
        _ pending: PendingUpload, cloud: CloudClient, orgs: [CloudOrg], isRetry: Bool = false
    ) async throws -> Outcome {
        guard inFlight.claim(pending.id) else { throw UploadInFlight() }
        defer { inFlight.release(pending.id) }
        do {
            return try await upload(pending, cloud: cloud, orgs: orgs, isRetry: isRetry)
        } catch is CancellationError {
            throw CancellationError()
        } catch let handedOff as BackgroundAudioUpload.StillUploading {
            // The caller stopped waiting; the transfer did not stop.
            throw handedOff
        } catch {
            let code = FeedbackErrorCode.of(error)
            noteFailure(id: pending.id, code: code, error: error)
            AppLog.sync.error(
                "upload \(pending.id, privacy: .public) failed: \(code, privacy: .public)")
            DiagnosticsJournal.record("sync_\(code)", "upload failed")
            throw error
        }
    }

    /// Bump the entry's failure count on disk, if it is still queued, and
    /// park it when the server refused the request itself.
    private static func noteFailure(id: String, code: String, error: Error) {
        guard let url = try? manifestURL(for: id),
            let data = try? Data(contentsOf: url),
            var entry = try? JSONDecoder().decode(PendingUpload.self, from: data)
        else { return }
        entry.failureCount += 1
        entry.lastError = code
        if let refusal = error as? CloudError,
            UploadFailureDisposition.of(httpStatus: refusal.status) == .park
        {
            let now = Date()
            entry.parking =
                entry.parking?.refusedAgain(httpStatus: refusal.status, at: now)
                ?? UploadParking(httpStatus: refusal.status, at: now)
        }
        if let updated = try? JSONEncoder().encode(entry) {
            try? updated.write(to: url, options: .atomic)
        }
    }

    /// A queued recording that the app has given enough chances to call it
    /// stuck — see `FeedbackConditions.isSyncStuck`.
    struct StuckUpload: Equatable {
        let id: String
        let durationMs: Double
        let segmentCount: Int
        let failureCount: Int
        let lastError: String?
    }

    /// The queued recordings that are stuck, oldest first. The Sync section in
    /// Settings asks this, because that is where the queue is shown.
    static func stuckUploads(now: Date = Date()) -> [StuckUpload] {
        loadPending()
            .filter {
                FeedbackConditions.isSyncStuck(
                    consecutiveFailures: $0.failureCount, queuedAt: $0.queuedAt ?? $0.startedAt,
                    now: now)
            }
            .map {
                StuckUpload(
                    id: $0.id, durationMs: $0.durationMs,
                    segmentCount: FeedbackConditions.transcriptSegmentCount($0.segments),
                    failureCount: $0.failureCount, lastError: $0.lastError)
            }
    }

    /// The code of the most recent failure anywhere in the queue, for a
    /// report's `syncLastError`. Nil when nothing queued has failed yet.
    static var lastSyncErrorCode: String? {
        loadPending().last(where: { $0.lastError != nil })?.lastError
    }

    /// Whether a queued entry still has an Ogg worth running.
    ///
    /// Both queues read their audio with a hard `try`, so an entry whose file
    /// is gone or truncated to nothing can never run again — and both queues
    /// stop at the first failure, so one of those at the head holds everything
    /// behind it hostage. Android skips and drops them for exactly this reason
    /// and calls it "the same protection `MeetingUploader.drain` gives the
    /// upload queue" (`TranscriptBackfiller.kt`); this is that protection,
    /// which iOS turns out never to have had on either queue.
    private static func hasAudio(at url: URL?) -> Bool {
        guard let url else { return false }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        return size > 0
    }

    /// - Parameter isRetry: this entry has been through the queue before, so
    ///   an earlier attempt may already have pushed the recording — and the
    ///   user may already have renamed, filed or had a suggestion written onto
    ///   it since. See `existingMeta(for:cloud:)`.
    private static func upload(
        _ pending: PendingUpload,
        cloud: CloudClient,
        orgs: [CloudOrg],
        isRetry: Bool = false
    ) async throws -> Outcome {
        let finals = pending.segments
        let personalFolderId = pending.defaultSave.isOrg ? nil : pending.defaultSave.folderId
        let audioFile = try audioURL(for: pending.id)
        let audioBytes = (try? audioFile.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0

        // The audio goes through the background session (parley#727): the
        // system finishes it even if the app is suspended the moment this
        // starts. The queued Ogg *is* the request body, so it is uploaded in
        // place — never moved or deleted while a transfer may be reading it.
        // Re-read from disk rather than from `pending`: a transfer that landed
        // while this pass was getting here has already written it down. First,
        // before anything else talks to the server, so the transfer is in the
        // system's hands as early as possible.
        if !audioAlreadyUploaded(id: pending.id) {
            if MultipartUploadPlan.usesMultipart(bytes: audioBytes) {
                // Over Cloudflare's 100 MB body limit territory (parley#755):
                // in parts, each its own background transfer.
                try await uploadMultipart(
                    id: pending.id, audioFile: audioFile, bytes: audioBytes, cloud: cloud)
            } else {
                try await BackgroundAudioUpload.shared.upload(
                    id: pending.id, fileURL: audioFile,
                    request: cloud.audioUploadRequest(id: pending.id, bytes: audioBytes),
                    bytes: audioBytes)
            }
        }
        // The rest is a handful of small calls. The transfer may have finished
        // with the app in the background and the caller's own grace long
        // spent, so hold the app awake for them.
        let hold = await BackgroundGrace.hold("meeting-upload-finish")
        defer { Task { @MainActor in hold.end() } }

        // A retry that rebuilt the entry from the manifest used to push the
        // clock name and the queued folder straight back over a recording that
        // had moved on — renamed on the Mac, filed, its filing pass spent — and
        // drop `filingSuggested` with them, so the desktop ran a second pass
        // and synced a second title. When the recording is already there, the
        // upload edits only what it owns (the transcript and the audio) inside
        // the copy the cloud holds now.
        let meta: RecordingMeta
        let summary: CloudRecordingSummary
        let fresh = buildSummary(pending: pending, finals: finals, folderId: personalFolderId)
        if isRetry, var existing = try await existingMeta(for: pending.id, cloud: cloud) {
            existing.replaceTranscript(segments: finals, durationMs: pending.durationMs)
            if (existing.raw["audio"] as? String ?? "").isEmpty { existing.raw["audio"] = "audio.ogg" }
            meta = existing
            summary = CloudRecordingSummary(projecting: existing, fallback: fresh)
        } else {
            meta = buildMeta(pending: pending, finals: finals, folderId: personalFolderId)
            summary = fresh
        }

        try await cloud.pushRecording(id: pending.id, summary: summary, meta: meta)

        var outcome = Outcome(
            recordingId: pending.id,
            title: meta.title.isEmpty ? pending.displayTitle : meta.title,
            folderId: pending.defaultSave.isOrg ? nil : meta.folderId,
            sharedToOrgName: nil)
        if pending.defaultSave.isOrg, let orgId = pending.defaultSave.orgId {
            try await cloud.shareRecording(id: pending.id, orgId: orgId, folderId: pending.defaultSave.folderId)
            outcome.sharedToOrgName =
                orgs.first { $0.id == orgId }?.name ?? String(localized: "Organization")
        } else if hasSpokenText(finals) {
            // Name and file it: every door into a personal recording gets the
            // filing pass — a live meeting, an import, a queued upload that
            // finally synced — not only the one with a record screen open to
            // show the card. The pass persists its answer into the meta, so
            // the recording screen offers it whenever this is next opened; the
            // record screen, when it is waiting, joins this same pass.
            //
            // Whatever the user already chose on the live screen is not asked
            // about; both chosen, the pass is skipped (`buildMeta` marks it
            // spent so the desktop does not run one either).
            if !(pending.namedByUser && pending.filedByUser) {
                FilingPass.shared.start(
                    id: pending.id, cloud: cloud,
                    named: pending.namedByUser, filed: pending.filedByUser)
            }
        }

        // The cloud now holds everything, so the *queue's* copy has done its job
        // — unless the transcript that went up does not account for the audio
        // that went with it, in which case the Ogg is the only thing that can
        // still fix it and is handed to the backfill queue instead.
        //
        // What happens to the file after that is `retireAudio`'s decision, not
        // this one's: a phone that keeps its audio moves it into the local
        // store so the meeting can be played back here, and only a phone that
        // does not deletes it.
        let coverage = TranscriptCoverage.report(
            segments: finals, totalMs: UInt64(max(0, pending.durationMs)))
        if coverage.needsBackfill() {
            enqueueBackfill(for: pending, folderId: personalFolderId)
        } else {
            retireAudio(id: pending.id, at: try? audioURL(for: pending.id))
            removePending(id: pending.id)
        }
        return outcome
    }

    // MARK: background transfer bookkeeping (parley#727)

    /// Whether the entry's manifest records a background transfer that landed.
    private static func audioAlreadyUploaded(id: String) -> Bool {
        loadManifest(id: id)?.audioUploadedAt != nil
    }

    private static func loadManifest(id: String) -> PendingUpload? {
        guard let url = try? manifestURL(for: id), let data = try? Data(contentsOf: url) else {
            return nil
        }
        return try? JSONDecoder().decode(PendingUpload.self, from: data)
    }

    /// A background transfer of this entry's audio finished with a 2xx. Called
    /// from the session delegate, in whatever process heard about it. A
    /// manifest that is gone (the entry finished or was deleted) is left gone.
    static func markAudioUploaded(id: String, at date: Date = Date()) {
        guard let url = try? manifestURL(for: id), var entry = loadManifest(id: id) else { return }
        entry.audioUploadedAt = date
        if let data = try? JSONEncoder().encode(entry) {
            try? data.write(to: url, options: .atomic)
        }
    }

    // MARK: multipart audio (parley#755)

    /// Send `audioFile` as a multipart upload, continuing the one recorded on
    /// the entry when it still describes this file, and mark the audio
    /// uploaded once the server has stitched the parts.
    ///
    /// Each part is cut out of the Ogg into its own file (a background session
    /// only uploads from a file) and sent through the same background session
    /// as a whole-file PUT, so a pass that stops waiting (`StillUploading`)
    /// leaves the part to the system exactly as it leaves a whole file, and
    /// the part's completion — written onto the entry by the delegate — is
    /// picked up by the next pass. Refusals end up where the single PUT's do:
    /// `uploadCountingFailure` counts them and parks the entry.
    private static func uploadMultipart(
        id: String, audioFile: URL, bytes: Int, cloud: CloudClient
    ) async throws {
        var restartsLeft = MultipartUploadPlan.restarts
        while true {
            let state = try await multipartState(id: id, bytes: bytes, cloud: cloud)
            do {
                try await sendRemainingParts(id: id, state: state, audioFile: audioFile, cloud: cloud)
                // Re-read: the delegate is what writes the etags down.
                guard let landed = loadManifest(id: id)?.multipart, landed.isComplete,
                    landed.uploadId == state.uploadId
                else { throw CloudError(status: 0, message: "multipart_parts_missing") }
                try await cloud.completeMultipartUpload(
                    id: id, uploadId: landed.uploadId, parts: landed.completionParts)
                updateManifest(id: id) {
                    $0.multipart = nil
                    $0.audioUploadedAt = Date()
                }
                removePartFiles(id: id)
                AppLog.sync.info(
                    "upload \(id, privacy: .public) multipart complete (\(landed.parts.count, privacy: .public) parts)")
                return
            } catch let error as CloudError {
                switch MultipartUploadPlan.refusal(status: error.status, message: error.message) {
                case .restart where restartsLeft > 0:
                    // The server no longer has this upload (it expired, or the
                    // parts it holds are not the ones we have): start over.
                    restartsLeft -= 1
                    AppLog.sync.notice("upload \(id, privacy: .public) multipart restarts: http_\(error.status, privacy: .public)")
                    updateManifest(id: id) { $0.multipart = nil }
                    removePartFiles(id: id)
                    continue
                case .restart, .gone:
                    // Next pass starts a fresh upload; the refusal itself is
                    // counted (and parked) like any other.
                    updateManifest(id: id) { $0.multipart = nil }
                    removePartFiles(id: id)
                    throw error
                case .retryPart, .other:
                    throw error
                }
            }
        }
    }

    /// The entry's multipart upload if it still describes this file, else a
    /// new one, written onto the entry before any part is sent.
    private static func multipartState(
        id: String, bytes: Int, cloud: CloudClient
    ) async throws -> MultipartUploadPlan.State {
        if let existing = loadManifest(id: id)?.multipart {
            if existing.matches(totalBytes: bytes) { return existing }
            // The file changed under it (it never should), or the state is
            // unusable: drop the server's half-done upload and start over.
            await cloud.abortMultipartUpload(id: id, uploadId: existing.uploadId)
            removePartFiles(id: id)
        }
        let started = try await cloud.startMultipartUpload(id: id)
        let state = MultipartUploadPlan.State(
            uploadId: started.uploadId,
            partSize: MultipartUploadPlan.partSize(fromServer: started.partSize),
            totalBytes: bytes)
        updateManifest(id: id) { $0.multipart = state }
        return state
    }

    private static func sendRemainingParts(
        id: String, state: MultipartUploadPlan.State, audioFile: URL, cloud: CloudClient
    ) async throws {
        for part in state.remaining {
            // A part that landed while an earlier part was being sent (a
            // transfer this pass attached to, finishing late) is not sent again.
            if loadManifest(id: id)?.multipart?.remaining.contains(part) == false { continue }
            let partFile = try writePartFile(id: id, part: part, from: audioFile)
            var retriesLeft = MultipartUploadPlan.partRetries
            while true {
                do {
                    _ = try await BackgroundAudioUpload.shared.uploadPart(
                        id: id, uploadId: state.uploadId, part: part.number, fileURL: partFile,
                        request: cloud.multipartPartRequest(
                            id: id, uploadId: state.uploadId, partNumber: part.number,
                            bytes: part.length),
                        bytes: part.length)
                    break
                } catch let error as CloudError
                    where MultipartUploadPlan.refusal(status: error.status, message: error.message)
                        == .retryPart && retriesLeft > 0
                {
                    retriesLeft -= 1
                    AppLog.sync.notice(
                        "upload \(id, privacy: .public) part \(part.number, privacy: .public) timed out (408), resending")
                }
            }
            try? FileManager.default.removeItem(at: partFile)
        }
    }

    /// The part's bytes in a file of their own, for `uploadTask(fromFile:)`.
    /// Reused when it is already there with the right size, which is what an
    /// attached or relaunched transfer may still be reading.
    private static func writePartFile(
        id: String, part: MultipartUploadPlan.Part, from audioFile: URL
    ) throws -> URL {
        let directory = try partsDirectory(for: id)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("\(part.number).part")
        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size == part.length {
            return url
        }
        let handle = try FileHandle(forReadingFrom: audioFile)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(part.offset))
        let data = try handle.read(upToCount: part.length) ?? Data()
        guard data.count == part.length else { throw CocoaError(.fileReadCorruptFile) }
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        return url
    }

    private static func partsDirectory(for id: String) throws -> URL {
        try pendingDirectory().appendingPathComponent("\(id).parts", isDirectory: true)
    }

    private static func removePartFiles(id: String) {
        if let directory = try? partsDirectory(for: id) {
            try? FileManager.default.removeItem(at: directory)
        }
    }

    /// Read, change and write back one entry's manifest. A manifest that is
    /// gone (finished, deleted) stays gone.
    private static func updateManifest(id: String, _ change: (inout PendingUpload) -> Void) {
        guard let url = try? manifestURL(for: id), var entry = loadManifest(id: id) else { return }
        change(&entry)
        if let data = try? JSONEncoder().encode(entry) {
            try? data.write(to: url, options: .atomic)
        }
    }

    /// A background transfer of one part landed. Called from the session
    /// delegate, before anyone waiting hears about it, so the etag survives
    /// whatever happens to this process next. A part of an upload the entry no
    /// longer records (it restarted) is ignored.
    static func markPartUploaded(id: String, uploadId: String, part: Int, etag: String) {
        updateManifest(id: id) { entry in
            guard let state = entry.multipart, state.uploadId == uploadId else { return }
            entry.multipart = state.recording(part: part, etag: etag)
        }
        if let file = try? partsDirectory(for: id).appendingPathComponent("\(part).part") {
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// A part was refused with nobody waiting. An upload the server no longer
    /// has is forgotten so the next pass starts over; the refusal is counted
    /// like any other background failure.
    static func noteBackgroundPartFailure(id: String, uploadId: String, error: CloudError) {
        switch MultipartUploadPlan.refusal(status: error.status, message: error.message) {
        case .restart, .gone:
            updateManifest(id: id) { entry in
                if entry.multipart?.uploadId == uploadId { entry.multipart = nil }
            }
            removePartFiles(id: id)
        case .retryPart, .other:
            break
        }
        noteBackgroundFailure(id: id, error: error)
    }

    /// A background transfer failed with nobody in this process waiting to
    /// count it — the app was relaunched for it, or the waiter had given up.
    static func noteBackgroundFailure(id: String, error: Error) {
        let code = FeedbackErrorCode.of(error)
        noteFailure(id: id, code: code, error: error)
        AppLog.sync.error("upload \(id, privacy: .public) failed in background: \(code, privacy: .public)")
        DiagnosticsJournal.record("sync_\(code)", "background upload failed")
    }

    /// Make the follow-up calls (meta push, share, filing, retiring the Ogg)
    /// for an entry whose audio a background transfer just landed with nobody
    /// waiting — typically in a process the system launched in the background
    /// for the transfer. Uses the stored session token, as every queue pass
    /// does; a token the Keychain cannot hand over (or a failing call) leaves
    /// the entry queued with its audio marked as uploaded, and the next pass
    /// makes only these calls.
    static func finishAfterBackgroundUpload(id: String) async {
        let hold = await BackgroundGrace.hold("meeting-upload-followup")
        defer { Task { @MainActor in hold.end() } }
        let cloud = CloudClient { KeychainStore.get(AppState.tokenKey) }
        // `retry` goes through the in-flight claim, so a pass already holding
        // this entry finishes it instead and this returns at once.
        let done = await retry(id: id, cloud: cloud, orgs: [])
        AppLog.sync.info(
            "upload \(id, privacy: .public) follow-up after background transfer: \(done ? "done" : "deferred", privacy: .public)"
        )
        await MainActor.run {
            NotificationCenter.default.post(name: uploadQueueChanged, object: nil)
        }
    }

    /// Posted on the main queue when a background completion changed the
    /// queue, so the counts on screen can be re-read.
    static let uploadQueueChanged = Notification.Name("ParleyUploadQueueChanged")

    /// Whether a transcript has anything in it for the filing pass to read.
    private static func hasSpokenText(_ segments: [TranscriptSegment]) -> Bool {
        segments.contains {
            $0.isFinal && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// The recording's meta as the cloud holds it now, or nil when there is
    /// no such recording yet — the normal case for a queued upload whose
    /// earlier attempts never got as far as the push.
    ///
    /// Only transport failures, 5xx and the answers somebody's later action
    /// clears (401, 408, 425, 429) are thrown, and they leave the entry queued
    /// exactly as a failed push would. Any other refusal of the read is taken
    /// as "not there": the push that follows is the request whose answer
    /// decides this entry's fate, and a read the server does not like must not
    /// get an upload parked over it.
    private static func existingMeta(for id: String, cloud: CloudClient) async throws
        -> RecordingMeta?
    {
        do {
            return try await cloud.recordingMeta(id: id)
        } catch let error as CloudError
            where error.status == 0 || ((400..<500).contains(error.status)
                && ![401, 408, 425, 429].contains(error.status))
        {
            return nil
        }
    }

    /// The end of an Ogg's life on this phone, for every path that reaches it:
    /// a live meeting, an import, a queued upload that finally synced, and a
    /// backfill that has been transcribed.
    ///
    /// One function because the setting has to mean the same thing down all
    /// four — "keep audio on this phone" that only held live recordings would be
    /// a setting nobody could predict.
    ///
    /// A failed move deletes instead. The cloud already has the file, so the
    /// cost is a recording that has to be downloaded to play back; leaving it
    /// in a queue directory that nothing reads any more would cost the same
    /// bytes forever with no way to see or clear them.
    private static func retireAudio(id: String, at url: URL?) {
        guard let url, FileManager.default.fileExists(atPath: url.path) else { return }
        if LocalAudioStore.keepsAudioOnPhone,
            (try? LocalAudioStore.shared.put(id, from: url)) != nil
        {
            return
        }
        try? FileManager.default.removeItem(at: url)
    }

    private static func buildMeta(
        pending: PendingUpload,
        finals: [TranscriptSegment],
        folderId: String?
    ) -> RecordingMeta {
        var raw: [String: Any] = [
            "id": pending.id,
            "title": pending.displayTitle,
            "source": pending.source,
            "createdAt": pending.startedAt.timeIntervalSince1970 * 1_000,
            "durationMs": pending.durationMs,
            "segments": RecordingMeta.encode(finals),
            "speakerNames": [String: String](),
            "findings": [Any](),
            "actionItems": [Any](),
            "meetingContext": pending.meetingContext ?? "",
            "meetingBatna": "",
            "meetingTarget": "",
            "meetingFloor": "",
            "audio": "audio.ogg",
            "analyzed": false,
        ]
        if let folderId { raw["folderId"] = folderId }
        // The desktop's `agendaField`: only when there is one.
        if let agenda = pending.agenda, !agenda.isEmpty { raw["agenda"] = agenda.map(\.metaValue) }
        // Named and filed by the user while recording: the filing question is
        // answered, and the flag is how every platform knows not to ask it.
        if pending.namedByUser && pending.filedByUser { raw["filingSuggested"] = true }
        return RecordingMeta(raw: raw)
    }

    private static func buildSummary(
        pending: PendingUpload,
        finals: [TranscriptSegment],
        folderId: String?
    ) -> CloudRecordingSummary {
        CloudRecordingSummary(
            id: pending.id, title: pending.displayTitle, source: pending.source,
            createdAt: pending.startedAt.timeIntervalSince1970 * 1_000,
            durationMs: pending.durationMs,
            speakerCount: CloudRecordingSummary.speakerCount(of: finals),
            findingsCount: 0, actionItemsCount: 0,
            hasAudio: true, snippet: CloudRecordingSummary.snippet(of: finals),
            folderId: folderId, updatedAt: nil)
    }

    /// The title a recording with no name of its own carries into the library:
    /// every live meeting, and an import whose file name was blank. Formatted in
    /// the user's locale — a Chinese phone reads 8/9 下午3:20, an English one
    /// Aug 9, 3:20 PM — rather than one hard-coded pattern for everybody.
    private static func title(for date: Date) -> String {
        let stamp = date.formatted(
            .dateTime.month(.abbreviated).day().hour().minute())
        return String(localized: "Meeting \(stamp)")
    }

    private static func pendingDirectory() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true)
        let directory = base.appendingPathComponent("Parley/PendingUploads", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    private static func audioURL(for id: String) throws -> URL {
        try pendingDirectory().appendingPathComponent("\(id).ogg")
    }

    private static func manifestURL(for id: String) throws -> URL {
        try pendingDirectory().appendingPathComponent("\(id).json")
    }

    private static func persist(_ pending: PendingUpload, audioAt source: URL) throws {
        let destination = try audioURL(for: pending.id)
        if FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.removeItem(at: destination)
        }
        try FileManager.default.moveItem(at: source, to: destination)
        let manifest = try manifestURL(for: pending.id)
        try JSONEncoder().encode(pending).write(to: manifest, options: .atomic)
    }

    private static func loadPending() -> [PendingUpload] {
        guard let directory = try? pendingDirectory(),
            let files = try? FileManager.default.contentsOfDirectory(
                at: directory, includingPropertiesForKeys: [.creationDateKey])
        else { return [] }
        return files
            .filter { $0.pathExtension == "json" }
            .compactMap { url in
                guard let data = try? Data(contentsOf: url) else { return nil }
                return try? JSONDecoder().decode(PendingUpload.self, from: data)
            }
            .sorted { $0.startedAt < $1.startedAt }
    }

    private static func removePending(id: String) {
        [try? audioURL(for: id), try? manifestURL(for: id), try? partsDirectory(for: id)]
            .compactMap { $0 }.forEach { url in
            try? FileManager.default.removeItem(at: url)
        }
    }

    // MARK: crash recovery

    /// Ogg files left in the temporary directory by a recording that never
    /// finished — the app was force-quit, ran out of memory, or crashed.
    ///
    /// `init` creates the file and the encoder writes pages to it continuously,
    /// so what survives is a playable recording up to the last flushed page.
    /// Until now nothing ever looked for these: iOS purges its temporary
    /// directory on its own schedule and does not include it in backups, so a
    /// meeting that ended in a crash was gone for good with no trace anywhere.
    ///
    /// Adopting one costs nothing and gains a meeting. It is filed with **no
    /// transcript at all**, which means the coverage check reads it as one
    /// whole-file gap and the backfill queue transcribes every second of it —
    /// the same machinery, with nothing special-cased for it.
    ///
    /// Only safe to call before any recording starts, which is why it runs at
    /// launch and nowhere else: a live meeting's Ogg is sitting in exactly this
    /// directory being written to, and adopting it would move the file out from
    /// under the encoder.
    static func adoptOrphanedRecordings(defaultSave: SaveDestination) -> Int {
        let temporary = FileManager.default.temporaryDirectory
        guard
            let files = try? FileManager.default.contentsOfDirectory(
                at: temporary, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey])
        else { return 0 }

        var adopted = 0
        for url in files where url.lastPathComponent.hasPrefix("parley-recording-")
            && url.pathExtension == "ogg"
        {
            let values = try? url.resourceValues(
                forKeys: [.fileSizeKey, .contentModificationDateKey])
            let bytes = values?.fileSize ?? 0
            // Constant bitrate, so bytes are a good enough clock for the
            // length gate. The transcription job reports the real duration and
            // `runBackfill` takes whichever is longer.
            let estimatedMs = Double(bytes) * 8_000 / Double(OggOpusEncoder.bitrate)
            guard estimatedMs >= minimumDurationMs else {
                try? FileManager.default.removeItem(at: url)
                continue
            }

            let id =
                url.deletingPathExtension().lastPathComponent
                .replacingOccurrences(of: "parley-recording-", with: "")
            guard !id.isEmpty else { continue }

            let pending = PendingUpload(
                id: id,
                startedAt: values?.contentModificationDate ?? Date(),
                durationMs: estimatedMs,
                segments: [],
                defaultSave: defaultSave,
                source: "live",
                title: nil)
            if (try? persist(pending, audioAt: url)) != nil {
                adopted += 1
            }
        }
        return adopted
    }

    // MARK: backfill

    /// A recording whose transcript does not account for its audio, waiting for
    /// the async transcription that will repair it — only the gaps for the
    /// automatic backfill (merged into the live transcript), the whole file for
    /// a manual re-run (replacing it). See `runBackfill`.
    ///
    /// Its own queue rather than a flag on `PendingUpload`, because the two
    /// describe different debts. A pending upload owes the cloud a recording;
    /// a pending backfill owes an *uploaded* recording a transcript it can be
    /// trusted with. The upload has already succeeded here — the library shows
    /// the meeting, and it is readable — so this must never block it or be
    /// retried in the same breath.
    private struct BackfillRequest: Codable {
        var pending: PendingUpload
        /// The personal folder the recording landed in, so the re-push files it
        /// where the first push did rather than dropping it into the root.
        var folderId: String?
        /// Which hand-triggered attempt this is: 0 for the automatic backfill
        /// that queued itself, 1 for the first re-run somebody asked for.
        ///
        /// The *budget* those attempts come out of is `ManualRetryBudget`, not
        /// this number — a finished backfill deletes its manifest, so a count
        /// living here could never be read back after a successful run. What
        /// this is for is telling the two kinds of run apart when one finishes,
        /// because only a manual one is charged. Only a transcription that
        /// actually completed spends the budget: a run that dies on a flat
        /// network has cost nothing and stays queued for free.
        var manualRetries: Int = 0
        /// Legacy: the recording's meta and library row as they stood when a
        /// manual re-transcription was queued. Still decoded so a manifest
        /// written by an older build reads cleanly, but no longer written and
        /// never pushed — a copy captured at queue time is out of date by the
        /// time the run happens, and pushing it undid renames, moves and filing
        /// answers made in between. `runBackfill` re-reads the recording from
        /// the cloud on every path instead.
        var existingMeta: Data?
        var existingSummary: CloudRecordingSummary?
        /// When a run of this request last *started*, and how many have.
        ///
        /// Stamped before the work rather than after it, because what they are
        /// for is telling a request that is being worked on apart from one that
        /// was abandoned mid-flight. `UIBackgroundModes` here is `audio` only,
        /// so a multi-minute transcription dies the moment the phone is locked,
        /// and the manifest it leaves behind is byte-identical to one that is
        /// running right now. Only the process knows the difference (see
        /// `RunningBackfills`), and only until it is killed — after that this
        /// date is all anyone has, which is why the detail screen is given it
        /// rather than a bare "queued".
        var lastAttemptAt: Date?
        var attemptCount: Int = 0

        enum CodingKeys: String, CodingKey {
            case pending, folderId, manualRetries, existingMeta, existingSummary
            case lastAttemptAt, attemptCount
        }

        init(
            pending: PendingUpload,
            folderId: String?,
            manualRetries: Int = 0,
            existingMeta: Data? = nil,
            existingSummary: CloudRecordingSummary? = nil,
            lastAttemptAt: Date? = nil,
            attemptCount: Int = 0
        ) {
            self.pending = pending
            self.folderId = folderId
            self.manualRetries = manualRetries
            self.existingMeta = existingMeta
            self.existingSummary = existingSummary
            self.lastAttemptAt = lastAttemptAt
            self.attemptCount = attemptCount
        }

        /// Written to disk and read back by a later build, same as
        /// `PendingUpload` — a missing count reads as "none spent yet", missing
        /// carry-over state as "there was nothing to carry over", and a missing
        /// attempt stamp as "nothing has tried this yet", rather than dropping
        /// the entry. Someone can update Parley with a re-transcription still
        /// queued, and a manifest from the shipped build has neither of the two
        /// attempt keys.
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            pending = try c.decode(PendingUpload.self, forKey: .pending)
            folderId = try c.decodeIfPresent(String.self, forKey: .folderId)
            manualRetries = try c.decodeIfPresent(Int.self, forKey: .manualRetries) ?? 0
            existingMeta = try c.decodeIfPresent(Data.self, forKey: .existingMeta)
            existingSummary = try c.decodeIfPresent(
                CloudRecordingSummary.self, forKey: .existingSummary)
            lastAttemptAt = try c.decodeIfPresent(Date.self, forKey: .lastAttemptAt)
            attemptCount = try c.decodeIfPresent(Int.self, forKey: .attemptCount) ?? 0
        }
    }

    private static func backfillDirectory() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true)
        let directory = base.appendingPathComponent("Parley/PendingBackfills", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    private static func backfillAudioURL(for id: String) throws -> URL {
        try backfillDirectory().appendingPathComponent("\(id).ogg")
    }

    private static func backfillManifestURL(for id: String) throws -> URL {
        try backfillDirectory().appendingPathComponent("\(id).json")
    }

    /// Move the Ogg out of the upload queue and into the backfill queue.
    ///
    /// A move, not a copy: exactly one queue owns the file at a time, so a
    /// crash between the two can leave the recording waiting or done but never
    /// holding two copies of an hour of audio.
    private static func enqueueBackfill(for pending: PendingUpload, folderId: String?) {
        do {
            let source = try audioURL(for: pending.id)
            let destination = try backfillAudioURL(for: pending.id)
            if FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.removeItem(at: destination)
            }
            try FileManager.default.moveItem(at: source, to: destination)
            let request = BackfillRequest(pending: pending, folderId: folderId)
            try JSONEncoder().encode(request).write(
                to: backfillManifestURL(for: pending.id), options: .atomic)
            // The upload manifest has served its purpose; the backfill one
            // carries everything the re-push needs.
            try? FileManager.default.removeItem(at: manifestURL(for: pending.id))
        } catch {
            // Nothing to escalate: the recording is safely in the cloud with the
            // transcript it has. Failing to queue a backfill costs quality, not
            // the meeting, so it must not surface as an upload failure.
            removePending(id: pending.id)
        }
    }

    private static func loadBackfills() -> [BackfillRequest] {
        guard let directory = try? backfillDirectory(),
            let files = try? FileManager.default.contentsOfDirectory(
                at: directory, includingPropertiesForKeys: nil)
        else { return [] }
        return files
            .filter { $0.pathExtension == "json" }
            .compactMap { url in
                guard let data = try? Data(contentsOf: url) else { return nil }
                return try? JSONDecoder().decode(BackfillRequest.self, from: data)
            }
            .sorted { $0.pending.startedAt < $1.pending.startedAt }
    }

    private static func removeBackfill(id: String) {
        [try? backfillAudioURL(for: id), try? backfillManifestURL(for: id)]
            .compactMap { $0 }
            .forEach { try? FileManager.default.removeItem(at: $0) }
    }

    /// A backfill that is over, whichever way it ended. The Ogg has been paid
    /// for twice by now — once live, once in the batch job — so this is the last
    /// chance to keep it, and it is taken on exactly the same terms as a plain
    /// upload's.
    private static func finishBackfill(id: String) {
        retireAudio(id: id, at: try? backfillAudioURL(for: id))
        removeBackfill(id: id)
        batchJobStore.clear(id)
        batchJobStore.clear(gapJobKey(for: id))
    }

    /// The hosted batch jobs created and not yet collected, by recording id
    /// (imports use their own key, see `RecordingImporter`). What lets a
    /// transcription that iOS suspended resume its job instead of re-uploading.
    static let batchJobStore: any BatchJobStore = UserDefaultsBatchJobStore()

    static var pendingBackfillCount: Int { loadBackfills().count }

    /// What one pass over the backfill queue did. `@unchecked Sendable` for the
    /// same reason as `SyncResult`, and on the same terms.
    struct BackfillResult: @unchecked Sendable {
        let repaired: Int
        /// Entries that can never run and were dropped: a manifest whose Ogg is
        /// gone, or a request the server refuses permanently.
        let discarded: Int
        let remaining: Int
        /// Why the pass stopped short, or the last refusal it dead-lettered on
        /// the way through. Nil when nothing went wrong at all.
        ///
        /// Throwing this away is what made a stuck re-transcription silent: the
        /// queue knew perfectly well why it had stopped and discarded the
        /// reason inside a bare `catch`. Note that a non-nil failure does not
        /// mean *this* recording failed — ask `backfillState(for:)` for that.
        let failure: Error?

        /// The pass never ran, so nothing changed and the queue is whatever it
        /// already was.
        static var skipped: BackfillResult {
            BackfillResult(
                repaired: 0, discarded: 0, remaining: MeetingUploader.pendingBackfillCount,
                failure: nil)
        }
    }

    /// What a recording's re-transcription is actually doing, as opposed to
    /// what the queue directory happens to contain.
    ///
    /// The distinction is the bug this type exists for. The screen used to ask
    /// `hasQueuedBackfill(for:)`, which is a `fileExists` call, so a job that
    /// iOS killed on the lock screen read exactly like one that was
    /// mid-transcription: "Re-transcribing…" forever, with the menu item that
    /// would retry it disabled, until the app was force-quit.
    enum BackfillState: Equatable {
        /// Nothing queued for this recording.
        case none
        /// A run is alive in this process right now.
        case running
        /// A manifest is on disk and nothing is running it. `lastAttempt` is
        /// when a run last started — nil if none ever has, which is the state a
        /// freshly queued request and a manifest from an older build share.
        case queued(lastAttempt: Date?)
    }

    /// Whether this recording's re-transcription is running, merely waiting, or
    /// not queued at all.
    static func backfillState(for id: String) -> BackfillState {
        if RunningBackfills.shared.contains(id) { return .running }
        guard let url = try? backfillManifestURL(for: id),
            FileManager.default.fileExists(atPath: url.path)
        else { return .none }
        // Deliberately keyed off the file rather than off a successful decode:
        // a manifest this build cannot read is still work somebody is owed, and
        // reporting it as "nothing queued" would offer a second run beside it.
        return .queued(lastAttempt: backfillRequest(id: id)?.lastAttemptAt)
    }

    /// Repair the transcripts that came up short, oldest first.
    ///
    /// An automatic backfill transcribes only the gaps and merges them into
    /// the live transcript (parley-internal#109): re-running the whole file
    /// billed a mostly-covered meeting a second time in full. The seam that
    /// costs — two models and two clocks meeting at a gap's edge — is kept
    /// small by padding each gap and dropping what the live transcript
    /// already says, and gap-filled text carries no speaker rather than a
    /// borrowed one. A manual re-run still transcribes the whole file and
    /// replaces the transcript.
    ///
    /// Safe to call from anywhere at any time: passes are serialized by
    /// `BackfillDrainGate`. `onRepaired` is called as each recording lands
    /// rather than at the end, because a pass can be several recordings and
    /// many minutes long and the screen the user has open should not have to
    /// wait for the last one to learn its own transcript changed.
    static func syncPendingBackfills(
        cloud: CloudClient,
        manual: Bool = false,
        onRepaired: (@MainActor @Sendable (String) -> Void)? = nil
    ) async -> BackfillResult {
        await BackfillDrainGate.shared.drain(cloud: cloud, manual: manual, onRepaired: onRepaired)
    }

    /// One pass over the queue. Only ever called through the gate.
    fileprivate static func drainBackfills(
        cloud: CloudClient,
        onRepaired: (@MainActor @Sendable (String) -> Void)?
    ) async -> BackfillResult {
        var repaired = 0
        var discarded = 0
        var failure: Error?

        for request in loadBackfills() {
            if Task.isCancelled {
                failure = CancellationError()
                break
            }
            let id = request.pending.id
            switch await attemptBackfill(request, cloud: cloud) {
            case .repaired:
                repaired += 1
                // After `attemptBackfill` has returned, so the state this wakes
                // the screen up to read is already `.none` rather than
                // `.running`.
                await onRepaired?(id)
            case .discarded(let error):
                discarded += 1
                if let error { failure = error }
            case .stopped(let error):
                failure = error
                // A flat network fails the next one the same way, and a
                // backfill is never urgent. Everything still queued keeps its
                // place for the next pass.
                return BackfillResult(
                    repaired: repaired, discarded: discarded,
                    remaining: loadBackfills().count, failure: failure)
            }
        }
        return BackfillResult(
            repaired: repaired, discarded: discarded, remaining: loadBackfills().count,
            failure: failure)
    }

    /// How one queued request ended.
    private enum BackfillOutcome {
        case repaired
        /// Dropped for good. Carries the refusal when there was one; a manifest
        /// with no audio left has nobody to quote.
        case discarded(Error?)
        /// Left queued, and the pass should stop here.
        case stopped(Error)
    }

    private static func attemptBackfill(
        _ request: BackfillRequest, cloud: CloudClient
    ) async -> BackfillOutcome {
        let id = request.pending.id
        guard hasAudio(at: try? backfillAudioURL(for: id)) else {
            // The manifest outlived its blob: an interrupted enqueue, or the
            // user clearing app storage. It can never run, and `loadBackfills`
            // is oldest-first, so keeping it would block the head of the queue
            // forever — a fresh request the user just made would sit behind it
            // while the screen said "Re-transcribing…". Mirrors Android.
            removeBackfill(id: id)
            return .discarded(nil)
        }

        markAttempt(request)
        RunningBackfills.shared.begin(id)
        defer { RunningBackfills.shared.end(id) }

        do {
            try await runBackfill(request, cloud: cloud)
            return .repaired
        } catch is CancellationError {
            // Not this recording's failure: the task running the pass was torn
            // down. Reported as itself rather than folded into the generic
            // catch, where a cancelled launch task was indistinguishable from a
            // flat network. Nothing is charged and nothing is dropped.
            return .stopped(CancellationError())
        } catch let error as CloudError where isFinalBackfillRefusal(error) {
            // `finishBackfill` rather than `removeBackfill`: this request is
            // over, and a request that is over gets its audio retired on the
            // same terms as any other — a phone set to keep audio keeps it.
            AppLog.sync.error(
                "backfill \(id, privacy: .public) refused for good: http_\(error.status, privacy: .public)"
            )
            DiagnosticsJournal.record("backfill_refused_http_\(error.status)", "re-transcription dropped")
            finishBackfill(id: id)
            return .discarded(error)
        } catch {
            let code = FeedbackErrorCode.of(error)
            AppLog.sync.error("backfill \(id, privacy: .public) stopped: \(code, privacy: .public)")
            DiagnosticsJournal.record("backfill_\(code)", "re-transcription stopped")
            return .stopped(error)
        }
    }

    /// Whether a refusal ends a backfill for good.
    ///
    /// The recording and its audio are already in the cloud by the time a
    /// backfill exists, so ending one never loses a meeting — only the better
    /// transcript. Two refusals are still not worth ending it over: out of
    /// quota (402), which the next period clears and which is exactly the
    /// "transcribed later" the live screen promised, and a body cut off
    /// mid-transfer (400). Both stay queued and stop the pass.
    private static func isFinalBackfillRefusal(_ error: CloudError) -> Bool {
        UploadFailureDisposition.of(httpStatus: error.status) == .park
            && ![400, 402].contains(error.status)
    }

    /// Stamp a request as tried, in the manifest, before the work starts.
    ///
    /// Guarded on the manifest still being there so this can never write one
    /// back that something else has just finished and deleted.
    private static func markAttempt(_ request: BackfillRequest) {
        var updated = request
        updated.attemptCount += 1
        updated.lastAttemptAt = Date()
        guard let url = try? backfillManifestURL(for: request.pending.id),
            FileManager.default.fileExists(atPath: url.path),
            let data = try? JSONEncoder().encode(updated)
        else { return }
        try? data.write(to: url, options: .atomic)
    }

    private static func runBackfill(_ request: BackfillRequest, cloud: CloudClient) async throws {
        let id = request.pending.id
        let audio = try Data(contentsOf: backfillAudioURL(for: id))

        // The automatic backfill transcribes only what the live transcript
        // missed and merges it in (parley-internal#109): re-running the whole
        // file billed a mostly-covered meeting twice. A manual re-run is a
        // request for a fresh transcript, so it stays whole-file below.
        if request.manualRetries == 0 {
            let totalMs = UInt64(max(0, request.pending.durationMs))
            let report = TranscriptCoverage.report(
                segments: request.pending.segments, totalMs: totalMs)
            let planned = GapBackfill.plan(report)
            // A plan that is the whole recording (no live transcript at all, a
            // crash-adopted Ogg) has nothing to merge with: whole-file path,
            // silence and all.
            let wholeFile = GapBackfill.isWholeFile(planned, totalMs: totalMs)
            let plan = wholeFile ? planned : withoutSilence(planned, report: report, id: id)
            if plan.isEmpty {
                // Every hole is a pause between utterances, or silence: nothing to send.
                finishBackfill(id: id)
                return
            }
            if !wholeFile {
                if let slice = OggOpusSlicer.slice(audio, ranges: plan) {
                    try await runGapBackfill(request, slice: slice, totalMs: totalMs, cloud: cloud)
                    return
                }
                // Not the layout the slicer trusts; correctness over savings.
                AppLog.sync.error(
                    "backfill \(id, privacy: .public) slice refused; transcribing the whole file")
            }
        }

        // Same call the import path makes: no language hints, so the cloud
        // auto-detects exactly as the desktop does with an empty list.
        //
        // Under a background task, and resumable: the job id is remembered
        // against the recording, so a pass that iOS suspends mid-poll is picked
        // up by the next foreground's pass instead of uploading the hour again.
        let terms = LexiconStore.recognitionTerms()
        let transcript = try await BackgroundGrace.run("backfill-transcription") {
            try await BatchTranscriber(service: cloud)
                .transcribe(
                    audio: audio, diarization: true, languages: [], terms: terms,
                    resume: BatchResume(store: batchJobStore, key: id))
        }

        // The transcription has completed and been billed, so a hand-triggered
        // run is charged *here* — after the await that could have thrown, and
        // before the empty-transcript exit below. Everything above this line
        // can fail for free; nothing below it can fail in a way that gives the
        // hour back.
        if request.manualRetries > 0 { spendManualRetry(for: id) }

        // A job that came back with nothing is not an improvement on a thin
        // transcript — keep what the meeting already had rather than blanking
        // it, and stop retrying audio that has now been paid for once.
        guard !transcript.segments.isEmpty else {
            finishBackfill(id: id)
            return
        }

        let durationMs = max(request.pending.durationMs, Double(transcript.durationMs))

        // Read the recording as it stands right now and edit the transcript
        // inside it — on both paths.
        //
        // The automatic path used to rebuild the entry out of
        // `request.pending`, and the hand-triggered one used to edit the copy
        // of the meta captured when the request was queued
        // (`request.existingMeta`). Both copies go stale the moment they are
        // taken: a transcription takes minutes and may run on a later launch,
        // and in between the user may rename the recording, move it, or answer
        // a filing suggestion on it — or the filing pass may write one. Pushing
        // the old copy put the old name back over the new one, along with the
        // folder and `filingSuggested`. A rename undone later by a background
        // job is silent data loss.
        //
        // `request.folderId` is not applied either: the recording's own folder
        // is the current one, and writing the request's copy over it would
        // turn a re-transcription into a move.
        //
        // A hard `try`: a fetch that failed would leave us holding only the
        // stale copy, and quietly pushing that is the very thing this exists
        // to stop. Better to leave the request queued and come back — the
        // network that just failed here is the network the push below needs
        // anyway. A recording that is gone (a 4xx) is dead-lettered by
        // `attemptBackfill` rather than resurrected by the push.
        var meta = try await cloud.recordingMeta(id: id)
        meta.replaceTranscript(segments: transcript.segments, durationMs: durationMs)
        let summary = repushSummary(
            meta: meta, fallback: request.pending, segments: transcript.segments)

        // Audio is already in the cloud and unchanged, so this is a metadata
        // push only — the recording keeps its id, its folder and its sharing.
        try await cloud.pushRecording(id: id, summary: summary, meta: meta)
        finishBackfill(id: id)

        // A recording that went up with nothing to read — a crash-adopted Ogg,
        // a live leg that never connected — had no filing pass at upload time.
        // Now it has a transcript. The pass skips itself if one already ran.
        // What the user named or filed on the live screen is not proposed
        // over here either, as on the upload path.
        if request.manualRetries == 0, !request.pending.defaultSave.isOrg {
            FilingPass.shared.start(
                id: id, cloud: cloud,
                named: request.pending.namedByUser, filed: request.pending.filedByUser)
        }
    }

    /// The gap-only half of `runBackfill`: transcribe the spliced slice, move
    /// what comes back onto the recording's timeline, and add it to the
    /// transcript the recording has *now*.
    ///
    /// Its own job key, so a whole-file job a previous build left under `id`
    /// is never read back through this slice's piece table, nor this one
    /// through none.
    private static func runGapBackfill(
        _ request: BackfillRequest, slice: OggOpusSlicer.Slice, totalMs: UInt64,
        cloud: CloudClient
    ) async throws {
        let id = request.pending.id
        let terms = LexiconStore.recognitionTerms()
        let transcript = try await BackgroundGrace.run("backfill-transcription") {
            try await BatchTranscriber(service: cloud)
                .transcribe(
                    audio: slice.data, diarization: true, languages: [], terms: terms,
                    resume: BatchResume(store: batchJobStore, key: gapJobKey(for: id)))
        }

        let mapped = GapBackfill.map(transcript.segments, pieces: slice.pieces, totalMs: totalMs)
        guard !mapped.isEmpty else {
            finishBackfill(id: id)
            return
        }

        // Re-read for the same reasons as the whole-file path, and merge into
        // that copy: live segments the user may have edited stay as they are.
        var meta = try await cloud.recordingMeta(id: id)
        let merged = GapBackfill.merge(live: meta.segments, mapped: mapped)
        guard merged.added > 0 else {
            finishBackfill(id: id)
            return
        }
        // The recording's own length: the job's duration is the slice's.
        meta.replaceTranscript(segments: merged.segments, durationMs: meta.durationMs)
        let summary = repushSummary(
            meta: meta, fallback: request.pending, segments: merged.segments)
        try await cloud.pushRecording(id: id, summary: summary, meta: meta)
        finishBackfill(id: id)

        // As on the whole-file path: what the user named or filed on the live
        // screen is not proposed over.
        if !request.pending.defaultSave.isOrg {
            FilingPass.shared.start(
                id: id, cloud: cloud,
                named: request.pending.namedByUser, filed: request.pending.filedByUser)
        }
    }

    private static func gapJobKey(for id: String) -> String { "\(id)#gaps" }

    /// `plan` with the silence in its gaps left out (`GapBackfill.refine`),
    /// measured from the queued Ogg: long silences are never sent to STT. A
    /// file whose levels cannot be read is sent as planned — correctness over
    /// savings.
    private static func withoutSilence(
        _ plan: [GapBackfill.Span], report: TranscriptCoverage.Report, id: String
    ) -> [GapBackfill.Span] {
        guard !plan.isEmpty else { return plan }
        do {
            let levels = try AudioLevels.frameLevels(url: backfillAudioURL(for: id), ranges: plan)
            let refined = GapBackfill.refine(report, plan: plan, levels: levels)
            let plannedMs = plan.reduce(0) { $0 + $1.durationMs }
            let sendMs = refined.reduce(0) { $0 + $1.durationMs }
            AppLog.sync.info(
                "backfill \(id, privacy: .public) silence left out: \(plannedMs) ms planned, \(sendMs) ms to send"
            )
            return refined
        } catch {
            AppLog.sync.error(
                "backfill \(id, privacy: .public) gap levels unreadable (\(error.localizedDescription, privacy: .public)); sending the gaps whole"
            )
            return plan
        }
    }

    /// The summary that goes up beside a re-pushed meta on the automatic path,
    /// derived from that meta rather than from the queued request.
    ///
    /// Every field here except the three the transcript speaks for is a fact
    /// the *recording* owns — its name, its folder, how much analysis is on it
    /// — and the request is out of date about all of them by the time an
    /// automatic backfill runs. `fallback` covers a meta so sparse it cannot
    /// name itself, which is not something the server should return but is
    /// cheap to survive.
    private static func repushSummary(
        meta: RecordingMeta, fallback: PendingUpload, segments: [TranscriptSegment]
    ) -> CloudRecordingSummary {
        CloudRecordingSummary(
            id: meta.id.isEmpty ? fallback.id : meta.id,
            title: meta.title.isEmpty ? fallback.displayTitle : meta.title,
            source: (meta.raw["source"] as? String) ?? fallback.source,
            createdAt: meta.createdAt > 0
                ? meta.createdAt : fallback.startedAt.timeIntervalSince1970 * 1_000,
            // `replaceTranscript` has already reconciled the two lengths.
            durationMs: meta.durationMs,
            speakerCount: CloudRecordingSummary.speakerCount(of: segments),
            findingsCount: (meta.raw["findings"] as? [Any])?.count ?? 0,
            actionItemsCount: (meta.raw["actionItems"] as? [Any])?.count ?? 0,
            hasAudio: true,
            snippet: CloudRecordingSummary.snippet(of: segments),
            folderId: meta.folderId,
            updatedAt: nil)
    }

    // MARK: re-transcribing on request

    enum ManualBackfillError: LocalizedError {
        /// The cap in `TranscriptCoverage.BackfillPolicy.maxManualRetries` is
        /// spent for this recording. The menu item is already disabled in that
        /// case; this is the backstop for a screen that was open while the last
        /// run finished elsewhere.
        case retryBudgetSpent

        var errorDescription: String? {
            switch self {
            case .retryBudgetSpent:
                return String(
                    localized: "This recording has been re-transcribed as many times as allowed.")
            }
        }
    }

    /// Queue a re-transcription somebody asked for, on a recording that is
    /// already in the cloud.
    ///
    /// The same queue the automatic backfill uses, and deliberately so: the
    /// work is nearly identical — transcribe, push the metadata, leave the
    /// audio in the cloud alone — and a second mechanism would be a second set
    /// of retry, persistence and cap bugs. What is different is how it got
    /// there, which is what `manualRetries` records, and what follows from
    /// that: a manual run transcribes the whole file and replaces the
    /// transcript, where the automatic one sends only the gaps.
    ///
    /// `audio` is **copied**, not moved, unlike `enqueueBackfill`. The file it
    /// points at is the one in `LocalAudioStore` that the player on screen is
    /// reading from — moving it out would stop playback mid-sentence and make
    /// the recording look un-downloaded while its own re-transcription ran.
    ///
    /// Personal scope only. The caller enforces that (the entry point is hidden
    /// in org scope) because only the personal endpoints can be re-pushed from
    /// the phone at all.
    static func enqueueManualBackfill(
        summary: CloudRecordingSummary, meta: RecordingMeta, audioAt audio: URL
    ) throws {
        let id = summary.id
        let budget = manualRetryBudget()
        guard budget.allowsRetry(for: id) else { throw ManualBackfillError.retryBudgetSpent }

        let folderId = meta.folderId ?? summary.folderId
        let createdAt = meta.createdAt > 0 ? meta.createdAt : summary.createdAt
        let pending = PendingUpload(
            id: id,
            startedAt: Date(timeIntervalSince1970: createdAt / 1_000),
            durationMs: max(meta.durationMs, summary.durationMs),
            // What the recording reads as today. It is only a fallback — the
            // new transcript replaces it — but a request that carried no
            // transcript at all would push a blank one if the job came back
            // empty and the fallback path were ever taken.
            segments: meta.segments.filter { $0.isFinal && !$0.id.hasSuffix("-tail") },
            defaultSave: SaveDestination(scope: "personal", orgId: nil, folderId: folderId),
            source: summary.source.isEmpty ? "live" : summary.source,
            title: meta.title.isEmpty ? (summary.title.isEmpty ? nil : summary.title) : meta.title)

        let destination = try backfillAudioURL(for: id)
        if FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.removeItem(at: destination)
        }
        try FileManager.default.copyItem(at: audio, to: destination)

        // Over any request already sitting in the queue for this recording —
        // an automatic backfill, or one of these whose run never landed. There
        // is one audio file and one manifest per id, so this replaces it rather
        // than racing it.
        let queued = backfillRequest(id: id)?.manualRetries ?? 0
        let request = BackfillRequest(
            pending: pending,
            folderId: folderId,
            manualRetries: max(queued + 1, budget.nextAttempt(for: id)))
        do {
            try JSONEncoder().encode(request).write(
                to: backfillManifestURL(for: id), options: .atomic)
        } catch {
            // An Ogg with no manifest beside it is invisible to `loadBackfills`
            // and would sit in Application Support for the life of the install.
            try? FileManager.default.removeItem(at: destination)
            throw error
        }
    }

    /// Whether this recording has a re-transcription waiting or in flight, so a
    /// caller can decline to offer a second one.
    ///
    /// The coarse question, kept for callers that only need a yes/no. Anything
    /// that *shows* the answer should ask `backfillState(for:)` instead —
    /// "waiting" and "in flight" are the two this cannot tell apart, and
    /// conflating them is what left the spinner running forever.
    static func hasQueuedBackfill(for id: String) -> Bool {
        backfillState(for: id) != .none
    }

    static func manualRetriesRemaining(for id: String) -> Int {
        manualRetryBudget().remaining(for: id)
    }

    private static func backfillRequest(id: String) -> BackfillRequest? {
        guard let url = try? backfillManifestURL(for: id),
            let data = try? Data(contentsOf: url)
        else { return nil }
        return try? JSONDecoder().decode(BackfillRequest.self, from: data)
    }

    /// Beside the two queues rather than in `UserDefaults`: this is a record of
    /// money spent, and it belongs in the same container that survives the same
    /// events the queued audio does.
    private static func manualRetryLedgerURL() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true)
        let directory = base.appendingPathComponent("Parley", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent("ManualRetries.json")
    }

    /// An unreadable or absent ledger reads as an empty one. The failure mode
    /// that matters is the other direction: a ledger that could not be read
    /// must not lock somebody out of a recording they have never re-run.
    static func manualRetryBudget() -> ManualRetryBudget {
        guard let url = try? manualRetryLedgerURL(),
            let data = try? Data(contentsOf: url),
            let budget = try? JSONDecoder().decode(ManualRetryBudget.self, from: data)
        else { return ManualRetryBudget() }
        return budget
    }

    private static func spendManualRetry(for id: String) {
        var budget = manualRetryBudget()
        budget.spend(for: id)
        guard let url = try? manualRetryLedgerURL(),
            let data = try? JSONEncoder().encode(budget)
        else { return }
        try? data.write(to: url, options: .atomic)
    }
}

/// Which recordings have a backfill run alive **in this process, right now**.
///
/// The queue's own files cannot answer that. A manifest left behind by a job
/// iOS killed on the lock screen is byte-for-byte the same as one belonging to
/// a job that is mid-transcription, which is why "Re-transcribing…" used to
/// stick until a force-quit: the screen was reading `fileExists` and calling it
/// progress. So the fact lives in memory instead, where it dies with the
/// process that owned it — a run cannot outlive the thing running it, and a
/// relaunch therefore reads `.queued` and offers the retry.
///
/// A locked box rather than an actor because the detail screen asks while it is
/// laying out, and there is nowhere in a `View` to `await` an answer.
private final class RunningBackfills: @unchecked Sendable {
    static let shared = RunningBackfills()
    private let lock = NSLock()
    private var ids: Set<String> = []

    func contains(_ id: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return ids.contains(id)
    }

    func begin(_ id: String) {
        lock.lock()
        ids.insert(id)
        lock.unlock()
    }

    func end(_ id: String) {
        lock.lock()
        ids.remove(id)
        lock.unlock()
    }
}

/// Upload ids claimed by a pass in this process. Same locked box as
/// `RunningBackfills`, but claimed atomically: two passes that both see an
/// entry must not both send it.
private final class InFlightIds: @unchecked Sendable {
    private let lock = NSLock()
    private var ids: Set<String> = []

    func claim(_ id: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return ids.insert(id).inserted
    }

    func release(_ id: String) {
        lock.lock()
        ids.remove(id)
        lock.unlock()
    }
}

/// Serializes passes over the backfill queue.
///
/// An actor on its own does not do this. A drain suspends on every network
/// call, and an actor lets the next caller in at every suspension point, so two
/// `drain` bodies would happily interleave inside one actor. The gate therefore
/// keeps a handle on the pass in flight and makes a later caller wait for it
/// before taking its own turn.
///
/// Without it, launch, sign-in, every foregrounding and the Re-transcribe tap
/// can all be walking the same directory at once: the same hour of audio
/// transcribed twice, pushed twice, and — worst — charged twice against
/// `ManualRetryBudget`, so one re-run the user asked for eats two of the three
/// they are allowed. Android has the same gate (`TranscriptBackfiller`'s
/// `drainMutex`); iOS had nothing.
///
/// Chained rather than coalesced, deliberately. A caller that has just written
/// a manifest needs a pass that *starts after* its write, and joining one that
/// took its snapshot of the directory earlier would silently not run it.
private actor BackfillDrainGate {
    static let shared = BackfillDrainGate()

    /// The last pass handed out. A new caller queues behind it rather than
    /// beside it, and the chain is released once nothing is waiting so the
    /// actor does not hold the final pass — and its result — alive for the
    /// life of the process.
    private var tail: Task<MeetingUploader.BackfillResult, Never>?

    /// Set when a pass was refused for quota. Automatic passes skip until it
    /// has passed, so every foregrounding does not re-send an hour of audio to
    /// a server that will say 402 again. In memory on purpose: a fresh launch
    /// tries once more, since the quota may have reset in between.
    private var quotaPausedUntil: Date?
    static let quotaPause: TimeInterval = 3_600

    func drain(
        cloud: CloudClient,
        manual: Bool,
        onRepaired: (@MainActor @Sendable (String) -> Void)?
    ) async -> MeetingUploader.BackfillResult {
        if !manual, let until = quotaPausedUntil, Date() < until { return .skipped }
        let previous = tail
        let pass = Task {
            _ = await previous?.value
            return await MeetingUploader.drainBackfills(cloud: cloud, onRepaired: onRepaired)
        }
        tail = pass
        let result = await pass.value
        if tail == pass { tail = nil }
        noteQuota(result)
        return result
    }

    private func noteQuota(_ result: MeetingUploader.BackfillResult) {
        if (result.failure as? CloudError)?.status == 402 {
            quotaPausedUntil = Date().addingTimeInterval(Self.quotaPause)
        } else if result.failure == nil {
            quotaPausedUntil = nil
        }
    }
}
