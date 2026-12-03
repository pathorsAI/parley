import XCTest

@testable import ParleyKit

/// The gates around the rewrite pass. Every one of them exists to make the same
/// promise keepable: a polish that is not obviously a polish must be dropped,
/// because the raw transcript is already correct in the user's document.
final class TranscriptPolisherTests: XCTestCase {

    // MARK: shouldPolish

    func testShouldPolishSkipsShortPhrases() {
        XCTAssertFalse(TranscriptPolisher.shouldPolish(""))
        XCTAssertFalse(TranscriptPolisher.shouldPolish("thanks"))
        XCTAssertFalse(TranscriptPolisher.shouldPolish("   ok    "), "whitespace doesn't count")
    }

    func testShouldPolishAcceptsFromEightCharacters() {
        XCTAssertTrue(TranscriptPolisher.shouldPolish("12345678"))
        XCTAssertTrue(TranscriptPolisher.shouldPolish("um so I was thinking we could ship it"))
        XCTAssertTrue(TranscriptPolisher.shouldPolish("我們明天早上再確認一次"))
    }

    // MARK: accept

    func testAcceptsAPlausibleCleanup() {
        XCTAssertTrue(
            TranscriptPolisher.accept(
                raw: "um so I was thinking like we could maybe ship it tomorrow",
                polished: "I was thinking we could ship it tomorrow."))
    }

    /// The whole point of the rewrite: what comes back does not look like what
    /// went in. A reordered, repunctuated, list-formatted answer is the success
    /// case and must not trip a guard written for the old tidy-up pass.
    func testAcceptsARewriteThatReordersAndLaysOutASpokenList() {
        let spoken =
            "那個我想講三件事啦，第一點就是我們要先把那個報價弄出來，然後第二點是合約那邊要再看一下，"
            + "呃第三點喔就是下禮拜要跟客戶開會這個要先橋時間"
        let rewritten =
            "我想講三件事：\n1. 先把報價做出來。\n2. 合約需要再確認一次。\n3. 下週要與客戶開會，時間需先安排。"
        XCTAssertTrue(TranscriptPolisher.accept(raw: spoken, polished: rewritten))
    }

    func testRejectsEmptyPolish() {
        XCTAssertFalse(
            TranscriptPolisher.accept(raw: "um so I was thinking about it", polished: ""))
        XCTAssertFalse(
            TranscriptPolisher.accept(raw: "um so I was thinking about it", polished: "   \n "))
    }

    func testRejectsWhenTooMuchWasCutAway() {
        // The shape of a model that summarised instead of cleaning up.
        XCTAssertFalse(
            TranscriptPolisher.accept(
                raw: String(repeating: "the quick brown fox jumped over it. ", count: 4),
                polished: "A fox jumped."))
    }

    func testRejectsWhenTheModelAnsweredInsteadOfCleaning() {
        XCTAssertFalse(
            TranscriptPolisher.accept(
                raw: "what is the capital of France",
                polished:
                    "The capital of France is Paris, a city on the Seine in the north of the "
                    + "country, and it has been the seat of government since the tenth century."))
    }

    func testRejectsSimplifiedDrift() {
        XCTAssertFalse(
            TranscriptPolisher.accept(
                raw: "我們說好的時間到了", polished: "我们说好的时间到了。"),
            "Traditional in, Simplified out is the failure that looks like success")
    }

    func testSimplifiedInputKeepsItsOwnScript() {
        XCTAssertTrue(
            TranscriptPolisher.accept(
                raw: "我们说好的时间到了嗯就是这样",
                polished: "我们说好的时间到了，就是这样。"),
            "the guard is about drift, not about preferring one script")
    }

    func testEnglishIsUntouchedByTheScriptGuard() {
        XCTAssertTrue(
            TranscriptPolisher.accept(
                raw: "so uh we should probably call them back on monday",
                polished: "We should call them back on Monday."))
    }

    // MARK: verdict — accept, with the reason

    func testVerdictNamesTheGateAReplyFailed() {
        let raw = "um so I was thinking like we could maybe ship it tomorrow"
        XCTAssertEqual(
            TranscriptPolisher.verdict(raw: raw, polished: "I was thinking we could ship it tomorrow."),
            .polished)
        XCTAssertEqual(TranscriptPolisher.verdict(raw: raw, polished: ""), .rejectedLength)
        XCTAssertEqual(TranscriptPolisher.verdict(raw: raw, polished: " \n "), .rejectedLength)
        XCTAssertEqual(TranscriptPolisher.verdict(raw: raw, polished: "Ship."), .rejectedLength)
        XCTAssertEqual(
            TranscriptPolisher.verdict(raw: raw, polished: String(repeating: raw, count: 3)),
            .rejectedLength, "too long is the same gate as too short")
        XCTAssertEqual(
            TranscriptPolisher.verdict(raw: "我們說好的時間到了", polished: "我们说好的时间到了。"),
            .rejectedScript)
    }

