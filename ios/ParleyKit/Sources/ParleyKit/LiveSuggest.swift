import Foundation

// Live suggestions (即時建議, the 教練 coach): while a meeting records, Parley
// Cloud proposes the user's next line after the other side finishes a
// sentence, or a few directions when the talk runs dry. The cloud picks — from
// the draft's playbook, the open agenda and a few generated lines — or stays
// silent; this side decides WHEN to ask, drops answers the conversation has
// already moved past, and puts away what has had its moment.
//
// A port of the desktop's pure rules: `src/lib/meeting/liveSuggest.ts`,
// `suggestMatch.ts`, `openingAgenda.ts` and `brief.ts` `meetingBriefText`.
// Everything here is pure; `LiveSuggestEngine` is the stateful adapter
// (the desktop's `liveSuggestRun.ts`). `swift test` holds it to the desktop's
// own cases (`LiveSuggestTests`).

public enum LiveSuggest {
    /// A turn: one line after the other side finished a sentence. A lull: up
    /// to three directions after a silence.
    public enum Mode: String, Codable, Equatable, Sendable {
        case turn
        case lull
    }

    /// The suggestion kinds the cloud may return.
    public static let kinds: Set<String> = ["question", "branch", "topic", "generated"]

    /// One suggestion as the cloud returns it.
    public struct Suggestion: Equatable, Sendable {
        /// Stable per candidate: `q:<id>`, `b:<id>`, `t:<id>`, `g:<hash>`.
        public let key: String
        /// question | branch | topic | generated
        public let kind: String
        /// The line to say (or, in a lull, the direction to take).
        public let text: String
        /// What triggered it: a branch's "when they say…", else nil.
        public let source: String?
        public let confidence: Double

        public init(key: String, kind: String, text: String, source: String? = nil, confidence: Double = 0) {
            self.key = key
            self.kind = kind
            self.text = text
            self.source = source
            self.confidence = confidence
        }
    }

    /// What is on screen: one line after a turn, up to three directions in a
    /// lull.
    public struct ShownCard: Equatable, Sendable {
        public let mode: Mode
        public let items: [Suggestion]
        /// Meeting clock (ms since start, the transcript's axis) when it appeared.
        public let atMs: Double
        /// How many final lines the transcript had then — what "the
        /// conversation moved on" is counted from.
        public let finalsAtShow: Int

        public init(mode: Mode, items: [Suggestion], atMs: Double, finalsAtShow: Int) {
            self.mode = mode
            self.items = items
            self.atMs = atMs
            self.finalsAtShow = finalsAtShow
        }
    }

    /// One final transcript line, as the cloud sees it.
    public struct Turn: Codable, Equatable, Sendable {
        public enum Who: String, Codable, Equatable, Sendable {
            case me
            case them
        }

        public let who: Who
        public let text: String
        public let endMs: Double

        public init(who: Who, text: String, endMs: Double) {
            self.who = who
            self.text = text
            self.endMs = endMs
        }
    }

    /// One agenda item, as the request and the opening card read it (the
    /// desktop's `TodoItem`).
    public struct AgendaEntry: Equatable, Sendable {
        public let id: String
        public let text: String
        public let done: Bool

        public init(id: String, text: String, done: Bool = false) {
            self.id = id
            self.text = text
            self.done = done
        }
    }

    // MARK: Timing

    /// Wait this long after the other side's last word before asking: a pause
    /// inside a sentence is not the end of a turn.
    public static let turnSettleMs: Double = 1_200
    /// Nobody has finished a line for this long → a lull.
    public static let lullMs: Double = 8_000
    /// At most one request this often, whatever happens…
    public static let minRequestGapMs: Double = 8_000
    /// …except right after the cloud said the topic has run dry (`stalled`)
    /// and had nothing to say: then directions come after this much quiet, and
    /// this soon after that request, instead of waiting out a full lull.
    public static let stalledLullMs: Double = 3_000
    /// A card leaves after this long on screen…
    public static let cardTtlMs: Double = 45_000
    /// …or once the transcript has this many new final lines since it appeared.
    public static let cardMaxNewFinals = 2
    /// How many final lines go to the cloud.
    public static let tailTurns = 16
    /// How many earlier suggestions go along for the cloud's cooldown.
    public static let shownSent = 30
    /// How long one request may take before it is not worth showing anymore.
    public static let requestTimeoutMs: Double = 6_000

