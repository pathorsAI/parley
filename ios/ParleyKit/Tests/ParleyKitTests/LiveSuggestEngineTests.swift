import XCTest

@testable import ParleyKit

/// `LiveSuggestEngine` driven tick by tick with a fake `send` and a fake wall
/// clock: the desktop's `liveSuggestRun.ts` behaviour.
@MainActor
final class LiveSuggestEngineTests: XCTestCase {
    /// A scripted cloud: records each body, answers with `respond`, and can
    /// hold an answer until the test lets it go.
    final class FakeCloud: @unchecked Sendable {
        private let lock = NSLock()
        private var _bodies: [[String: Any]] = []
        private var _respond: @Sendable (Int) throws -> Data = { _ in Data(#"{"suggestions":[]}"#.utf8) }
        private var _held = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        var bodies: [[String: Any]] { lock.withLock { _bodies } }
        var modes: [String] { bodies.compactMap { $0["mode"] as? String } }

        func respond(_ f: @escaping @Sendable (Int) throws -> Data) { lock.withLock { _respond = f } }
        func hold() { lock.withLock { _held = true } }
        func release() {
            let w = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
                _held = false
                defer { waiters = [] }
                return waiters
            }
            w.forEach { $0.resume() }
        }

        func send(_ body: Data) async throws -> Data {
            let (index, held) = lock.withLock { () -> (Int, Bool) in
                let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
                _bodies.append(obj)
                return (_bodies.count - 1, _held)
            }
            if held {
                await withCheckedContinuation { c in
                    let resumeNow = lock.withLock { () -> Bool in
                        if !_held { return true }
                        waiters.append(c)
                        return false
                    }
                    if resumeNow { c.resume() }
                }
            }
            let respond = lock.withLock { _respond }
            return try respond(index)
        }
    }

    final class Wall: @unchecked Sendable {
        var ms: Double = 1_000_000
    }

    private var cloud: FakeCloud!
    private var wall: Wall!
    private var engine: LiveSuggestEngine!

    override func setUp() async throws {
        cloud = FakeCloud()
        wall = Wall()
        let cloud = cloud!
        let wall = wall!
        engine = LiveSuggestEngine(
            send: { try await cloud.send($0) }, wallClock: { wall.ms }, requestTimeout: .seconds(5))
    }

    // MARK: helpers

    private let draft = CloudMeetingDraft(
        id: "d", title: "Demo", meetingContext: "Selling a voice agent", meetingBatna: "walk",
        playbook: MeetingPlaybook(topics: [MeetingPlaybook.Topic(id: "t1", text: "Night shift")]))

    private func seg(_ source: String, _ text: String, _ endMs: UInt64, final: Bool = true) -> TranscriptSegment {
        TranscriptSegment(
            id: "\(source)-\(endMs)", source: source, speaker: 0, text: text, isFinal: final,
            startMs: endMs > 1000 ? endMs - 1000 : 0, endMs: endMs)
    }

    /// The desktop tests' conversation: the user greets, the other side says a line.
    private var talk: [TranscriptSegment] {
        [seg("me", "你好", 50_000), seg("them", "我們晚上有三成電話沒人接", 58_000)]
    }

    private func input(
        _ segments: [TranscriptSegment], at nowMs: Double, recording: Bool = true,
        draft: CloudMeetingDraft?? = .none, agendaAll: [(id: String, text: String, done: Bool)]? = nil
    ) -> LiveSuggestInput {
        let chosen: CloudMeetingDraft?
        switch draft {
        case .none: chosen = self.draft
        case .some(let d): chosen = d
        }
        return LiveSuggestInput(
            segments: segments, nowMs: nowMs, recording: recording,
            draft: chosen, agendaAll: agendaAll, language: "zh-TW")
    }

    nonisolated private static func answer(_ items: [(key: String, kind: String, text: String)], stalled: Bool = false) -> Data {
        let list = items.map { ["key": $0.key, "kind": $0.kind, "text": $0.text] }
        var obj: [String: Any] = ["suggestions": list]
        if stalled { obj["stalled"] = true }
        return try! JSONSerialization.data(withJSONObject: obj)
    }

    /// Wait for the request in flight to land.
    private func settle() async throws {
        for _ in 0..<500 {
            if !engine.isRequestInFlight { return }
            try await Task.sleep(for: .milliseconds(2))
        }
        XCTFail("request never landed")
    }

    /// Wait until the fake cloud has seen `n` requests (`send` runs in a
    /// task, a moment after the tick that started it).
    private func waitForBodies(_ n: Int) async throws {
        for _ in 0..<500 {
            if cloud.bodies.count >= n { return }
            try await Task.sleep(for: .milliseconds(2))
        }
        XCTFail("expected \(n) requests, saw \(cloud.bodies.count)")
    }

