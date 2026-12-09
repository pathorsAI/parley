import Foundation

/// DTOs for the Parley cloud (`api.parley.tw`). Field names mirror the
/// desktop's `src/lib/cloud/types.ts` — camelCase JSON, epoch-ms numbers.

public struct CloudUser: Codable, Equatable, Sendable {
    public let id: String
    public let name: String?
    public let email: String
    public let image: String?

    public init(id: String, name: String?, email: String, image: String?) {
        self.id = id
        self.name = name
        self.email = email
        self.image = image
    }
}

public struct CloudRecordingSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public var title: String
    /// "live" | "upload" | "extension" — kept a string so a source this
    /// build has never heard of still decodes. Read it through `sourceKind`.
    public let source: String
    public let createdAt: Double
    public let durationMs: Double
    public let speakerCount: Int?
    public let findingsCount: Int?
    public let actionItemsCount: Int?
    public let hasAudio: Bool
    public let snippet: String?
    public var folderId: String?
    /// Server push time (epoch ms) — last-writer-wins ordering across devices.
    public let updatedAt: Double?
    /// Which extension imported the recording ("recall-meet"), when `source`
    /// is "extension". Optional: older payloads and every other source omit it.
    public let extensionId: String?

    public init(
        id: String, title: String, source: String, createdAt: Double, durationMs: Double,
        speakerCount: Int?, findingsCount: Int?, actionItemsCount: Int?, hasAudio: Bool,
        snippet: String?, folderId: String?, updatedAt: Double?, extensionId: String? = nil
    ) {
        self.id = id
        self.title = title
        self.source = source
        self.createdAt = createdAt
        self.durationMs = durationMs
        self.speakerCount = speakerCount
        self.findingsCount = findingsCount
        self.actionItemsCount = actionItemsCount
        self.hasAudio = hasAudio
        self.snippet = snippet
        self.folderId = folderId
        self.updatedAt = updatedAt
        self.extensionId = extensionId
    }

    /// Where the recording came from, as the library marks it.
    public var sourceKind: RecordingSourceKind { RecordingSourceKind(source: source) }

    /// Imported by a third-party extension rather than recorded or uploaded.
    public var isExtension: Bool { sourceKind == .extension }
}

/// Where a recording came from — the `source` field of a summary and its meta,
/// mapped once so views never compare raw strings.
public enum RecordingSourceKind: Equatable, Sendable {
    /// Captured live in an app (`"live"`).
    case live
    /// An imported audio file (`"upload"`) — and any source this build does
    /// not know, which is the most neutral thing to call it.
    case upload
    /// Imported through a Parley Cloud extension (`"extension"`).
    case `extension`

    public init(source: String) {
        switch source {
        case "live": self = .live
        case "extension": self = .extension
        default: self = .upload
        }
    }
}

public struct CloudFolder: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public var name: String
    public let orgId: String?
    public let createdAt: Double?
    public let updatedAt: Double?
    /// The user's own note on what goes in the folder (`"note": string | null`),
    /// read by the filing pass. nil when unset, and on servers that predate it.
    public var note: String?

    public init(
        id: String, name: String, orgId: String?, createdAt: Double?, updatedAt: Double?,
        note: String? = nil
    ) {
        self.id = id
        self.name = name
        self.orgId = orgId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.note = note
    }
}

public struct CloudOrg: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let slug: String?
    /// Present only from `/orgs/mine` (better-auth's own list drops it).
    public let role: String?

    public init(id: String, name: String, slug: String?, role: String?) {
        self.id = id
        self.name = name
        self.slug = slug
        self.role = role
    }
}

public struct HostedQuota: Codable, Equatable, Sendable {
    public let plan: String?
    public let sttSecondsUsed: Double?
    public let sttSecondsLimit: Double?
    public let llmCreditsUsed: Double?
    public let llmCreditsLimit: Double?
    public let periodResetTs: Double?