    /// After a failure, stay quiet this long (wall clock): no point asking a
    /// service that is unavailable, over quota or throttling us every second.
    public static func backoffMs(status: Int?) -> Double {
        switch status {
        case 503: return 5 * 60_000  // the service is down
        case 402: return 10 * 60_000  // hosted quota used up
        case 429: return 30_000
        default: return 15_000
        }
    }

    // MARK: Transcript facts

    /// Who said a segment, for the coach. A mixed stream (one microphone in a
    /// room — every phone segment is `"mix"`) cannot tell, so it counts as the
    /// other side: a turn still ends.
    public static func whoSaid(source: String) -> Turn.Who {
        source == "me" ? .me : .them
    }

    public static func whoSaid(_ segment: TranscriptSegment) -> Turn.Who {
        whoSaid(source: segment.source)
    }

    /// The final, non-empty lines, oldest first (a stable sort by end time).
    public static func finalTurns(_ segments: [TranscriptSegment]) -> [Turn] {
        segments
            .filter { $0.isFinal && !trimmed($0.text).isEmpty }
            .map { Turn(who: whoSaid($0), text: trimmed($0.text), endMs: Double($0.endMs)) }
            .enumerated()
            .sorted { $0.element.endMs != $1.element.endMs ? $0.element.endMs < $1.element.endMs : $0.offset < $1.offset }
            .map(\.element)
    }

    /// The lines as the trigger should read them. When nothing has come
    /// through as the other side's all meeting, every line arrives as the
    /// user's and "the other side finished a line" would never happen; then
    /// any finished line may be theirs — better a suggestion after the user's
    /// own line than none all meeting.
    public static func turnsForTrigger(_ turns: [Turn]) -> [Turn] {
        if turns.contains(where: { $0.who == .them }) { return turns }
        return turns.map { Turn(who: .them, text: $0.text, endMs: $0.endMs) }
    }

    /// Someone is mid-sentence: a segment still being transcribed.
    public static func speechPending(_ segments: [TranscriptSegment]) -> Bool {
        segments.contains { !$0.isFinal && !trimmed($0.text).isEmpty }
    }

    // MARK: Trigger

    /// What the trigger needs to know, as plain values.
    public struct TriggerFacts: Equatable, Sendable {
        public var nowMs: Double
        public var turns: [Turn]
        public var pending: Bool
        public var inFlight: Bool
        public var lastRequestAtMs: Double?
        /// End of the other side's line the last turn request was for.
        public var lastTurnEndMs: Double
        /// End of the last line before the lull already asked about.
        public var lastLullEndMs: Double
        /// End of the line the cloud called `stalled` with nothing to suggest
        /// (0 = none): a lull after it may come early (`stalledLullMs`).
        public var stalledEndMs: Double

        public init(
            nowMs: Double, turns: [Turn], pending: Bool = false, inFlight: Bool = false,
            lastRequestAtMs: Double? = nil, lastTurnEndMs: Double = 0, lastLullEndMs: Double = 0,
            stalledEndMs: Double = 0
        ) {
            self.nowMs = nowMs
            self.turns = turns
            self.pending = pending
            self.inFlight = inFlight
            self.lastRequestAtMs = lastRequestAtMs
            self.lastTurnEndMs = lastTurnEndMs
            self.lastLullEndMs = lastLullEndMs
            self.stalledEndMs = stalledEndMs
        }
    }

