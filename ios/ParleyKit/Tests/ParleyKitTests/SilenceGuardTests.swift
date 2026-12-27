import XCTest

@testable import ParleyKit

/// Seventeen minutes of an empty room, without the room.
final class SilenceGuardTests: XCTestCase {

    private let config = SilenceGuard.Config.standard
    private let start = Date(timeIntervalSince1970: 1_000_000)
    private let live = SilenceGuard.Conditions(capturing: true, link: .live)

    private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

    private func makeGuard(_ conditions: SilenceGuard.Conditions? = nil) -> SilenceGuard {
        SilenceGuard(conditions: conditions ?? live, now: start)
    }

    private func seg(_ id: String, _ text: String, endMs: UInt64, final: Bool = true)
        -> TranscriptSegment
    {
        TranscriptSegment(
            id: id, source: "mix", speaker: 0, text: text, isFinal: final,
            startMs: endMs > 1_000 ? endMs - 1_000 : 0, endMs: endMs)
    }

    // MARK: asking, and ending

    func testAsksAfterThePromptWindowThenEndsWhenNobodyAnswers() {
        var silence = makeGuard()
        XCTAssertEqual(silence.tick(at: at(config.promptAfter - 1)), .none)
        XCTAssertEqual(silence.tick(at: at(config.promptAfter)), .prompt)
        XCTAssertTrue(silence.isPrompting)
        // Asked once, not on every tick.
        XCTAssertEqual(silence.tick(at: at(config.promptAfter + 5)), .none)
        XCTAssertEqual(silence.tick(at: at(config.promptAfter + config.grace - 1)), .none)
        XCTAssertEqual(silence.tick(at: at(config.promptAfter + config.grace)), .end)
    }

    func testTheWindowRunsFromTheLastWords() {
        var silence = makeGuard()
        silence.heardSpeech(at: at(600))
        XCTAssertEqual(silence.tick(at: at(config.promptAfter)), .none)
        XCTAssertEqual(silence.tick(at: at(600 + config.promptAfter)), .prompt)
    }

    /// A process that was held up for hours asks on its first tick, and still
    /// gives the whole grace before ending.
    func testALateTickAsksButDoesNotEndInTheSameBreath() {
        var silence = makeGuard()
        XCTAssertEqual(silence.tick(at: at(8 * 3600)), .prompt)
        XCTAssertEqual(silence.tick(at: at(8 * 3600 + 5)), .none)
        XCTAssertEqual(silence.tick(at: at(8 * 3600 + config.grace)), .end)
    }

    // MARK: taking the question back

    func testSpeechAfterTheQuestionWithdrawsItAndRestartsTheWindow() {
        var silence = makeGuard()
        XCTAssertEqual(silence.tick(at: at(900)), .prompt)
        silence.heardSpeech(at: at(930))
        XCTAssertEqual(silence.tick(at: at(935)), .dismiss)
        XCTAssertFalse(silence.isPrompting)
        XCTAssertEqual(silence.tick(at: at(930 + config.promptAfter - 1)), .none)
        XCTAssertEqual(silence.tick(at: at(930 + config.promptAfter)), .prompt)
    }

    func testKeepRecordingRestartsTheWindow() {
        var silence = makeGuard()
        XCTAssertEqual(silence.tick(at: at(900)), .prompt)
        silence.keepRecording(at: at(960))
        XCTAssertFalse(silence.isPrompting)
        // Not a `.dismiss`: the answer took the question down itself.
        XCTAssertEqual(silence.tick(at: at(965)), .none)
        XCTAssertEqual(silence.tick(at: at(960 + config.promptAfter - 1)), .none)
        XCTAssertEqual(silence.tick(at: at(960 + config.promptAfter)), .prompt)
        XCTAssertEqual(silence.tick(at: at(960 + config.promptAfter + config.grace)), .end)
    }

    // MARK: what is not silence

    func testAPauseStopsTheClock() {
        var silence = makeGuard()
        _ = silence.tick(at: at(600))
        silence.update(.init(capturing: false, link: .live), at: at(600))
        // Paused over lunch.
        XCTAssertEqual(silence.tick(at: at(600 + 3 * 3600)), .none)
        silence.update(live, at: at(600 + 3 * 3600))
        // Five more minutes of recording make fifteen.
        XCTAssertEqual(silence.tick(at: at(600 + 3 * 3600 + 299)), .none)
        XCTAssertEqual(silence.tick(at: at(600 + 3 * 3600 + 300)), .prompt)
    }

    func testAPauseHoldsAQuestionAlreadyAsked() {
        var silence = makeGuard()
        XCTAssertEqual(silence.tick(at: at(900)), .prompt)
        silence.update(.init(capturing: false, link: .live), at: at(960))
        XCTAssertEqual(silence.tick(at: at(960 + 3600)), .none)
        silence.update(live, at: at(960 + 3600))
        // One of the two minutes was spent before the pause.
        XCTAssertEqual(silence.tick(at: at(960 + 3600 + 59)), .none)
        XCTAssertEqual(silence.tick(at: at(960 + 3600 + 60)), .end)
    }

    func testAReconnectingRelayStopsTheClock() {
        var silence = makeGuard()
        silence.update(.init(capturing: true, link: .reconnecting), at: at(600))
        // Half an hour of redialling: plenty may have been said, none of it
        // transcribed.
        XCTAssertEqual(silence.tick(at: at(600 + 1800)), .none)
        silence.update(live, at: at(600 + 1800))
        XCTAssertEqual(silence.tick(at: at(600 + 1800 + 299)), .none)
        XCTAssertEqual(silence.tick(at: at(600 + 1800 + 300)), .prompt)
    }