    // MARK: cases

    func testTurnFiresAfterTheLineSettlesAndShowsTheAnswer() async throws {
        let ans = Self.answer([("q:1", "question", "晚上沒接到的電話一個月大概多少通？")])
        cloud.respond { _ in ans }
        engine.tick(input(talk, at: 58_000 + LiveSuggest.turnSettleMs - 1))
        XCTAssertTrue(cloud.bodies.isEmpty)
        XCTAssertFalse(engine.isRequestInFlight)
        engine.tick(input(talk, at: 59_200))
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn"])
        let body = try XCTUnwrap(cloud.bodies.first)
        XCTAssertEqual(body["language"] as? String, "zh-TW")
        XCTAssertEqual(
            body["context"] as? String,
            "Selling a voice agent\n\nMy negotiation setup —\nMy BATNA (best alternative if no deal): walk")
        let topics = (body["playbook"] as? [String: Any])?["topics"] as? [[String: Any]]
        XCTAssertEqual(topics?.first?["text"] as? String, "Night shift")
        XCTAssertEqual((body["transcript"] as? [[String: Any]])?.count, 2)
        XCTAssertEqual(body["nowMs"] as? Int, 59_200)

        let card = try XCTUnwrap(engine.current)
        XCTAssertEqual(card.id, "q:1")
        XCTAssertEqual(card.kind, "question")
        XCTAssertEqual(card.mode, .turn)
        XCTAssertEqual(card.atMs, 59_200)
        XCTAssertEqual(engine.currentItems, [card])
        XCTAssertEqual(engine.log, [card])

        // Asked once per line: later ticks on the same line do not ask again
        // as a turn, and the lull that comes at 66 s waits out the 8 s gap.
        engine.tick(input(talk, at: 62_000))
        engine.tick(input(talk, at: 66_000))
        XCTAssertEqual(cloud.modes, ["turn"])
    }

    func testLullAfterEightSecondsOfQuietWhenTheUserSpokeLast() async throws {
        let lull = Self.answer([("t:1", "topic", "夜班"), ("t:2", "topic", "訂房"), ("t:3", "topic", "經驗"), ("t:4", "topic", "x")])
        cloud.respond { _ in lull }
        let segs = [seg("them", "嗯", 50_000), seg("me", "我們的方案是…", 58_000)]
        engine.tick(input(segs, at: 59_200))
        engine.tick(input(segs, at: 58_000 + LiveSuggest.lullMs - 1))
        XCTAssertTrue(cloud.bodies.isEmpty)
        engine.tick(input(segs, at: 58_000 + LiveSuggest.lullMs))
        try await settle()
        XCTAssertEqual(cloud.modes, ["lull"])
        XCTAssertEqual(engine.currentItems.map(\.id), ["t:1", "t:2", "t:3"])
        XCTAssertEqual(engine.current?.id, "t:1")
        XCTAssertEqual(engine.log.count, 3)
        // A lull is asked about once.
        engine.tick(input(segs, at: 80_000))
        XCTAssertEqual(cloud.modes, ["lull"])
    }

    func testThrottlesToOneRequestPerEightSeconds() async throws {
        engine.tick(input(talk, at: 59_200))
        try await settle()
        let more = talk + [seg("me", "了解", 60_000), seg("them", "而且晚上只有一個人", 62_000)]
        engine.tick(input(more, at: 63_500))
        engine.tick(input(more, at: 59_200 + LiveSuggest.minRequestGapMs - 1))
        XCTAssertEqual(cloud.modes, ["turn"])
        engine.tick(input(more, at: 59_200 + LiveSuggest.minRequestGapMs))
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn", "turn"])
    }

    func testOneRequestAtATime() async throws {
        cloud.hold()
        engine.tick(input(talk, at: 59_200))
        XCTAssertTrue(engine.isRequestInFlight)
        let more = talk + [seg("me", "嗯", 60_000), seg("them", "還有", 70_000)]
        engine.tick(input(more, at: 80_000))
        try await waitForBodies(1)
        try await Task.sleep(for: .milliseconds(10))
        XCTAssertEqual(cloud.bodies.count, 1)
        cloud.release()
        try await settle()
    }

