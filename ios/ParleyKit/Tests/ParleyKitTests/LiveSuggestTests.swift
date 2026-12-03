import XCTest

@testable import ParleyKit

/// The desktop's own cases (`src/lib/meeting/liveSuggest.test.ts`,
/// `openingAgenda.test.ts`), ported, plus the playbook / draft decode and the
/// brief text.
final class LiveSuggestTests: XCTestCase {
    typealias L = LiveSuggest

    private func turn(_ who: L.Turn.Who, _ text: String, _ endMs: Double) -> L.Turn {
        L.Turn(who: who, text: text, endMs: endMs)
    }

    private func facts(
        nowMs: Double = 60_000, turns: [L.Turn]? = nil, pending: Bool = false, inFlight: Bool = false,
        lastRequestAtMs: Double? = nil, lastTurnEndMs: Double = 0, lastLullEndMs: Double = 0,
        stalledEndMs: Double = 0
    ) -> L.TriggerFacts {
        L.TriggerFacts(
            nowMs: nowMs,
            turns: turns ?? [turn(.me, "你好", 50_000), turn(.them, "我們晚上有三成電話沒人接", 58_000)],
            pending: pending, inFlight: inFlight, lastRequestAtMs: lastRequestAtMs,
            lastTurnEndMs: lastTurnEndMs, lastLullEndMs: lastLullEndMs, stalledEndMs: stalledEndMs)
    }

    // MARK: nextTrigger

    func testAsksOnceTheOtherSidesLineHasSettled() {
        XCTAssertNil(L.nextTrigger(facts(nowMs: 58_000 + L.turnSettleMs - 1)))
        XCTAssertEqual(L.nextTrigger(facts(nowMs: 58_000 + L.turnSettleMs)), .turn)
    }

    func testAsksOncePerLine() {
        XCTAssertNil(L.nextTrigger(facts(lastTurnEndMs: 58_000)))
    }

    func testDoesNotAnswerTheUsersOwnLine() {
        let turns = [turn(.them, "嗯", 50_000), turn(.me, "我們的方案是…", 58_000)]
        XCTAssertNil(L.nextTrigger(facts(turns: turns)))
    }

    func testWaitsWhileMidSentenceInFlightOrRecent() {
        XCTAssertNil(L.nextTrigger(facts(pending: true)))
        XCTAssertNil(L.nextTrigger(facts(inFlight: true)))
        XCTAssertNil(L.nextTrigger(facts(lastRequestAtMs: 60_000 - L.minRequestGapMs + 1)))
        XCTAssertEqual(L.nextTrigger(facts(lastRequestAtMs: 60_000 - L.minRequestGapMs)), .turn)
    }

    func testLongSilenceIsALullOnce() {
        let nowMs = 58_000 + L.lullMs
        XCTAssertEqual(L.nextTrigger(facts(nowMs: nowMs, lastTurnEndMs: 58_000)), .lull)
        XCTAssertNil(L.nextTrigger(facts(nowMs: nowMs, lastTurnEndMs: 58_000, lastLullEndMs: 58_000)))
    }

    func testUnaskedTurnPastTheLullMarkIsALull() {
        XCTAssertEqual(L.nextTrigger(facts(nowMs: 58_000 + L.lullMs)), .lull)
    }

    func testOffersDirectionsEarlyAfterAStalledLine() {
        func f(nowMs: Double, turns: [L.Turn]? = nil, lastLullEndMs: Double = 0) -> L.TriggerFacts {
            facts(
                nowMs: nowMs, turns: turns, lastRequestAtMs: 59_200, lastTurnEndMs: 58_000,
                lastLullEndMs: lastLullEndMs, stalledEndMs: 58_000)
        }
        XCTAssertNil(L.nextTrigger(f(nowMs: 58_000 + L.stalledLullMs - 1)))
        XCTAssertEqual(L.nextTrigger(f(nowMs: 59_200 + L.stalledLullMs)), .lull)
        XCTAssertNil(L.nextTrigger(f(nowMs: 63_000, lastLullEndMs: 58_000)))
        let turns = [turn(.me, "你好", 50_000), turn(.them, "我們晚上有三成電話沒人接", 58_000), turn(.me, "好", 60_000)]
        XCTAssertNil(L.nextTrigger(f(nowMs: 63_500, turns: turns)))
    }