    public init(
        plan: String?, sttSecondsUsed: Double?, sttSecondsLimit: Double?,
        llmCreditsUsed: Double?, llmCreditsLimit: Double?, periodResetTs: Double?
    ) {
        self.plan = plan
        self.sttSecondsUsed = sttSecondsUsed
        self.sttSecondsLimit = sttSecondsLimit
        self.llmCreditsUsed = llmCreditsUsed
        self.llmCreditsLimit = llmCreditsLimit
        self.periodResetTs = periodResetTs
    }
}

/// Transcript-bearing recording meta — the subset of the desktop's
/// `HistoryEntry` the phone renders. Unknown fields are preserved on
/// round-trip via `raw` so a phone-side folder move can re-push the meta
/// without dropping desktop-only analysis (brief, intel, delivery …).
public struct RecordingMeta: @unchecked Sendable {
    /// The full HistoryEntry JSON. Kept as a dictionary (not typed Codable) so
    /// desktop-only fields survive a phone-side round-trip untouched; treated
    /// as immutable-after-decode, hence the @unchecked Sendable.
    public var raw: [String: Any]

    public init(raw: [String: Any]) { self.raw = raw }

    public var id: String { raw["id"] as? String ?? "" }
    public var title: String {
        get { raw["title"] as? String ?? "" }
        set { raw["title"] = newValue }
    }
    public var createdAt: Double { raw["createdAt"] as? Double ?? 0 }
    public var durationMs: Double { raw["durationMs"] as? Double ?? 0 }
    public var speakerNames: [String: String] { raw["speakerNames"] as? [String: String] ?? [:] }
    public var folderId: String? {
        get { raw["folderId"] as? String }
        set { raw["folderId"] = newValue as Any? ?? NSNull() }
    }

    /// True once the filing pass has COMPLETED for this recording, whichever
    /// device ran it.
    ///
    /// This is not bookkeeping for the phone's own benefit: the desktop reads
    /// the same flag off the same synced meta to decide whether to spend its
    /// filing pass on a recording (`HistoryEntry.filingSuggested`,
    /// `src/lib/history/types.ts`). A `null` suggestion cannot tell "never ran"
    /// apart from "ran, and the user has already dealt with it", so without this
    /// the Mac would ask again about a recording the user renamed and filed on
    /// their phone — and would spend a second pass to do it.
    public var filingSuggested: Bool {
        get { raw["filingSuggested"] as? Bool ?? false }
        set { raw["filingSuggested"] = newValue }
    }

    public var segments: [TranscriptSegment] {
        guard let arr = raw["segments"] as? [[String: Any]] else { return [] }
        return arr.compactMap { s in
            guard let id = s["id"] as? String, let text = s["text"] as? String else { return nil }
            return TranscriptSegment(
                id: id,
                source: s["source"] as? String ?? "mix",
                speaker: s["speaker"] as? Int ?? 0,
                text: text,
                isFinal: s["isFinal"] as? Bool ?? true,
                startMs: UInt64(s["startMs"] as? Double ?? 0),
                endMs: UInt64(s["endMs"] as? Double ?? 0))
        }
    }

    /// The desktop's speaker label rules (`defaultSpeakerLabel`, store.ts):
    /// user names override; `mix` falls back to 「講者 A」/ "Speaker A".
    ///
    /// The fallbacks are display text, so they come out of this package's own
    /// catalog (`Resources/Localizable.xcstrings`) rather than as literals —
    /// a Chinese phone was reading "Speaker 1" over Chinese transcript lines.
    /// The filled-in forms are `%@` / `%lld` format strings applied afterwards,
    /// not interpolated into the lookup key: `"Speaker \(n)"` as a key would be
    /// a different, untranslatable key for every speaker index.
    public func speakerLabel(for seg: TranscriptSegment) -> String {
        Self.speakerLabel(for: seg, names: speakerNames)
    }