    /// Ask now, and how? A `turn` once per finished line from the other side,
    /// after it has settled; a `lull` once per silence. Never while a request
    /// is out, while someone is mid-sentence, or sooner than
    /// `minRequestGapMs` after the last one — a lull after a line the cloud
    /// called stalled may come after `stalledLullMs` on both counts.
    public static func nextTrigger(_ f: TriggerFacts) -> Mode? {
        if f.inFlight || f.pending { return nil }
        guard let last = f.turns.last else { return nil }
        let quiet = f.nowMs - last.endMs
        let sinceRequest = f.lastRequestAtMs.map { f.nowMs - $0 } ?? .infinity
        let stalled = f.stalledEndMs > 0 && last.endMs == f.stalledEndMs && last.endMs > f.lastLullEndMs
        if stalled && quiet >= stalledLullMs && sinceRequest >= stalledLullMs && f.turns.count >= 2 {
            return .lull
        }
        if sinceRequest < minRequestGapMs { return nil }
        if last.who == .them && last.endMs > f.lastTurnEndMs && quiet >= turnSettleMs && quiet < lullMs {
            return .turn
        }
        // A lull needs a conversation to have lulled: two lines at least.
        if quiet >= lullMs && f.turns.count >= 2 && last.endMs > f.lastLullEndMs { return .lull }
        return nil
    }

    /// An answer came back: is it still about now? Not if the other side has
    /// finished another line since the request went out — a suggestion for
    /// the previous sentence is worse than none. In a lull, any new line ends
    /// the lull.
    public static func stillCurrent(_ mode: Mode, sent: [Turn], now: [Turn]) -> Bool {
        let newer = now.dropFirst(min(sent.count, now.count))
        return mode == .lull ? newer.isEmpty : !newer.contains { $0.who == .them }
    }

    /// Should the card on screen go away? After `cardTtlMs`, after the
    /// conversation has moved `cardMaxNewFinals` lines on, or — for a single
    /// line — once the user has said it.
    public static func cardExpired(_ card: ShownCard, nowMs: Double, turns: [Turn]) -> Bool {
        if nowMs - card.atMs >= cardTtlMs { return true }
        let since = turns.dropFirst(min(max(card.finalsAtShow, 0), turns.count))
        if since.count >= cardMaxNewFinals { return true }
        if card.mode == .lull { return !since.isEmpty }
        let line = card.items.first?.text ?? ""
        return since.contains { $0.who == .me && containment(line, $0.text) >= saidItThreshold }
    }

    // MARK: Request

    /// The request body for `POST /v1/live/suggest`.
    public struct Request: Encodable, Equatable, Sendable {
        public struct Item: Encodable, Equatable, Sendable {
            public let id: String
            public let text: String
        }

        /// The cloud's playbook shape: its `questions` are the agenda items
        /// still open (the agenda is the one list of things to ask), so a
        /// ticked item is never suggested.
        public struct Playbook: Encodable, Equatable, Sendable {
            public let questions: [Item]
            public let branches: [MeetingPlaybook.Branch]
            public let topics: [MeetingPlaybook.Topic]
        }

        public struct Shown: Encodable, Equatable, Sendable {
            public let key: String
            public let text: String
            public let atMs: Double
        }

        public let mode: Mode
        public let language: String
        public let context: String
        public let agenda: [String]
        public let playbook: Playbook
        public let transcript: [Turn]
        public let shown: [Shown]
        public let nowMs: Int

        public func encoded() throws -> Data {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            return try encoder.encode(self)
        }
    }