    func testNeedsAConversationBeforeItCanLull() {
        XCTAssertNil(L.nextTrigger(facts(nowMs: 100_000, turns: [turn(.them, "喂？", 50_000)])))
        XCTAssertNil(L.nextTrigger(facts(turns: [])))
    }

    // MARK: stillCurrent

    func testDropsATurnAnswerOnceTheOtherSideHasSaidMore() {
        let sent = [turn(.them, "預算用完了", 10_000)]
        XCTAssertTrue(L.stillCurrent(.turn, sent: sent, now: sent))
        XCTAssertTrue(L.stillCurrent(.turn, sent: sent, now: sent + [turn(.me, "了解", 12_000)]))
        XCTAssertFalse(L.stillCurrent(.turn, sent: sent, now: sent + [turn(.them, "而且老闆不在", 12_000)]))
    }

    func testDropsALullAnswerOnceAnyoneSpeaks() {
        let sent = [turn(.them, "預算用完了", 10_000)]
        XCTAssertFalse(L.stillCurrent(.lull, sent: sent, now: sent + [turn(.me, "那我們…", 20_000)]))
    }

    // MARK: cardExpired

    private let line = L.ShownCard(
        mode: .turn,
        items: [L.Suggestion(key: "q:1", kind: "question", text: "晚上沒接到的電話一個月大概多少通？", confidence: 0.8)],
        atMs: 10_000, finalsAtShow: 2)
    private var before: [L.Turn] { [turn(.me, "a", 1), turn(.them, "b", 2)] }

    func testCardGoesAfterItsTimeOnScreen() {
        XCTAssertFalse(L.cardExpired(line, nowMs: 10_000 + L.cardTtlMs - 1, turns: before))
        XCTAssertTrue(L.cardExpired(line, nowMs: 10_000 + L.cardTtlMs, turns: before))
    }

    func testCardGoesOnceTheConversationMovedTwoLinesOn() {
        XCTAssertFalse(L.cardExpired(line, nowMs: 12_000, turns: before + [turn(.them, "c", 11_000)]))
        XCTAssertTrue(
            L.cardExpired(
                line, nowMs: 12_000, turns: before + [turn(.them, "c", 11_000), turn(.them, "d", 11_500)]))
    }

    func testCardGoesOnceTheUserHasSaidItInTheirOwnWords() {
        let said = turn(.me, "對，想請問一下，晚上沒接到的電話，一個月大概有多少通？", 11_000)
        XCTAssertTrue(L.cardExpired(line, nowMs: 12_000, turns: before + [said]))
        XCTAssertFalse(L.cardExpired(line, nowMs: 12_000, turns: before + [turn(.me, "好的我了解", 11_000)]))
    }

    func testLullDirectionsGoWhenAnyoneSpeaks() {
        let lull = L.ShownCard(mode: .lull, items: line.items, atMs: line.atMs, finalsAtShow: line.finalsAtShow)
        XCTAssertTrue(L.cardExpired(lull, nowMs: 12_000, turns: before + [turn(.me, "好", 11_000)]))
    }

    // MARK: transcript facts

    private func seg(
        _ source: String = "them", _ text: String = "x", final: Bool = true, endMs: UInt64 = 0
    ) -> TranscriptSegment {
        TranscriptSegment(
            id: UUID().uuidString, source: source, speaker: 0, text: text, isFinal: final, startMs: 0,
            endMs: endMs)
    }

    func testFinalTurnsInTimeOrderMixedStreamCountsAsTheOtherSide() {
        let turns = L.finalTurns([
            seg("mix", "後", endMs: 3),
            seg("me", "先", endMs: 1),
            seg("them", "  ", endMs: 2),
            seg("them", "未完", final: false, endMs: 4),
        ])
        XCTAssertEqual(turns, [turn(.me, "先", 1), turn(.them, "後", 3)])
    }

    func testWhoSaid() {
        XCTAssertEqual(L.whoSaid(source: "me"), .me)
        XCTAssertEqual(L.whoSaid(source: "mix"), .them)
        XCTAssertEqual(L.whoSaid(source: "them"), .them)
    }

    func testSeesSpeechStillBeingTranscribed() {
        XCTAssertTrue(L.speechPending([seg(final: false, text: "我想")]))
        XCTAssertFalse(L.speechPending([seg(final: false, text: " "), seg()]))
    }