    func testBacksOffThirtySecondsAfterA429() async throws {
        cloud.respond { _ in throw CloudError(status: 429, message: "") }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        cloud.respond { _ in Data(#"{"suggestions":[]}"#.utf8) }
        let more = talk + [seg("me", "了解", 60_000), seg("them", "對", 70_000)]
        wall.ms += 30_000 - 1
        engine.tick(input(more, at: 71_500))
        XCTAssertEqual(cloud.bodies.count, 1)
        wall.ms += 1
        engine.tick(input(more, at: 72_500))
        try await settle()
        XCTAssertEqual(cloud.bodies.count, 2)
    }

    func testBacksOffFiveMinutesAfterA503AndOtherFailuresFifteenSeconds() async throws {
        cloud.respond { _ in throw CloudError(status: 503, message: "") }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        let more = talk + [seg("me", "了解", 60_000), seg("them", "對", 70_000)]
        wall.ms += 5 * 60_000 - 1
        engine.tick(input(more, at: 71_500))
        XCTAssertEqual(cloud.bodies.count, 1)

        // Fresh engine: a non-cloud failure (no status) is 15 s.
        engine.reset()
        cloud.respond { _ in throw URLError(.notConnectedToInternet) }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        XCTAssertEqual(cloud.bodies.count, 2)
        wall.ms += 15_000 - 1
        engine.tick(input(more, at: 71_500))
        XCTAssertEqual(cloud.bodies.count, 2)
        wall.ms += 1
        engine.tick(input(more, at: 72_500))
        try await settle()
        XCTAssertEqual(cloud.bodies.count, 3)
    }

    func testDropsAnAnswerTheConversationMovedPast() async throws {
        let ans = Self.answer([("q:1", "question", "多少通？")])
        cloud.respond { _ in ans }
        cloud.hold()
        engine.tick(input(talk, at: 59_200))
        // The other side says another line while the request is out.
        engine.tick(input(talk + [seg("them", "而且老闆不在", 60_000)], at: 60_200))
        cloud.release()
        try await settle()
        XCTAssertNil(engine.current)
        XCTAssertTrue(engine.log.isEmpty)
    }

    func testKeepsAnAnswerWhenOnlyTheUserSpokeSince() async throws {
        let ans = Self.answer([("q:1", "question", "多少通？")])
        cloud.respond { _ in ans }
        cloud.hold()
        engine.tick(input(talk, at: 59_200))
        engine.tick(input(talk + [seg("me", "了解", 60_000)], at: 60_200))
        cloud.release()
        try await settle()
        XCTAssertEqual(engine.current?.id, "q:1")
    }

    func testCardExpiresAfterItsTimeButStaysInTheLog() async throws {
        let ans = Self.answer([("q:1", "question", "多少通？")])
        cloud.respond { _ in ans }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        XCTAssertNotNil(engine.current)
        cloud.respond { _ in Data(#"{"suggestions":[]}"#.utf8) }
        engine.tick(input(talk, at: 59_200 + LiveSuggest.cardTtlMs - 1))
        XCTAssertNotNil(engine.current)
        engine.tick(input(talk, at: 59_200 + LiveSuggest.cardTtlMs))
        XCTAssertNil(engine.current)
        XCTAssertTrue(engine.currentItems.isEmpty)
        XCTAssertEqual(engine.log.map(\.id), ["q:1"])
        try await settle()
    }

    func testCardExpiresOnceTheUserSaysIt() async throws {
        let ans = Self.answer([("q:1", "question", "晚上沒接到的電話一個月大概多少通？")])
        cloud.respond { _ in ans }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        let said = talk + [seg("me", "想請問一下，晚上沒接到的電話，一個月大概有多少通？", 62_000)]
        engine.tick(input(said, at: 62_500))
        XCTAssertNil(engine.current)
    }

    func testNoDraftNoRequest() async throws {
        engine.tick(input(talk, at: 59_200, draft: .some(nil)))
        engine.tick(input(talk, at: 70_000, draft: .some(nil)))
        XCTAssertTrue(cloud.bodies.isEmpty)
        XCTAssertNil(engine.current)
    }

    func testStalledTurnBringsDirectionsEarly() async throws {
        let stalled = Self.answer([], stalled: true)
        cloud.respond { _ in stalled }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        engine.tick(input(talk, at: 59_200 + LiveSuggest.stalledLullMs - 1))
        XCTAssertEqual(cloud.modes, ["turn"])
        engine.tick(input(talk, at: 59_200 + LiveSuggest.stalledLullMs))
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn", "lull"])
    }

    func testOpeningAgendaHoldsSuggestionsBack() async throws {
        let agenda: [(id: String, text: String, done: Bool)] = [
            ("a", "上次說要去北海道，後來去了嗎？", false), ("b", "今天想先聊導入進度", false), ("c", "看報價", false),
        ]
        engine.tick(input(talk, at: 59_200, agendaAll: agenda))
        XCTAssertEqual(engine.openingAgenda, ["上次說要去北海道，後來去了嗎？", "今天想先聊導入進度"])
        XCTAssertTrue(cloud.bodies.isEmpty)

        // Both opening items ticked: the opening is over, suggestions resume,
        // and only the open item goes along as a question.
        let ticked: [(id: String, text: String, done: Bool)] = [
            (agenda[0].id, agenda[0].text, true), (agenda[1].id, agenda[1].text, true), agenda[2],
        ]
        engine.tick(input(talk, at: 60_000, agendaAll: ticked))
        XCTAssertEqual(engine.openingAgenda, [])
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn"])
        let questions = (cloud.bodies[0]["playbook"] as? [String: Any])?["questions"] as? [[String: Any]]
        XCTAssertEqual(questions?.map { $0["id"] as? String }, ["c"])
        XCTAssertEqual(cloud.bodies[0]["agenda"] as? [String], ["看報價"])
    }

    func testOpeningIsOverFiveMinutesIn() {
        let agenda: [(id: String, text: String, done: Bool)] = [("a", "寒暄", false)]
        engine.tick(input([], at: 1_000, agendaAll: agenda))
        XCTAssertEqual(engine.openingAgenda, ["寒暄"])
        engine.tick(input([], at: LiveSuggest.openingMaxMs, agendaAll: agenda))
        XCTAssertEqual(engine.openingAgenda, [])
    }

    func testOpenAgendaTextsFallBackToTheDraftTodoIds() async throws {
        let draft = CloudMeetingDraft(
            id: "d", title: "t", todos: [CloudDraftTodo(id: "x1", text: "寒暄", done: true), CloudDraftTodo(id: "x2", text: "預算")])
        // The opening (one item, "預算", not yet said) holds requests back
        // until five minutes in.
        let segs = [seg("me", "你好", 299_000), seg("them", "我們晚上有三成電話沒人接", 300_000)]
        let inp = LiveSuggestInput(
            segments: segs, nowMs: 301_200, recording: true, draft: draft, agendaOpen: ["預算"])
        engine.tick(inp)
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn"])
        let questions = (cloud.bodies[0]["playbook"] as? [String: Any])?["questions"] as? [[String: Any]]
        XCTAssertEqual(questions?.map { $0["id"] as? String }, ["x2"])
    }

    func testATimedOutRequestIsDroppedWithoutBackingOff() async throws {
        let wall = Wall()
        let cloud = FakeCloud()
        engine = LiveSuggestEngine(
            send: { try await cloud.send($0) }, wallClock: { wall.ms }, requestTimeout: .milliseconds(30))
        cloud.hold()
        engine.tick(input(talk, at: 59_200))
        XCTAssertTrue(engine.isRequestInFlight)
        try await settle()
        XCTAssertFalse(engine.isRequestInFlight)
        // The late answer is ignored…
        let late = Self.answer([("q:1", "question", "late")])
        cloud.respond { _ in late }
        cloud.release()
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertNil(engine.current)
        // …and the next request is not held back by a backoff.
        let more = talk + [seg("me", "嗯", 60_000), seg("them", "對", 66_000)]
        engine.tick(input(more, at: 67_200))
        XCTAssertTrue(engine.isRequestInFlight)
        try await settle()
        XCTAssertEqual(cloud.bodies.count, 2)
    }

    func testPausingDropsTheRequestInFlightButKeepsTheLog() async throws {
        let ans = Self.answer([("q:1", "question", "多少通？")])
        cloud.respond { _ in ans }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        cloud.hold()
        let more = talk + [seg("me", "嗯", 60_000), seg("them", "對", 66_000)]
        engine.tick(input(more, at: 67_200))
        XCTAssertTrue(engine.isRequestInFlight)
        engine.tick(input(more, at: 67_200, recording: false))
        XCTAssertFalse(engine.isRequestInFlight)
        cloud.release()
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(engine.log.map(\.id), ["q:1"])
    }

    func testResetForgetsTheMeeting() async throws {
        let ans = Self.answer([("q:1", "question", "多少通？")])
        cloud.respond { _ in ans }
        engine.tick(input(talk, at: 59_200))
        try await settle()
        engine.reset()
        XCTAssertNil(engine.current)
        XCTAssertTrue(engine.log.isEmpty)
        XCTAssertTrue(engine.openingAgenda.isEmpty)
        // The same line can be asked about again in a new meeting.
        engine.tick(input(talk, at: 59_200))
        try await settle()
        XCTAssertEqual(cloud.modes, ["turn", "turn"])
    }
}