    /// Length is checked before script, so a reply that fails both is filed
    /// under length — the more fundamental of the two ("this is not a rewrite
    /// at all" rather than "a rewrite in the wrong script").
    func testALengthFailureOutranksAScriptFailure() {
        XCTAssertEqual(
            TranscriptPolisher.verdict(
                raw: String(repeating: "我們說好的時間到了，", count: 6), polished: "说好了"),
            .rejectedLength)
    }

    /// `accept` is `verdict == .polished`, over the same inputs the accept
    /// tests above already pin down.
    func testAcceptAgreesWithVerdict() {
        let cases: [(String, String)] = [
            ("so uh we should probably call them back on monday", "We should call them back on Monday."),
            ("um so I was thinking about it", ""),
            ("我們說好的時間到了", "我们说好的时间到了。"),
            ("我们说好的时间到了嗯就是这样", "我们说好的时间到了，就是这样。"),
            ("what is the capital of France", String(repeating: "Paris is the capital. ", count: 5)),
        ]
        for (raw, polished) in cases {
            XCTAssertEqual(
                TranscriptPolisher.accept(raw: raw, polished: polished),
                TranscriptPolisher.verdict(raw: raw, polished: polished) == .polished)
        }
    }

    // MARK: result — what a reply amounts to

    private func completion(_ content: String) -> Data {
        let escaped = String(
            data: try! JSONEncoder().encode(content), encoding: .utf8)!
        return Data(#"{"choices":[{"index":0,"message":{"role":"assistant","content":\#(escaped)}}]}"#.utf8)
    }

    func testAnAcceptedReplyIsPolishedWithItsTrimmedText() {
        let result = TranscriptPolisher.result(
            raw: "so uh we should probably call them back on monday",
            reply: completion("  We should call them back on Monday.\n"))
        XCTAssertEqual(result.outcome, .polished)
        XCTAssertEqual(result.text, "We should call them back on Monday.")
        XCTAssertEqual(result.replyLength, 35)
    }

    func testARejectedReplyKeepsNoTextButReportsWhyAndHowLong() {
        let long = TranscriptPolisher.result(
            raw: "what is the capital of France",
            reply: completion(String(repeating: "Paris is the capital. ", count: 5)))
        XCTAssertEqual(long.outcome, .rejectedLength)
        XCTAssertNil(long.text)
        // 5 × 22 characters, less the trailing space: measured trimmed.
        XCTAssertEqual(long.replyLength, 109)

        let script = TranscriptPolisher.result(
            raw: "我們說好的時間到了", reply: completion("我们说好的时间到了。"))
        XCTAssertEqual(script.outcome, .rejectedScript)
        XCTAssertNil(script.text)
    }

    func testAReplyWithNoContentIsAFailure() {
        for body in [#"{"choices":[]}"#, "not json", ""] {
            let result = TranscriptPolisher.result(
                raw: "so uh we should probably call them back", reply: Data(body.utf8))
            XCTAssertEqual(result, .unpolished(.failed))
        }
    }

    // MARK: polishOutcome — the whole call, never throwing

    /// A client whose every request is answered by `PolishStubProtocol`.
    private func stubbedCloud(
        _ answer: @escaping @Sendable (URLRequest) throws -> (Int, Data)
    ) -> CloudClient {
        PolishStubProtocol.answer = answer
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PolishStubProtocol.self]
        return CloudClient(
            baseURL: URL(string: "https://polish.test")!,
            session: URLSession(configuration: config), tokenProvider: { "t" })
    }

    func testAnHTTPErrorIsAFailureWithNoText() async {
        let cloud = stubbedCloud { _ in (500, Data(#"{"error":"boom"}"#.utf8)) }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud)
        XCTAssertEqual(result, .unpolished(.failed))
    }

    func testATransportErrorIsAFailureWithNoText() async {
        let cloud = stubbedCloud { _ in throw URLError(.notConnectedToInternet) }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud)
        XCTAssertEqual(result, .unpolished(.failed))
    }

    /// The cloud attributes the call's credit usage by `X-Parley-Feature`.
    func testThePolishBillsToVoiceTyping() async {
        let body = completion("We should probably call them back.")
        let cloud = stubbedCloud { request in
            request.value(forHTTPHeaderField: "X-Parley-Feature") == "voice_typing"
                ? (200, body) : (400, Data())
        }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud)
        XCTAssertEqual(result.outcome, .polished)
    }

    func testAGoodReplyComesBackPolished() async {
        let body = completion("We should probably call them back.")
        let cloud = stubbedCloud { _ in (200, body) }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud)
        XCTAssertEqual(result.outcome, .polished)
        XCTAssertEqual(result.text, "We should probably call them back.")
    }

