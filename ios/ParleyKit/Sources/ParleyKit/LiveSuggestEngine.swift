import Foundation

/// One suggestion that was shown — the desktop's `ShownSuggestion`. A turn
/// card shows one; a lull card up to three, all with the same `atMs`.
public struct LiveSuggestCard: Identifiable, Equatable, Sendable {
    /// The suggestion key (`q:<id>`, `b:<id>`, `t:<id>`, `g:<hash>`).
    public let id: String
    /// question | branch | topic | generated
    public let kind: String
    public let text: String
    public let mode: LiveSuggest.Mode
    /// Meeting clock (elapsed ms) when it was shown.
    public let atMs: Double

    public init(id: String, kind: String, text: String, mode: LiveSuggest.Mode, atMs: Double) {
        self.id = id
        self.kind = kind
        self.text = text
        self.mode = mode
        self.atMs = atMs
    }
}

/// What the recorder knows each tick.
public struct LiveSuggestInput: Sendable {
    public var segments: [TranscriptSegment]
    /// Meeting clock (elapsed ms, the transcript's axis; paused time excluded).
    public var nowMs: Double
    /// False while paused or stopped.
    public var recording: Bool
    /// The draft the meeting was started from; nil → no requests are made.
    public var draft: CloudMeetingDraft?
    /// The meeting's open agenda item texts, in order. Used only when
    /// `agendaAll` is nil.
    public var agendaOpen: [String]
    /// The meeting's whole agenda with its ticks, in order. Preferred: the
    /// request sends the open items with their ids (the cloud's `q:<id>`
    /// keys), and the opening card counts a ticked item as dealt with.
    public var agendaAll: [(id: String, text: String, done: Bool)]?
    /// "zh-TW" or "en".
    public var language: String

    public init(
        segments: [TranscriptSegment], nowMs: Double, recording: Bool,
        draft: CloudMeetingDraft?, agendaOpen: [String] = [],
        agendaAll: [(id: String, text: String, done: Bool)]? = nil,
        language: String = "zh-TW"
    ) {
        self.segments = segments
        self.nowMs = nowMs
        self.recording = recording
        self.draft = draft
        self.agendaOpen = agendaOpen
        self.agendaAll = agendaAll
        self.language = language
    }

    /// The agenda as the rules read it: `agendaAll` when given, else the open
    /// texts, each with the id of the draft todo of the same text (the ids
    /// the cloud keys questions by), or a positional one.
    var agenda: [LiveSuggest.AgendaEntry] {
        if let agendaAll {
            return agendaAll.map { LiveSuggest.AgendaEntry(id: $0.id, text: $0.text, done: $0.done) }
        }
        let todos = draft?.todos ?? []
        return agendaOpen.enumerated().map { i, text in
            let key = LiveSuggest.trimmed(text)
            let id = todos.first { LiveSuggest.trimmed($0.text) == key }?.id ?? "agenda-\(i)"
            return LiveSuggest.AgendaEntry(id: id, text: text, done: false)
        }
    }
}

/// The live-suggestion engine for one meeting — the desktop's
/// `liveSuggestRun.ts`. Call `tick` once a second while the meeting screen is
/// up; it reads the transcript, decides whether to ask Parley Cloud
/// (`LiveSuggest.nextTrigger`), sends the request in a `Task`, and puts the
/// answer on screen unless the conversation has moved past it by the time it
/// lands. Cards leave on their own (`LiveSuggest.cardExpired`).
///
/// Mirrors the desktop: one request at a time; a 6 s timeout after which the
/// answer is dropped without backing off; after a failure, quiet for a while
/// by status (`LiveSuggest.backoffMs`, wall clock); while the opening agenda
/// is on screen, no request; pausing or stopping drops the request in flight
/// and forgets the trigger's memory (the desktop tears its engine down when
/// the meeting stops recording), but keeps the card and the log.
@MainActor public final class LiveSuggestEngine: ObservableObject {
    /// The suggestion on screen now: a turn's line, or a lull's first
    /// direction (all of them are in `currentItems`).
    @Published public private(set) var current: LiveSuggestCard?
    /// Every line of the card on screen: one after a turn, up to three in a
    /// lull. Empty when there is none.
    @Published public private(set) var currentItems: [LiveSuggestCard] = []
    /// Every suggestion shown this meeting, oldest first (includes the
    /// current ones): the cloud's cooldown input, and the 教練 list.
    @Published public private(set) var log: [LiveSuggestCard] = []
    /// The opening agenda card's items (texts); empty once it is gone. Frozen
    /// while not recording (paused: the meeting clock stands still too).
    @Published public private(set) var openingAgenda: [String] = []

