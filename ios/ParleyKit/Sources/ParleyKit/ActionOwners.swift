import Foundation

/// 後續行動 by whose they are: one group per owner, kept in step with the
/// speaker names — the desktop's `speakers/owners.ts`.
///
/// The model names an owner by the label the transcript showed it ("Speaker 2",
/// or a name the user had already typed). An owner that is a speaker is tied
/// to the speaker's key (`ownerKey`, or matched by name), so renaming the
/// speaker on 回放 renames the group too.
extension RecordingMeta {
    public struct ActionOwnerGroup: Identifiable, Sendable, Equatable {
        public enum Kind: Sendable, Equatable {
            /// A speaker in the transcript; `isSelf` when it is the user.
            case speaker(key: String, isSelf: Bool)
            /// A name the meeting used for someone who did not speak.
            case named
            /// No owner the transcript made clear.
            case unassigned
        }

        public let kind: Kind
        /// The heading: the speaker's current label, the owner as written, or
        /// nil for `unassigned` (the screen says 未指定).
        public let name: String?
        public let items: [ActionItem]

        public var id: String {
            switch kind {
            case .speaker(let key, _): "speaker:\(key)"
            case .named: "named:\(name ?? "")"
            case .unassigned: "unassigned"
            }
        }
    }

    /// The action items grouped by owner: the user first, then the other
    /// speakers in the order they first spoke, then owners who never spoke in
    /// the order their items come, then the items nobody owns. Items keep the
    /// analysis's order (importance) inside each group.
    public var actionItemsByOwner: [ActionOwnerGroup] {
        let items = actionItems
        guard !items.isEmpty else { return [] }
        let segs = segments.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let me = DeliverySpeakers.resolveSelf(segs, marked: selfSpeaker)

        // One line per speaker, in order of first appearance.
        var speakerOrder: [String] = []
        var lineOf: [String: TranscriptSegment] = [:]
        for seg in segs.sorted(by: { $0.startMs < $1.startMs }) {
            let key = Self.speakerKey(seg)
            if lineOf[key] == nil {
                lineOf[key] = seg
                speakerOrder.append(key)
            }
        }

        var bySpeaker: [String: [ActionItem]] = [:]
        var named: [(name: String, items: [ActionItem])] = []
        var unassigned: [ActionItem] = []
        for item in items {
            if let key = ownerSpeakerKey(item, lines: lineOf) {
                bySpeaker[key, default: []].append(item)
            } else if let owner = item.owner {
                if let i = named.firstIndex(where: { Self.norm($0.name) == Self.norm(owner) }) {
                    named[i].items.append(item)
                } else {
                    named.append((owner, [item]))
                }
            } else {
                unassigned.append(item)
            }
        }

        let isSelf: (String) -> Bool = { key in
            guard let me, let line = lineOf[key] else { return false }
            return me.isSelf(line)
        }
        let speakers = speakerOrder.filter { bySpeaker[$0] != nil }
        let ordered = speakers.filter(isSelf) + speakers.filter { !isSelf($0) }
        var groups = ordered.map { key in
            ActionOwnerGroup(
                kind: .speaker(key: key, isSelf: isSelf(key)),
                name: speakerLabel(for: lineOf[key]!), items: bySpeaker[key] ?? [])
        }
        groups += named.map { ActionOwnerGroup(kind: .named, name: $0.name, items: $0.items) }
        if !unassigned.isEmpty {
            groups.append(ActionOwnerGroup(kind: .unassigned, name: nil, items: unassigned))
        }
        return groups
    }

    /// Write down which speaker each action item belongs to, while the owner
    /// the model wrote still matches a speaker's name — the desktop's
    /// `withOwnerKeys`. Run before a rename: once the speaker is renamed, an
    /// owner written as their old label ("講者 A") no longer matches anyone,
    /// and their items would fall out of their group on 後續行動. Items
    /// already keyed, or naming nobody who spoke, are left as they are.
    /// Returns whether anything was written.
    @discardableResult
    public mutating func stampActionOwnerKeys() -> Bool {
        guard var arr = raw["actionItems"] as? [[String: Any]] else { return false }
        let lines = Self.firstLines(segments)
        let items = actionItems
        var changed = false
        for index in arr.indices {
            let id = arr[index]["id"] as? String ?? "action-\(index)"
            guard let item = items.first(where: { $0.id == id }), item.ownerKey == nil,
                let key = ownerSpeakerKey(item, lines: lines)
            else { continue }
            arr[index]["ownerKey"] = key
            changed = true
        }
        if changed { raw["actionItems"] = arr }
        return changed
    }