    // MARK: containsSimplifiedChinese

    func testDetectsSimplifiedOnlyCharacters() {
        XCTAssertTrue(TranscriptPolisher.containsSimplifiedChinese("说"))
        XCTAssertTrue(TranscriptPolisher.containsSimplifiedChinese("对"))
        XCTAssertTrue(TranscriptPolisher.containsSimplifiedChinese("开"))
        XCTAssertTrue(TranscriptPolisher.containsSimplifiedChinese("先開門再说"))
    }

    func testTraditionalAndNonChineseAreNotFlagged() {
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese("說"))
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese("對"))
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese("開"))
        XCTAssertFalse(
            TranscriptPolisher.containsSimplifiedChinese("我們說好的時間到了，明天早上再確認。"))
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese("Nothing Chinese in here."))
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese("ありがとうございます"))
        XCTAssertFalse(TranscriptPolisher.containsSimplifiedChinese(""))
    }

    // MARK: wire shapes

    func testDecodesChatCompletionContent() {
        let json = Data(
            """
            {
              "id": "chatcmpl-1",
              "object": "chat.completion",
              "model": "parley-fast",
              "choices": [
                {
                  "index": 0,
                  "message": { "role": "assistant", "content": "We should ship it tomorrow." },
                  "finish_reason": "stop"
                }
              ],
              "usage": { "prompt_tokens": 90, "completion_tokens": 8, "total_tokens": 98 }
            }
            """.utf8)

        XCTAssertEqual(
            TranscriptPolisher.content(fromChatCompletion: json), "We should ship it tomorrow.")
    }

    func testChoicelessOrUnparsableResponseIsNil() {
        XCTAssertNil(TranscriptPolisher.content(fromChatCompletion: Data(#"{"choices":[]}"#.utf8)))
        XCTAssertNil(TranscriptPolisher.content(fromChatCompletion: Data("not json".utf8)))
    }

    /// Concise is asked to cut, so it may come back much shorter than tidy may:
    /// down to 0.15× rather than 0.3×. The ceiling does not move.
    func testConciseAcceptsAShorterReplyThanTidy() {
        let raw = String(repeating: "嗯", count: 100)
        let fifth = String(repeating: "好", count: 20)  // 0.2×
        XCTAssertEqual(TranscriptPolisher.verdict(raw: raw, polished: fifth, style: .tidy), .rejectedLength)
        XCTAssertEqual(TranscriptPolisher.verdict(raw: raw, polished: fifth, style: .concise), .polished)
        XCTAssertTrue(TranscriptPolisher.accept(raw: raw, polished: fifth, style: .concise))
    }

    func testConciseLengthBandEdges() {
        let raw = String(repeating: "嗯", count: 100)
        func verdict(_ count: Int) -> PolishOutcome {
            TranscriptPolisher.verdict(
                raw: raw, polished: String(repeating: "好", count: count), style: .concise)
        }
        XCTAssertEqual(verdict(15), .polished, "0.15× is the floor, inclusive")
        XCTAssertEqual(verdict(14), .rejectedLength)
        XCTAssertEqual(verdict(200), .polished, "2.0× is the ceiling, inclusive")
        XCTAssertEqual(verdict(201), .rejectedLength)
        XCTAssertEqual(
            TranscriptPolisher.verdict(raw: raw, polished: "", style: .concise), .rejectedLength)
    }

    func testTidyBandIsUnchanged() {
        XCTAssertEqual(TranscriptPolisher.minimumLengthRatio(for: .tidy), 0.3)
        XCTAssertEqual(TranscriptPolisher.minimumLengthRatio(for: .concise), 0.15)
        XCTAssertEqual(TranscriptPolisher.maximumLengthRatio, 2.0)
    }

    func testConciseStillRejectsNewSimplifiedChinese() {
        XCTAssertEqual(
            TranscriptPolisher.verdict(
                raw: "我們說好的時間到了，明天早上再確認一次", polished: "我们说好的时间到了。", style: .concise),
            .rejectedScript)
    }

    func testAConciseReplyIsJudgedByTheConciseBand() {
        let raw = String(repeating: "嗯", count: 100)
        let reply = completion(String(repeating: "好", count: 20))
        XCTAssertEqual(TranscriptPolisher.result(raw: raw, reply: reply, style: .tidy).outcome, .rejectedLength)
        XCTAssertEqual(TranscriptPolisher.result(raw: raw, reply: reply, style: .concise).outcome, .polished)
    }

    /// `.off` never reaches the network, even if someone asks.
    func testOffSendsNothing() async {
        let cloud = stubbedCloud { _ in
            XCTFail("off must not send a request")
            return (200, Data())
        }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud, style: .off)
        XCTAssertEqual(result, .unpolished(.off))
    }

    // MARK: the polish task on the wire

    private func encoded(_ task: AiTask, input: String) throws -> [String: Any] {
        let body = try JSONEncoder().encode(CloudChat.Request(task: task, input: input))
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    /// The server builds the prompt; the phone sends the transcript as the one
    /// user message, the style as the param and the dictionary as the slot —
    /// and none of the knobs the server would ignore.
    func testTheRequestIsThePolishTaskWithTheRawTextAsItsOnlyMessage() throws {
        let obj = try encoded(
            TranscriptPolisher.task(protectedTerms: ["Cerana", "派斯科技"], style: .tidy),
            input: "hello there")
        XCTAssertEqual(obj["model"] as? String, "parley-fast")
        XCTAssertEqual(obj["messages"] as? [[String: String]], [["role": "user", "content": "hello there"]])
        XCTAssertNil(obj["temperature"])
        XCTAssertNil(obj["max_tokens"])
        XCTAssertNil(obj["response_format"])
        let task = try XCTUnwrap(obj["parley_task"] as? [String: Any])
        XCTAssertEqual(task["version"] as? Int, 1)
        XCTAssertEqual(task["params"] as? [String: String], ["style": "tidy"])
        XCTAssertEqual(task["slots"] as? [String: [String]], ["terms": ["Cerana", "派斯科技"]])
    }

    func testConciseIsItsOwnVariantOnItsOwnLane() throws {
        let task = TranscriptPolisher.task(protectedTerms: [], style: .concise)
        XCTAssertEqual(task.id, "polish")
        XCTAssertEqual(task.params, ["style": "concise"])
        XCTAssertEqual(task.lane, "concise")
        XCTAssertEqual(task.feature, .voiceTyping)
        let obj = try encoded(task, input: "x")
        XCTAssertEqual(obj["model"] as? String, "parley-concise")
    }

    /// No dictionary sends no slot, which the server renders as nothing: a
    /// user with no dictionary gets exactly the standing prompt.
    func testNoTermsSendsNoSlot() throws {
        let obj = try encoded(TranscriptPolisher.task(protectedTerms: ["  ", ""], style: .tidy), input: "x")
        let task = try XCTUnwrap(obj["parley_task"] as? [String: Any])
        XCTAssertEqual((task["slots"] as? [String: Any])?.count, 0)
    }

    func testOnlyTheFirstThirtyNonBlankTermsTravel() {
        let terms = [" "] + (1...40).map { "term\($0)" }
        let task = TranscriptPolisher.task(protectedTerms: terms, style: .tidy)
        XCTAssertEqual(task.slots["terms"], .list((1...30).map { "term\($0)" }))
    }

    func testThePolishGoesToItsTaskEndpoint() async {
        let body = completion("We should probably call them back.")
        let cloud = stubbedCloud { request in
            request.url?.path == "/v1/ai/polish/chat/completions" ? (200, body) : (404, Data())
        }
        let result = await TranscriptPolisher.polishOutcome(
            raw: "so uh we should probably call them back", cloud: cloud)
        XCTAssertEqual(result.outcome, .polished)
    }

    func testRegionBlockKeepsRawTextWithDistinctOutcome() async {
        for (status, body) in [(451, ""), (403, #"{"error":"region_blocked"}"#)] {
            let cloud = stubbedCloud { _ in (status, Data(body.utf8)) }
            let result = await TranscriptPolisher.polishOutcome(
                raw: "so uh we should probably call them back", cloud: cloud)
            XCTAssertEqual(result, .unpolished(.regionBlocked))
        }
    }

    /// Other task API refusals keep the raw text with a generic failure outcome.
    func testTaskAPIRefusalsKeepTheRawText() async {
        let refusals: [(Int, String)] = [
            (404, "unknown_task"), (410, "task_version_retired"), (400, "invalid_task_params"),
            (413, "payload_too_large"), (429, "task_daily_limit"),
        ]
        for (status, code) in refusals {
            let cloud = stubbedCloud { _ in (status, Data(#"{"error":"\#(code)"}"#.utf8)) }
            let result = await TranscriptPolisher.polishOutcome(
                raw: "so uh we should probably call them back", cloud: cloud)
            XCTAssertEqual(result, .unpolished(.failed), code)
        }
    }
}

/// Answers every request with whatever `answer` says: a status and a body, or a
/// thrown transport error. One answer at a time — the tests that use it set it
/// just before the call they make.
private final class PolishStubProtocol: URLProtocol {
    nonisolated(unsafe) static var answer: (@Sendable (URLRequest) throws -> (Int, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            guard let answer = Self.answer else { throw URLError(.unknown) }
            let (status, body) = try answer(request)
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