    private let send: @Sendable (Data) async throws -> Data
    /// Wall clock in ms, for the backoff (the desktop's `Date.now()`).
    private let wallClock: () -> Double
    private let requestTimeout: Duration

    /// The card on screen, as the expiry rule reads it.
    private var shown: LiveSuggest.ShownCard?

    private struct InFlight {
        let seq: Int
        let task: Task<Void, Never>
        let timer: Task<Void, Never>
    }

    private var inFlight: InFlight?
    private var seq = 0
    private var lastRequestAtMs: Double?
    private var lastTurnEndMs: Double = 0
    private var lastLullEndMs: Double = 0
    private var stalledEndMs: Double = 0
    private var quietUntil: Double = 0
    /// Recording on the last tick: a pause/stop forgets the trigger's memory once.
    private var active = false
    /// The last tick's input and the wall time it came, for an answer that
    /// lands between ticks.
    private var latest: LiveSuggestInput?
    private var latestWall: Double = 0

    /// `send` posts one request body (`CloudClient.liveSuggest`) and returns
    /// the raw answer; a `CloudError` it throws sets the backoff by status.
    public convenience init(send: @escaping @Sendable (Data) async throws -> Data) {
        self.init(
            send: send, wallClock: { Date().timeIntervalSince1970 * 1000 },
            requestTimeout: .milliseconds(Int(LiveSuggest.requestTimeoutMs)))
    }

    /// Time made injectable for tests.
    init(
        send: @escaping @Sendable (Data) async throws -> Data, wallClock: @escaping () -> Double,
        requestTimeout: Duration
    ) {
        self.send = send
        self.wallClock = wallClock
        self.requestTimeout = requestTimeout
    }

    /// Is a request out? (For tests.)
    var isRequestInFlight: Bool { inFlight != nil }

    /// A new meeting: drop the request in flight, forget everything.
    public func reset() {
        dropInFlight()
        forgetTrigger()
        active = false
        latest = nil
        shown = nil
        current = nil
        currentItems = []
        log = []
        openingAgenda = []
    }

    #if DEBUG
        /// The demo's coach tab: a made-up meeting's cards, as if shown, with
        /// the last `currentCount` of them on screen now. Not for real use.
        public func showForDemo(log: [LiveSuggestCard], currentCount: Int, openingAgenda: [String] = []) {
            reset()
            self.log = log
            currentItems = Array(log.suffix(currentCount))
            current = currentItems.first
            self.openingAgenda = openingAgenda
        }
    #endif

    public func tick(_ input: LiveSuggestInput) {
        let wall = wallClock()
        latest = input
        latestWall = wall
        guard input.recording else {
            if active {
                dropInFlight()
                forgetTrigger()
                active = false
            }
            return
        }
        active = true
        let nowMs = input.nowMs
        let turns = LiveSuggest.finalTurns(input.segments)
        if let card = shown, LiveSuggest.cardExpired(card, nowMs: nowMs, turns: turns) { clearCard() }
        // The opening comes first: while the agenda's first items are held on
        // screen, no suggestion competes with them.
        let opening = LiveSuggest.openingAgenda(
            todos: input.agenda, turns: turns, elapsedMs: nowMs, running: true)
        let openingTexts = opening.map(\.text)
        if openingTexts != openingAgenda { openingAgenda = openingTexts }
        if !opening.isEmpty { return }
        guard let draft = input.draft else { return }
        if wall < quietUntil { return }
        let pending = LiveSuggest.speechPending(input.segments)
        guard
            let mode = LiveSuggest.nextTrigger(
                LiveSuggest.TriggerFacts(
                    nowMs: nowMs, turns: LiveSuggest.turnsForTrigger(turns), pending: pending,
                    inFlight: inFlight != nil, lastRequestAtMs: lastRequestAtMs,
                    lastTurnEndMs: lastTurnEndMs, lastLullEndMs: lastLullEndMs,
                    stalledEndMs: stalledEndMs))
        else { return }
        let lastEnd = turns.last?.endMs ?? 0
        lastRequestAtMs = nowMs
        // Both marks move: a line answered as a turn is not then asked about
        // again as a lull, and a lull is asked about once.
        lastTurnEndMs = lastEnd
        if mode == .lull { lastLullEndMs = lastEnd }
        ask(mode, sent: turns, nowMs: nowMs, input: input, draft: draft)
    }