    /// The request body for `POST /v1/live/suggest`. `language` is "en" or
    /// anything else as "zh-TW". `shown` is the meeting's log, oldest first.
    public static func buildRequest(
        mode: Mode, language: String, context: String, agenda: [AgendaEntry],
        playbook: MeetingPlaybook, turns: [Turn], shown: [LiveSuggestCard], nowMs: Double
    ) -> Request {
        let open = agenda.filter { !$0.done && !trimmed($0.text).isEmpty }
        return Request(
            mode: mode,
            language: language == "en" ? "en" : "zh-TW",
            context: String(context.prefix(6_000)),
            agenda: open.prefix(20).map { trimmed($0.text) },
            playbook: Request.Playbook(
                questions: open.prefix(30).map { Request.Item(id: $0.id, text: trimmed($0.text)) },
                branches: playbook.branches,
                topics: playbook.topics),
            transcript: turns.suffix(tailTurns).map {
                Turn(who: $0.who, text: String($0.text.prefix(600)), endMs: $0.endMs)
            },
            shown: shown.suffix(shownSent).map { Request.Shown(key: $0.id, text: $0.text, atMs: $0.atMs) },
            nowMs: Int(nowMs.rounded()))
    }

    // MARK: Answer

    /// The cloud judged the conversation to have run dry on that line.
    /// `body` is a `JSONSerialization` object.
    public static func parseStalled(_ body: Any?) -> Bool {
        guard let obj = body as? [String: Any] else { return false }
        return isTrue(obj["stalled"])
    }

    /// The cloud's answer, checked: whatever is malformed is dropped. A turn
    /// shows one line, a lull at most three. `body` is a `JSONSerialization`
    /// object.
    public static func parseSuggestions(_ mode: Mode, _ body: Any?) -> [Suggestion] {
        guard let obj = body as? [String: Any], let raw = obj["suggestions"] as? [Any] else { return [] }
        var out: [Suggestion] = []
        for r in raw {
            guard let s = r as? [String: Any],
                let key = s["key"] as? String,
                let text = s["text"] as? String, !trimmed(text).isEmpty,
                let kind = s["kind"] as? String, kinds.contains(kind)
            else { continue }
            let source = (s["source"] as? String).map(trimmed).flatMap { $0.isEmpty ? nil : $0 }
            out.append(
                Suggestion(
                    key: key, kind: kind, text: trimmed(text), source: source,
                    confidence: number(s["confidence"]) ?? 0))
        }
        return Array(out.prefix(mode == .turn ? 1 : 3))
    }