    /// One line per speaker, keyed by speaker.
    static func firstLines(_ segments: [TranscriptSegment]) -> [String: TranscriptSegment] {
        var lineOf: [String: TranscriptSegment] = [:]
        for seg in segments.sorted(by: { $0.startMs < $1.startMs })
        where !seg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let key = speakerKey(seg)
            if lineOf[key] == nil { lineOf[key] = seg }
        }
        return lineOf
    }

    /// The speaker an item's owner is: its `ownerKey` when that speaker is in
    /// the transcript, else the one speaker whose current name or one of whose
    /// default labels the owner is (`ownerSpeakerKey`). nil when it names no
    /// speaker, or more than one could be meant.
    func ownerSpeakerKey(_ item: ActionItem, lines: [String: TranscriptSegment]) -> String? {
        if let key = item.ownerKey, lines[key] != nil { return key }
        guard let owner = item.owner else { return nil }
        let want = Self.norm(owner)
        guard !want.isEmpty else { return nil }
        let micSpeakers = Set(lines.values.filter { $0.source == "me" && $0.speaker > 0 }.map(\.speaker)).count
        let names = speakerNames
        let hits = lines.filter { key, line in
            if let custom = names[key], Self.norm(custom) == want { return true }
            // A name this speaker had before a rename (on any device).
            if speakerAliases[key]?.contains(where: { Self.norm($0) == want }) == true { return true }
            // The label they had before anyone named them, in this language.
            if Self.norm(Self.speakerLabel(for: line, names: [:])) == want { return true }
            // The label on screen now, in this language — a name the user saw
            // and the model may have been given.
            if Self.norm(speakerLabel(for: line)) == want { return true }
            if Self.knownDefaultLabels(line, micSpeakers: micSpeakers).contains(where: { Self.norm($0) == want }) {
                return true
            }
            return Self.formerScreenLabels(line).contains { Self.norm($0) == want }
        }
        return hits.count == 1 ? hits.first?.key : nil
    }

    /// Every English label the desktop may have given this speaker in a prompt
    /// (`knownDefaultLabels`, speakers/labels.ts).
    static func knownDefaultLabels(_ s: TranscriptSegment, micSpeakers: Int) -> [String] {
        let n = s.speaker > 0 ? s.speaker : 1
        var out: [String]
        switch s.source {
        case "mix":
            out = ["Speaker \(n)"]
        case "me":
            let several = micSpeakers > 1 || s.speaker > 1
            out = [several ? "Me \(n)" : "Me", s.speaker > 1 ? "Me \(n)" : "Me"]
            out.append(s.speaker > 1 ? "Speaker \(s.speaker)" : "You")
        default:
            out = [s.speaker > 0 ? "Remote \(s.speaker)" : "Them"]
        }
        var seen = Set<String>()
        return out.filter { seen.insert($0).inserted }
    }

    /// The default labels a speaker was shown under before #809 unified them
    /// as 說話者 N — what an owner written back then may still say: a phone
    /// speaker's letter (講者 A / Speaker A), the other side's 對方 N (and
    /// 對方 / Them for its first voice), and the desktop's 遠端 N.
    static func formerScreenLabels(_ s: TranscriptSegment) -> [String] {
        switch s.source {
        case "me":
            return []
        case "them":
            guard s.speaker > 0 else { return [] }
            var out = ["對方 \(s.speaker)", "遠端 \(s.speaker)"]
            if s.speaker == 1 { out += ["對方", "Them"] }
            return out
        default:
            let letter = speakerLetter(s.speaker)
            return letter.isEmpty ? [] : ["講者 \(letter)", "Speaker \(letter)"]
        }
    }

    static func norm(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}