    /// The same rules for a caller that holds the name map without the rest of
    /// the meta — the filing pass renders a transcript for the model out of
    /// segments alone. Kept as the one implementation so a label the user reads
    /// on screen and a label the model reads in the prompt can never disagree
    /// about who was speaking.
    static func speakerLabel(for seg: TranscriptSegment, names: [String: String]) -> String {
        let key = "\(seg.source)-\(seg.speaker)"
        if let name = names[key], !name.isEmpty { return name }
        switch seg.source {
        case "me":
            return seg.speaker <= 1
                ? String(localized: "You", bundle: .module)
                : numbered("You %lld", seg.speaker)
        case "them":
            // 說話者 N, as on the desktop — not 對方 N, and not 對方 for the
            // first remote voice, so a recording names each speaker the same
            // way on every device and in copied text (#809). Only an
            // unnumbered other side is 對方.
            return seg.speaker == 0
                ? String(localized: "Them", bundle: .module)
                : numbered("Remote %lld", seg.speaker)
        default:
            // A phone's own speakers are 說話者 N too, the desktop's numbers
            // for the same recording (they were letters, 講者 A, before #809).
            // An index of 0 means the provider has not decided who is talking,
            // and an ellipsis admits that rather than naming someone.
            guard seg.speaker > 0 else { return "…" }
            return numbered("Speaker %lld", seg.speaker)
        }
    }

    private static func numbered(_ key: String.LocalizationValue, _ n: Int) -> String {
        String(format: String(localized: key, bundle: .module), n)
    }

    /// One line of the whole-recording analysis (`TimelineEvent`, types.ts). The
    /// phone reads a recording rather than analysing one, so only the fields it
    /// can show are lifted out of `raw`.
    public struct Finding: Identifiable, Sendable, Equatable {
        public let id: String
        /// Moment on the recording timeline.
        public let atMs: UInt64
        public let title: String
        public let detail: String
        /// `info`, `warn` or `critical`; `info` when the entry does not say.
        public let severity: String

        public init(id: String, atMs: UInt64, title: String, detail: String, severity: String = "info") {
            self.id = id
            self.atMs = atMs
            self.title = title
            self.detail = detail
            self.severity = severity
        }
    }

    /// The findings the desktop's analysis left on this recording, in timeline
    /// order. Empty when the recording has not been analysed.
    public var findings: [Finding] {
        guard let arr = raw["findings"] as? [[String: Any]] else { return [] }
        return arr.enumerated().compactMap { index, f in
            guard let title = f["title"] as? String, !title.isEmpty else { return nil }
            return Finding(
                id: f["id"] as? String ?? "finding-\(index)",
                atMs: UInt64(max(0, f["atMs"] as? Double ?? 0)),
                title: title,
                detail: f["detail"] as? String ?? "",
                severity: f["severity"] as? String ?? "info")
        }
        .sorted { $0.atMs < $1.atMs }
    }