    /// `parseSuggestions` / `parseStalled` over raw bytes; bytes that are not
    /// JSON read as nothing.
    public static func json(_ data: Data) -> Any? {
        try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    /// One card as it was shown: its moment and the lines it offered.
    public struct ShownGroup: Equatable, Sendable {
        public let mode: Mode
        public let atMs: Double
        public var items: [LiveSuggestCard]
    }

    /// The meeting's shown suggestions as the cards they appeared in, oldest
    /// first: the 教練 tab's running list.
    public static func shownGroups(_ log: [LiveSuggestCard]) -> [ShownGroup] {
        var out: [ShownGroup] = []
        for s in log {
            if let last = out.last, last.atMs == s.atMs, last.mode == s.mode {
                out[out.count - 1].items.append(s)
            } else {
                out.append(ShownGroup(mode: s.mode, atMs: s.atMs, items: [s]))
            }
        }
        return out
    }

    // MARK: Context

    /// The per-meeting context handed to the cloud — the desktop's
    /// `meetingBriefText`: the free-text context plus the negotiation setup
    /// (BATNA / target / bottom line), each labelled. Empty when nothing has
    /// been entered.
    public static func meetingBriefText(
        context: String, batna: String?, target: String?, floor: String?
    ) -> String {
        var parts: [String] = []
        let ctx = trimmed(context)
        if !ctx.isEmpty { parts.append(ctx) }
        var setup: [String] = []
        let b = trimmed(batna ?? ""), t = trimmed(target ?? ""), f = trimmed(floor ?? "")
        if !b.isEmpty { setup.append("My BATNA (best alternative if no deal): \(b)") }
        if !t.isEmpty { setup.append("My target (what I'm aiming for): \(t)") }
        if !f.isEmpty { setup.append("My bottom line / walk-away point: \(f)") }
        if !setup.isEmpty { parts.append("My negotiation setup —\n" + setup.joined(separator: "\n")) }
        return parts.joined(separator: "\n\n")
    }

    public static func meetingBriefText(_ draft: CloudMeetingDraft) -> String {
        meetingBriefText(
            context: draft.meetingContext, batna: draft.meetingBatna, target: draft.meetingTarget,
            floor: draft.meetingFloor)
    }

    // MARK: Opening agenda

    /// Agenda items held on screen at a time.
    public static let openingShown = 2
    /// The opening is over once this many agenda items are ticked or said…
    public static let openingItems = 2
    /// …or this long into the meeting, whichever comes first.
    public static let openingMaxMs: Double = 5 * 60_000

    /// The agenda items to hold on screen now (the desktop's `openingAgenda`):
    /// the first `openingShown` that are neither ticked nor said, the next one
    /// moving up as each is dealt with. Empty once the opening is over
    /// (`openingItems` dealt with, or `openingMaxMs` in), when the meeting is
    /// not running, and for a meeting with no agenda. While it is non-empty no
    /// suggestion competes with it.
    public static func openingAgenda(
        todos: [AgendaEntry], turns: [Turn], elapsedMs: Double, running: Bool
    ) -> [AgendaEntry] {
        if !running || elapsedMs >= openingMaxMs { return [] }
        let items = todos.filter { !trimmed($0.text).isEmpty }
        let open = items.filter { !$0.done && !said($0, turns) }
        if items.count - open.count >= openingItems { return [] }
        return Array(open.prefix(openingShown))
    }

    /// Did the user say this agenda item? One of their own lines carries
    /// enough of its wording. When no line is marked as the user's — one
    /// microphone in a room — any line counts.
    private static func said(_ item: AgendaEntry, _ turns: [Turn]) -> Bool {
        let mine = turns.contains { $0.who == .me } ? turns.filter { $0.who == .me } : turns
        return mine.contains { containment(item.text, $0.text) >= saidItThreshold }
    }

    // MARK: Matching (suggestMatch.ts)

    /// At or above this, the user said the suggestion (in their own words,
    /// near enough).
    public static let saidItThreshold = 0.35

    /// Lowercased letters and digits only (any script): punctuation and
    /// spaces do not make two lines different. JS `/[^\p{L}\p{N}]+/gu`.
    public static func normalizeForMatch(_ text: String) -> [Unicode.Scalar] {
        text.lowercased().unicodeScalars.filter { s in
            switch s.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
                .decimalNumber, .letterNumber, .otherNumber:
                return true
            default:
                return false
            }
        }
    }

    private static func bigrams(_ text: String) -> [String: Int] {
        let s = normalizeForMatch(text)
        var out: [String: Int] = [:]
        if s.count == 1 { out[String(s[0])] = 1 }
        if s.count >= 2 {
            for i in 0..<(s.count - 1) {
                var g = String.UnicodeScalarView()
                g.append(s[i])
                g.append(s[i + 1])
                out[String(g), default: 0] += 1
            }
        }
        return out
    }

    /// How much of `suggestion` shows up in `spoken`: the share of the
    /// suggestion's bigrams the spoken line also has, in [0, 1]. Containment,
    /// not Jaccard, because a suggestion said inside a longer sentence is
    /// still the suggestion said.
    public static func containment(_ suggestion: String, _ spoken: String) -> Double {
        let a = bigrams(suggestion)
        if a.isEmpty { return 0 }
        let b = bigrams(spoken)
        var total = 0
        var shared = 0
        for (g, n) in a {
            total += n
            shared += min(n, b[g] ?? 0)
        }
        return total > 0 ? Double(shared) / Double(total) : 0
    }

    // MARK: helpers

    static func trimmed(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A JSON `true` — not a 1 (`NSNumber` bridges both to `Bool`).
    private static func isTrue(_ v: Any?) -> Bool {
        guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }
        return n.boolValue
    }

    /// A JSON number — not a boolean (`NSNumber` bridges both to `Double`).
    private static func number(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        return n.doubleValue
    }
}