    /// A relay that never comes back must not hold the meeting open for ever.
    /// Past the limit the guard stops waiting for it and listens to the room.
    func testAnOutagePastTheLimitFallsBackToTheMicrophone() {
        var silence = makeGuard()
        silence.update(.init(capturing: true, link: .reconnecting), at: at(0))
        let limit = config.reconnectingLimit
        XCTAssertEqual(silence.tick(at: at(limit)), .none)
        XCTAssertFalse(silence.isPrompting)
        // Someone is still talking: the clock restarts on every loud chunk.
        silence.heardAudio(level: 0.05, recordedMs: 1, at: at(limit + 600))
        XCTAssertEqual(silence.tick(at: at(limit + config.promptAfter)), .none)
        XCTAssertEqual(silence.tick(at: at(limit + 600 + config.promptAfter)), .prompt)
        XCTAssertEqual(silence.tick(at: at(limit + 600 + config.promptAfter + config.grace)), .end)
    }

    // MARK: out of quota

    private let noTranscript = SilenceGuard.Conditions(capturing: true, link: .none)

    func testWithoutATranscriptItListensToTheMicrophone() {
        var silence = makeGuard(noTranscript)
        XCTAssertTrue(silence.listensToMicrophone)
        // Talking the whole time, a chunk every ten seconds.
        for second in stride(from: 0, through: 3600, by: 10) {
            silence.heardAudio(
                level: 0.04, recordedMs: UInt64(second) * 1_000, at: at(TimeInterval(second)))
            XCTAssertEqual(silence.tick(at: at(TimeInterval(second))), .none)
        }
        // Then the room empties: only its noise floor is left.
        for second in stride(from: 3610, to: 3600 + Int(config.promptAfter), by: 10) {
            silence.heardAudio(
                level: 0.003, recordedMs: UInt64(second) * 1_000, at: at(TimeInterval(second)))
            XCTAssertEqual(silence.tick(at: at(TimeInterval(second))), .none)
        }
        XCTAssertEqual(silence.tick(at: at(3600 + config.promptAfter)), .prompt)
        XCTAssertEqual(silence.tick(at: at(3600 + config.promptAfter + config.grace)), .end)
    }

    func testASoundAfterTheQuestionWithdrawsItWithoutATranscript() {
        var silence = makeGuard(noTranscript)
        XCTAssertEqual(silence.tick(at: at(900)), .prompt)
        silence.heardAudio(level: config.speechLevel, recordedMs: 905_000, at: at(905))
        XCTAssertEqual(silence.tick(at: at(906)), .dismiss)
    }

    /// With a live transcript the level proves nothing: a television in an
    /// empty room is loud, and is not a meeting.
    func testTheMicrophoneIsIgnoredWhileTheTranscriptIsLive() {
        var silence = makeGuard()
        for second in stride(from: 0, to: Int(config.promptAfter), by: 10) {
            silence.heardAudio(level: 0.3, recordedMs: 0, at: at(TimeInterval(second)))
        }
        XCTAssertEqual(silence.tick(at: at(config.promptAfter)), .prompt)
    }

    /// Running out of quota mid-meeting: what was heard just before counts.
    func testLosingTheTranscriptMidMeetingKeepsWhatWasJustHeard() {
        var silence = makeGuard()
        silence.heardAudio(level: 0.05, recordedMs: 880_000, at: at(880))
        silence.update(noTranscript, at: at(890))
        XCTAssertEqual(silence.tick(at: at(900)), .none)
        XCTAssertEqual(silence.tick(at: at(880 + config.promptAfter)), .prompt)
    }

    // MARK: the cut

    func testKeepsUpToTheLastWordsPlusTheMargin() {
        let silence = makeGuard()
        let segments = [
            seg("a", "hi", endMs: 10_000), seg("b", "bye", endMs: 3_600_000),
            seg("c", "   ", endMs: 3_700_000),
            seg("d-tail", "um", endMs: 3_800_000, final: false),
        ]
        XCTAssertEqual(silence.keepMs(segments: segments), 3_600_000 + config.trimMarginMs)
    }

    func testNothingSaidMeansNothingIsCut() {
        let silence = makeGuard()
        XCTAssertNil(silence.keepMs(segments: []))
        XCTAssertNil(silence.keepMs(segments: [seg("a", " ", endMs: 5_000)]))
    }

    /// The transcript stopped at the quota; the talking did not.
    func testWithoutATranscriptTheCutFollowsTheLastSound() {
        var silence = makeGuard(noTranscript)
        silence.heardAudio(level: 0.05, recordedMs: 1_800_000, at: at(1800))
        silence.heardAudio(level: 0.002, recordedMs: 2_400_000, at: at(2400))
        XCTAssertEqual(
            silence.keepMs(segments: [seg("a", "hello", endMs: 60_000)]),
            1_800_000 + config.trimMarginMs)
        // And nothing heard at all leaves the recording whole.
        XCTAssertNil(makeGuard(noTranscript).keepMs(segments: []))
    }

    func testALiveTranscriptCutsOnWordsNotOnNoise() {
        var silence = makeGuard()
        silence.heardAudio(level: 0.5, recordedMs: 9_000_000, at: at(9000))
        XCTAssertEqual(
            silence.keepMs(segments: [seg("a", "hello", endMs: 60_000)]),
            60_000 + config.trimMarginMs)
    }

    func testOnlyFinalWordsAreSpeech() {
        XCTAssertTrue(SilenceGuard.isSpeech(seg("a", "hello", endMs: 1_000)))
        XCTAssertFalse(SilenceGuard.isSpeech(seg("a", "  ", endMs: 1_000)))
        XCTAssertFalse(SilenceGuard.isSpeech(seg("a-tail", "hel", endMs: 1_000, final: false)))
    }
}