    private func seg(final: Bool, text: String) -> TranscriptSegment {
        seg("them", text, final: final)
    }

    // MARK: buildRequest / parseSuggestions

    func testBuildRequestSendsTheTailOpenAgendaAndRecentSuggestions() throws {
        let turns = (0..<20).map { i in turn(i % 2 == 1 ? .them : .me, "line \(i)", Double(i * 1000)) }
        let req = L.buildRequest(
            mode: .turn, language: "zh-TW", context: String(repeating: "c", count: 7000),
            agenda: [L.AgendaEntry(id: "a1", text: "預算"), L.AgendaEntry(id: "a2", text: "時程", done: true)],
            playbook: MeetingPlaybook(), turns: turns,
            shown: [LiveSuggestCard(id: "q:1", kind: "question", text: "t", mode: .turn, atMs: 5)],
            nowMs: 20_000.4)
        XCTAssertEqual(req.transcript.count, 16)
        XCTAssertEqual(req.transcript[0].text, "line 4")
        XCTAssertEqual(req.agenda, ["預算"])
        XCTAssertEqual(req.playbook.questions, [L.Request.Item(id: "a1", text: "預算")])
        XCTAssertEqual(req.context.count, 6000)
        XCTAssertEqual(req.shown, [L.Request.Shown(key: "q:1", text: "t", atMs: 5)])
        XCTAssertEqual(req.nowMs, 20_000)
        XCTAssertEqual(req.language, "zh-TW")
        XCTAssertEqual(
            L.buildRequest(
                mode: .lull, language: "en", context: "", agenda: [], playbook: MeetingPlaybook(),
                turns: [], shown: [], nowMs: 0
            ).language, "en")

        // The wire shape.
        let json = try XCTUnwrap(L.json(try req.encoded()) as? [String: Any])
        XCTAssertEqual(json["mode"] as? String, "turn")
        let first = try XCTUnwrap((json["transcript"] as? [[String: Any]])?.first)
        XCTAssertEqual(first["who"] as? String, "me")
        XCTAssertEqual(first["endMs"] as? Double, 4000)
        let pb = try XCTUnwrap(json["playbook"] as? [String: Any])
        XCTAssertNotNil(pb["questions"])
        XCTAssertNotNil(pb["branches"])
        XCTAssertNotNil(pb["topics"])
    }

