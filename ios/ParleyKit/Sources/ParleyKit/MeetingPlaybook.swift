import Foundation

/// A meeting draft's playbook — the desktop's `MeetingPlaybook`
/// (`src/lib/meeting/playbook.ts`): how to steer when the other side says
/// something specific (`branches`), and where the conversation can go next
/// when it runs dry (`topics`). What to ask is the draft's agenda, not part of
/// the playbook. The live suggestions (`LiveSuggest`) send it to the cloud,
/// which picks from it.
///
/// Decoding is the desktop's `normalizePlaybook`: missing or malformed lists
/// are empty, malformed or blank items are dropped, texts are trimmed and
/// capped, ids are kept (or minted when absent), and each list is capped. A
/// legacy `questions` list is ignored (the desktop folds it into the agenda
/// when it reads the draft; the phone reads the agenda the cloud has).
public struct MeetingPlaybook: Codable, Equatable, Sendable {
    /// When the other side says `when`, steer with `then`.
    public struct Branch: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public let when: String
        public let then: String

        public init(id: String, when: String, then: String) {
            self.id = id
            self.when = when
            self.then = then
        }
    }

    /// A direction the conversation can take when it runs dry.
    public struct Topic: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public let text: String

        public init(id: String, text: String) {
            self.id = id
            self.text = text
        }
    }

    public let branches: [Branch]
    public let topics: [Topic]

    public var isEmpty: Bool { branches.isEmpty && topics.isEmpty }

    /// Items per list; the cloud's validation (parley-internal drafts.ts).
    public static let maxItems = 30
    /// Characters per text field.
    public static let maxText = 300
    private static let maxId = 128

    public init(branches: [Branch] = [], topics: [Topic] = []) {
        self.branches = branches
        self.topics = topics
    }

    private enum CodingKeys: String, CodingKey { case branches, topics }

    /// One list item as it came over the wire, every field optional.
    private struct RawItem: Decodable {
        let id: String?
        let when: String?
        let then: String?
        let text: String?

        private enum CodingKeys: String, CodingKey { case id, when, then, text }

        init(from decoder: Decoder) throws {
            // Must be an object; anything else is dropped by `Lossy`.
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? nil
            when = (try? c.decodeIfPresent(String.self, forKey: .when)) ?? nil
            then = (try? c.decodeIfPresent(String.self, forKey: .then)) ?? nil
            text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? nil
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func items(_ key: CodingKeys) -> [RawItem] {
            let raw = ((try? c.decodeIfPresent([Lossy<RawItem>].self, forKey: key)) ?? nil) ?? []
            return raw.compactMap(\.value)
        }
        branches = Array(
            items(.branches)
                .map { Branch(id: Self.id($0.id), when: Self.text($0.when), then: Self.text($0.then)) }
                .filter { !$0.when.isEmpty && !$0.then.isEmpty }
                .prefix(Self.maxItems))
        topics = Array(
            items(.topics)
                .map { Topic(id: Self.id($0.id), text: Self.text($0.text)) }
                .filter { !$0.text.isEmpty }
                .prefix(Self.maxItems))
    }

    private static func text(_ v: String?) -> String {
        String((v ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxText))
    }

    private static func id(_ v: String?) -> String {
        if let v, !v.isEmpty, v.utf16.count <= maxId { return v }
        return UUID().uuidString.lowercased()
    }
}