    // MARK: request

    private func ask(
        _ mode: LiveSuggest.Mode, sent: [LiveSuggest.Turn], nowMs: Double, input: LiveSuggestInput,
        draft: CloudMeetingDraft
    ) {
        let request = LiveSuggest.buildRequest(
            mode: mode, language: input.language, context: LiveSuggest.meetingBriefText(draft),
            agenda: input.agenda, playbook: draft.playbook, turns: sent, shown: log, nowMs: nowMs)
        guard let body = try? request.encoded() else { return }
        seq += 1
        let mySeq = seq
        let send = self.send
        let timeout = requestTimeout
        let task = Task { [weak self] in
            let outcome: Result<Data, Error>
            do {
                outcome = .success(try await send(body))
            } catch {
                outcome = .failure(error)
            }
            self?.finish(mySeq, mode: mode, sent: sent, outcome: outcome)
        }
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            if Task.isCancelled { return }
            self?.timedOut(mySeq)
        }
        inFlight = InFlight(seq: mySeq, task: task, timer: timer)
    }

    /// The request took too long: its answer is not worth showing. Like the
    /// desktop's abort, this is not a failure — no backoff.
    private func timedOut(_ mySeq: Int) {
        guard inFlight?.seq == mySeq else { return }
        dropInFlight()
    }

    private func finish(
        _ mySeq: Int, mode: LiveSuggest.Mode, sent: [LiveSuggest.Turn], outcome: Result<Data, Error>
    ) {
        // Timed out, reset, paused or stopped since: drop it.
        guard let flight = inFlight, flight.seq == mySeq else { return }
        flight.timer.cancel()
        inFlight = nil
        let data: Data
        switch outcome {
        case .failure(let error):
            if Self.isAbort(error) { return }
            let status = (error as? CloudError)?.status
            quietUntil = wallClock() + LiveSuggest.backoffMs(status: status)
            return
        case .success(let d):
            data = d
        }
        // The desktop's `res.json()` throwing lands in its catch: a failure
        // without a status.
        guard let json = LiveSuggest.json(data) else {
            quietUntil = wallClock() + LiveSuggest.backoffMs(status: nil)
            return
        }
        let items = LiveSuggest.parseSuggestions(mode, json)
        guard let now = latest, now.recording else { return }
        let turns = LiveSuggest.finalTurns(now.segments)
        if !LiveSuggest.stillCurrent(
            mode, sent: LiveSuggest.turnsForTrigger(sent), now: LiveSuggest.turnsForTrigger(turns))
        {
            return
        }
        if items.isEmpty {
            // Nothing to say, and the topic has run dry: offer directions soon.
            if mode == .turn && LiveSuggest.parseStalled(json) { stalledEndMs = sent.last?.endMs ?? 0 }
            return
        }
        // The meeting clock now: the last tick's, moved on by the wall time
        // since (an answer lands between ticks).
        let atMs = now.nowMs + max(0, wallClock() - latestWall)
        show(LiveSuggest.ShownCard(mode: mode, items: items, atMs: atMs, finalsAtShow: turns.count))
    }

    private static func isAbort(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let url = error as? URLError, url.code == .cancelled || url.code == .timedOut { return true }
        return false
    }

    // MARK: state

    private func show(_ card: LiveSuggest.ShownCard) {
        shown = card
        let cards = card.items.map {
            LiveSuggestCard(id: $0.key, kind: $0.kind, text: $0.text, mode: card.mode, atMs: card.atMs)
        }
        currentItems = cards
        current = cards.first
        log.append(contentsOf: cards)
    }

    private func clearCard() {
        shown = nil
        current = nil
        currentItems = []
    }

    private func dropInFlight() {
        inFlight?.task.cancel()
        inFlight?.timer.cancel()
        inFlight = nil
    }

    private func forgetTrigger() {
        lastRequestAtMs = nil
        lastTurnEndMs = 0
        lastLullEndMs = 0
        stalledEndMs = 0
        quietUntil = 0
    }
}