    /// The analysis's short read of the meeting (`HistoryEntry.brief`), as the
    /// markdown-lite the desktop saves it in. Empty when there is none.
    public var brief: String {
        (raw["brief"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A post-meeting next step (`ActionItem`, types.ts).
    public struct ActionItem: Identifiable, Sendable, Equatable {
        public let id: String
        public let text: String
        public let done: Bool
        /// Where on the recording it came from, when the analysis could say.
        public let atMs: UInt64?
        /// Whose follow-up it is (`ActionItem.side`, types.ts): `us` for the
        /// user's own side, `them` for the other party. nil on items made
        /// before sides existed — those read as one flat list, as on the
        /// desktop.
        public let side: Side?
        /// Who should do it, by the name the meeting used. nil when the
        /// transcript does not make it clear.
        public let owner: String?
        /// The speaker key `owner` is, when the analysis tied it to one — so a
        /// later rename of that speaker renames the owner (`ownerKey`,
        /// speakers/owners.ts).
        public let ownerKey: String?

        public enum Side: String, Sendable {
            case us, them
        }

        public init(
            id: String, text: String, done: Bool, atMs: UInt64?, side: Side? = nil,
            owner: String? = nil, ownerKey: String? = nil
        ) {
            self.id = id
            self.text = text
            self.done = done
            self.atMs = atMs
            self.side = side
            self.owner = owner
            self.ownerKey = ownerKey
        }
    }

    /// The action items, in the order the analysis wrote them — which is the
    /// order of importance, not of time, so they are not re-sorted.
    public var actionItems: [ActionItem] {
        guard let arr = raw["actionItems"] as? [[String: Any]] else { return [] }
        return arr.enumerated().compactMap { index, item in
            guard let text = item["text"] as? String,
                !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return nil }
            return ActionItem(
                id: item["id"] as? String ?? "action-\(index)",
                text: text,
                done: item["done"] as? Bool ?? false,
                atMs: (item["atMs"] as? Double).map { UInt64(max(0, $0)) },
                side: (item["side"] as? String).flatMap(ActionItem.Side.init(rawValue:)),
                owner: (item["owner"] as? String).flatMap { owner in
                    let trimmed = owner.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? nil : trimmed
                },
                ownerKey: (item["ownerKey"] as? String).flatMap { $0.isEmpty ? nil : $0 })
        }
    }

    /// Tick or untick one action item in place. Everything else about the item
    /// — and every field the phone does not model — is left as it was.
    public mutating func setActionItem(_ id: String, done: Bool) {
        guard var arr = raw["actionItems"] as? [[String: Any]] else { return }
        for index in arr.indices where (arr[index]["id"] as? String ?? "action-\(index)") == id {
            arr[index]["done"] = done
        }
        raw["actionItems"] = arr
    }

    /// Whether there is anything for a summary to show: a brief, a finding, or
    /// an action item. What the detail screen opens on is decided by this.
    public var hasAnalysis: Bool {
        !brief.isEmpty || !findings.isEmpty || !actionItems.isEmpty
    }

    /// The filing suggestion still waiting on the user
    /// (`HistoryEntry.filingSuggestion`). The desktop clears it to `null` once it
    /// is accepted or dismissed — the suggestion is a prompt, not a property of
    /// the recording — so non-nil here means "pending". Setting nil writes that
    /// same `null`.
    public var filingSuggestion: FilingSuggestion? {
        get {
            guard let dict = raw["filingSuggestion"] as? [String: Any] else { return nil }
            let folders = (dict["folders"] as? [[String: Any]] ?? []).compactMap {
                folder -> FilingFolderSuggestion? in
                guard let name = folder["name"] as? String, !name.isEmpty else { return nil }
                return FilingFolderSuggestion(
                    folderId: folder["folderId"] as? String, name: name,
                    reason: folder["reason"] as? String ?? "")
            }
            let title = dict["title"] as? String ?? ""
            guard !title.isEmpty || !folders.isEmpty else { return nil }
            return FilingSuggestion(title: title, folders: folders)
        }
        set {
            guard let newValue else {
                raw["filingSuggestion"] = NSNull()
                return
            }
            raw["filingSuggestion"] = [
                "title": newValue.title,
                "folders": newValue.folders.map { folder -> [String: Any] in
                    [
                        "folderId": folder.folderId as Any? ?? NSNull(),
                        "name": folder.name,
                        "reason": folder.reason,
                    ]
                },
            ] as [String: Any]
        }
    }
}

// MARK: replacing a transcript in place

extension RecordingMeta {
    /// The wire shape `segments` takes inside a `HistoryEntry` — the inverse of
    /// the `segments` getter above, and the only place either queue writes it.
    /// `isFinal` is always true: nothing tentative is ever persisted.
    public static func encode(_ segments: [TranscriptSegment]) -> [[String: Any]] {
        segments.map { segment in
            [
                "id": segment.id, "source": segment.source, "speaker": segment.speaker,
                "text": segment.text, "isFinal": true,
                "startMs": Double(segment.startMs), "endMs": Double(segment.endMs),
            ] as [String: Any]
        }
    }

    /// Swap in a transcript produced by a later, better pass over the same
    /// audio, and change nothing else.
    ///
    /// Surgical on purpose. A re-transcription of a recording that has been
    /// around for a while is not a fresh upload: the entry may carry speaker
    /// names somebody typed, findings and action items from a desktop analysis,
    /// a brief, meeting context, a filing decision. Rebuilding the meta from
    /// the new transcript would be correct about the words and would silently
    /// throw all of that away — a far worse outcome than the thin transcript
    /// the person was trying to fix.
    ///
    /// `speakerNames` is the one field this arguably *should* clear, since a
    /// second diarization pass can number the speakers differently. It is kept
    /// anyway: a name attached to the wrong turn is visible and fixable in
    /// seconds, and a name the user typed and then lost is neither.
    ///
    /// The duration is taken as whichever is longer, matching the queue's own
    /// reconciliation — a batch job's reported length can undershoot what the
    /// recording already knew about itself.
    public mutating func replaceTranscript(segments: [TranscriptSegment], durationMs: Double) {
        raw["segments"] = Self.encode(segments)
        raw["durationMs"] = max(durationMs, self.durationMs)
    }
}

extension CloudRecordingSummary {
    /// The library row, rebuilt from the meta it is being pushed beside — the
    /// way the desktop derives its summary from the entry on every save.
    ///
    /// Every push of a recording goes through here so that the two halves can
    /// never disagree: the library lists the summary and the report reads the
    /// meta, and a summary carried over from an older read (a library row, a
    /// detail screen's `let`, a request queued days ago) is what put an old
    /// title back in the list over a rename that had already landed in the
    /// meta. Callers fetch the meta fresh, change what they own, and push it
    /// with this.
    ///
    /// `fallback` only fills what a meta too sparse to describe itself cannot
    /// — an id, a title, a creation time — and says whether the audio is in
    /// the cloud when the meta does not. The folder is the meta's, always,
    /// nil included: a fallback folder would turn a push into a move.
    public init(projecting meta: RecordingMeta, fallback: CloudRecordingSummary? = nil) {
        let finals = meta.segments.filter { $0.isFinal }
        let audio = (meta.raw["audio"] as? String ?? "").trimmingCharacters(in: .whitespaces)
        self.init(
            id: meta.id.isEmpty ? (fallback?.id ?? "") : meta.id,
            title: meta.title.isEmpty ? (fallback?.title ?? "") : meta.title,
            source: (meta.raw["source"] as? String) ?? fallback?.source ?? "live",
            createdAt: meta.createdAt > 0 ? meta.createdAt : (fallback?.createdAt ?? 0),
            durationMs: max(meta.durationMs, fallback?.durationMs ?? 0),
            speakerCount: Self.speakerCount(of: finals),
            findingsCount: (meta.raw["findings"] as? [Any])?.count ?? 0,
            actionItemsCount: (meta.raw["actionItems"] as? [Any])?.count ?? 0,
            hasAudio: !audio.isEmpty || (fallback?.hasAudio ?? false),
            snippet: Self.snippet(of: finals),
            folderId: meta.folderId,
            // Server push time is the server's to set.
            updatedAt: nil,
            extensionId: (meta.raw["extensionId"] as? String) ?? fallback?.extensionId)
    }

    /// How many people the transcript accounts for. A transcript with turns in
    /// it always has at least one speaker, even when every turn came back
    /// unattributed.
    public static func speakerCount(of segments: [TranscriptSegment]) -> Int {
        let distinct = Set(segments.map { "\($0.source)-\($0.speaker)" }).count
        return max(distinct, segments.isEmpty ? 0 : 1)
    }

    /// The library row's preview line: the opening of the conversation, capped
    /// so a list request does not carry whole meetings.
    public static func snippet(of segments: [TranscriptSegment]) -> String {
        String(segments.prefix(3).map(\.text).joined(separator: " ").prefix(120))
    }

    /// The same summary, re-derived for a transcript that replaced the one it
    /// was built from.
    ///
    /// Only the three facts the transcript actually speaks for move: the
    /// speaker count, the preview line, and the duration. The title, the
    /// folder, and the analysis counts are somebody else's facts about this
    /// recording and survive a re-transcription untouched; `hasAudio` stays as
    /// it was because the audio in the cloud is the very file that was
    /// re-transcribed.
    public func replacingTranscript(segments: [TranscriptSegment], durationMs: Double)
        -> CloudRecordingSummary
    {
        CloudRecordingSummary(
            id: id, title: title, source: source, createdAt: createdAt,
            durationMs: max(durationMs, self.durationMs),
            speakerCount: Self.speakerCount(of: segments),
            findingsCount: findingsCount, actionItemsCount: actionItemsCount,
            hasAudio: hasAudio, snippet: Self.snippet(of: segments),
            folderId: folderId, updatedAt: updatedAt)
    }
}

/// An invitation into an organization, as `GET /auth/organization/list-user-invitations`
/// returns it (better-auth's organization plugin). The desktop's `CloudInvitation`
/// in `src/lib/cloud/types.ts` is the same shape.
public struct CloudInvitation: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let organizationId: String
    /// The org's display name. Present on `list-user-invitations`, which is the
    /// only list the phone reads.
    public let organizationName: String?
    public let role: String?
    public let status: String
    /// Milliseconds since the epoch. The server sends an ISO string; epoch
    /// milliseconds are tolerated too, as on the desktop. Invitations expire
    /// 48 hours after they are sent or renewed.
    public let expiresAtMs: Double?

    public init(
        id: String, organizationId: String, organizationName: String?, role: String?,
        status: String, expiresAtMs: Double?
    ) {
        self.id = id
        self.organizationId = organizationId
        self.organizationName = organizationName
        self.role = role
        self.status = status
        self.expiresAtMs = expiresAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case id, organizationId, organizationName, role, status, expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        organizationId = try c.decode(String.self, forKey: .organizationId)
        organizationName = try c.decodeIfPresent(String.self, forKey: .organizationName)
        role = try c.decodeIfPresent(String.self, forKey: .role)
        status = try c.decode(String.self, forKey: .status)
        if let ms = try? c.decodeIfPresent(Double.self, forKey: .expiresAt) {
            expiresAtMs = ms
        } else if let iso = try? c.decodeIfPresent(String.self, forKey: .expiresAt) {
            expiresAtMs = Self.parseISO(iso).map { $0.timeIntervalSince1970 * 1000 }
        } else {
            expiresAtMs = nil
        }
    }

    /// Whether this can still be accepted: pending and not past its expiry. An
    /// expired invitation is refused by the server, so it is not offered.
    public func isLive(now: Date = Date()) -> Bool {
        guard status == "pending" else { return false }
        guard let expiresAtMs else { return true }
        return expiresAtMs > now.timeIntervalSince1970 * 1000
    }

    private static func parseISO(_ s: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = withFraction.date(from: s) { return d }
        return ISO8601DateFormatter().date(from: s)
    }
}

/// The URL slug better-auth requires when an organization is created. Same rule
/// as the desktop's `toSlug` in `src/lib/cloud/orgs.ts`: lower-case ASCII words
/// joined by hyphens, at most 32 characters, then a short random suffix so two
/// orgs with the same name never collide. A name with no ASCII letters or
/// digits (a Chinese company name, say) falls back to `org`.
public enum OrgSlug {
    public static func make(name: String, suffix: String = OrgSlug.randomSuffix()) -> String {
        let words = name.lowercased()
            .split(whereSeparator: { ch in
                !(ch.isASCII && (ch.isLetter || ch.isNumber))
            })
        let base = String(words.joined(separator: "-").prefix(32))
        return "\(base.isEmpty ? "org" : base)-\(suffix)"
    }

    public static func randomSuffix() -> String {
        String(UUID().uuidString.lowercased().prefix(6))
    }
}