    func testKeepsWellFormedSuggestionsOneForATurnThreeForALull() throws {
        let body = try XCTUnwrap(
            L.json(
                Data(
                    """
                    {"suggestions":[
                      {"key":"t:1","kind":"topic","text":" 訂房系統 ","source":null,"confidence":0.4},
                      {"key":"t:2","kind":"topic","text":"夜班","confidence":0.3},
                      {"key":"x","kind":"weird","text":"drop"},
                      {"key":"t:3","kind":"topic","text":""},
                      {"key":"t:4","kind":"topic","text":"經驗","source":"  "},
                      {"key":"t:5","kind":"topic","text":"第四個"}
                    ]}
                    """.utf8)))
        XCTAssertEqual(L.parseSuggestions(.lull, body).map(\.text), ["訂房系統", "夜班", "經驗"])
        XCTAssertEqual(L.parseSuggestions(.lull, body).map(\.source), [nil, nil, nil])
        XCTAssertEqual(L.parseSuggestions(.lull, body).first?.confidence, 0.4)
        XCTAssertEqual(L.parseSuggestions(.turn, body).count, 1)
        XCTAssertEqual(L.parseSuggestions(.turn, L.json(Data(#"{"suggestions":[],"abstained":"none"}"#.utf8))), [])
        XCTAssertEqual(L.parseSuggestions(.turn, nil), [])
        XCTAssertEqual(L.parseSuggestions(.turn, L.json(Data("null".utf8))), [])
        XCTAssertTrue(L.parseStalled(L.json(Data(#"{"suggestions":[],"stalled":true}"#.utf8))))
        XCTAssertFalse(L.parseStalled(L.json(Data(#"{"suggestions":[]}"#.utf8))))
        XCTAssertFalse(L.parseStalled(L.json(Data(#"{"stalled":1}"#.utf8))))
    }

    // MARK: containment

    func testContainment() {
        XCTAssertGreaterThan(L.containment("預算可以先從小規模 POC 開始", "那預算的話我們可以先從小規模的 POC 開始做"), 0.6)
        XCTAssertLessThan(L.containment("預算可以先從小規模 POC 開始", "今天天氣不錯"), 0.1)
        XCTAssertEqual(L.containment("What does your night shift look like?", "so what does your night shift look like"), 1)
        XCTAssertEqual(L.containment("", "anything"), 0)
    }

    // MARK: turnsForTrigger

    func testLeavesAMeetingWhereTheOtherSideIsHeardAsItIs() {
        let turns = [turn(.me, "a", 1), turn(.them, "b", 2)]
        XCTAssertEqual(L.turnsForTrigger(turns), turns)
    }

    func testReadsEveryLineAsTheirsWhenOnlyTheUsersTrackHasSpoken() {
        let turns = [turn(.me, "喂？聽得到嗎", 1_000), turn(.me, "我是慎康黃心慧", 5_000)]
        let read = L.turnsForTrigger(turns)
        XCTAssertEqual(read.map(\.who), [.them, .them])
        XCTAssertEqual(L.nextTrigger(facts(nowMs: 5_000 + L.turnSettleMs, turns: read)), .turn)
    }

    // MARK: shownGroups

    func testRebuildsTheCardsFromTheLogOldestFirst() {
        func at(_ key: String, _ atMs: Double, _ mode: L.Mode) -> LiveSuggestCard {
            LiveSuggestCard(id: key, kind: "question", text: key, mode: mode, atMs: atMs)
        }
        let groups = L.shownGroups([at("a", 1000, .turn), at("b", 5000, .lull), at("c", 5000, .lull), at("d", 9000, .turn)])
        XCTAssertEqual(groups.map(\.mode), [.turn, .lull, .turn])
        XCTAssertEqual(groups.map(\.atMs), [1000, 5000, 9000])
        XCTAssertEqual(groups.map { $0.items.map(\.id) }, [["a"], ["b", "c"], ["d"]])
        XCTAssertEqual(L.shownGroups([]), [])
    }

    // MARK: openingAgenda

    private let smallTalk = "上次說要去北海道，後來去了嗎？"
    private let openingLine = "謝謝今天撥空，我們大概三十分鐘，想先聊導入進度再看報價，這樣可以嗎？"
    private var agenda: [L.AgendaEntry] {
        [
            L.AgendaEntry(id: "a", text: smallTalk), L.AgendaEntry(id: "b", text: openingLine),
            L.AgendaEntry(id: "c", text: "確認導入進度"), L.AgendaEntry(id: "d", text: "看報價"),
        ]
    }

    private func shown(
        todos: [L.AgendaEntry]? = nil, turns: [L.Turn] = [], elapsedMs: Double = 0, running: Bool = true
    ) -> [String] {
        L.openingAgenda(todos: todos ?? agenda, turns: turns, elapsedMs: elapsedMs, running: running).map(\.id)
    }

    private func me(_ text: String) -> L.Turn { turn(.me, text, 1000) }

    func testOpeningHoldsTheFirstTwoItemsFromTheStart() {
        XCTAssertEqual(shown(), ["a", "b"])
    }

    func testOpeningMovesTheNextItemUpWhenOneIsSaidOrTicked() {
        XCTAssertEqual(shown(turns: [me("欸你上次說要去北海道，後來有去嗎")]), ["b", "c"])
        XCTAssertEqual(
            shown(todos: [L.AgendaEntry(id: "a", text: smallTalk, done: true)] + agenda.dropFirst()), ["b", "c"])
    }

    func testOpeningIsOverOnceTwoItemsAreDealtWithAndFiveMinutesIn() {
        XCTAssertEqual(shown(turns: [me(smallTalk), me(openingLine)]), [])
        XCTAssertEqual(shown(elapsedMs: L.openingMaxMs), [])
    }

    func testOpeningOnlyTheUsersLinesCountUnlessNobodyIsMarkedAsTheUser() {
        XCTAssertEqual(shown(turns: [me("你好"), turn(.them, smallTalk, 2000)]), ["a", "b"])
        XCTAssertEqual(shown(turns: [turn(.them, smallTalk, 2000)]), ["b", "c"])
    }

    func testOpeningShowsNothingWithoutAnAgendaOrWhenNotRunning() {
        XCTAssertEqual(shown(todos: []), [])
        XCTAssertEqual(shown(todos: [L.AgendaEntry(id: "x", text: "  ")]), [])
        XCTAssertEqual(shown(running: false), [])
    }

    func testOpeningOneItemAgendaShowsThatItemUntilDealtWith() {
        XCTAssertEqual(shown(todos: [L.AgendaEntry(id: "a", text: smallTalk)]), ["a"])
        XCTAssertEqual(shown(todos: [L.AgendaEntry(id: "a", text: smallTalk, done: true)]), [])
    }

    // MARK: brief text

    func testMeetingBriefText() {
        XCTAssertEqual(L.meetingBriefText(context: "  ", batna: nil, target: " ", floor: nil), "")
        XCTAssertEqual(L.meetingBriefText(context: " ctx ", batna: nil, target: nil, floor: nil), "ctx")
        XCTAssertEqual(
            L.meetingBriefText(context: "ctx", batna: "walk", target: nil, floor: "90k"),
            "ctx\n\nMy negotiation setup —\nMy BATNA (best alternative if no deal): walk\nMy bottom line / walk-away point: 90k")
        XCTAssertEqual(
            L.meetingBriefText(context: "", batna: nil, target: "100k", floor: nil),
            "My negotiation setup —\nMy target (what I'm aiming for): 100k")
    }

    // MARK: draft decode

    func testDraftReadsThePlaybookAndNegotiationFieldsTolerantly() throws {
        let json = """
            {"drafts":[
              {"id":"d1","title":"t","meetingBatna":"walk","meetingTarget":"100k","meetingFloor":7,
               "playbook":{"topics":[{"id":"t1","text":"  Budget  "},{"text":""},{"text":"Hiring"},"junk"],
                           "branches":[{"id":"b1","when":"too expensive","then":"show ROI"},{"when":"x"}],
                           "questions":[{"id":"q","text":"legacy"}]}},
              {"id":"d2","playbook":"nope"},
              {"id":"d3","playbook":{"branches":"x"}}
            ]}
            """
        let drafts = try JSONDecoder().decode(DraftListResponse.self, from: Data(json.utf8)).drafts
        XCTAssertEqual(drafts.map(\.id), ["d1", "d2", "d3"])
        let d1 = drafts[0]
        XCTAssertEqual(d1.meetingBatna, "walk")
        XCTAssertEqual(d1.meetingTarget, "100k")
        XCTAssertNil(d1.meetingFloor)
        XCTAssertEqual(d1.playbook.topics.map(\.text), ["Budget", "Hiring"])
        XCTAssertEqual(d1.playbook.topics.first?.id, "t1")
        XCTAssertFalse(d1.playbook.topics[1].id.isEmpty)
        XCTAssertEqual(d1.playbook.branches, [MeetingPlaybook.Branch(id: "b1", when: "too expensive", then: "show ROI")])
        XCTAssertFalse(d1.playbook.isEmpty)
        XCTAssertTrue(drafts[1].playbook.isEmpty)
        XCTAssertNil(drafts[1].meetingBatna)
        XCTAssertTrue(drafts[2].playbook.isEmpty)
    }

    func testPlaybookCapsItemsAndText() throws {
        let topics = (0..<40).map { #"{"id":"t\#($0)","text":"\#(String(repeating: "a", count: 400))"}"# }
        let pb = try JSONDecoder().decode(
            MeetingPlaybook.self, from: Data(#"{"topics":[\#(topics.joined(separator: ","))]}"#.utf8))
        XCTAssertEqual(pb.topics.count, MeetingPlaybook.maxItems)
        XCTAssertEqual(pb.topics[0].text.count, MeetingPlaybook.maxText)
        XCTAssertTrue(pb.branches.isEmpty)
    }

    func testBackoffByStatus() {
        XCTAssertEqual(L.backoffMs(status: 503), 300_000)
        XCTAssertEqual(L.backoffMs(status: 402), 600_000)
        XCTAssertEqual(L.backoffMs(status: 429), 30_000)
        XCTAssertEqual(L.backoffMs(status: 500), 15_000)
        XCTAssertEqual(L.backoffMs(status: nil), 15_000)
    }
}
