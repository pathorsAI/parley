import XCTest

@testable import ParleyKit

final class GapBackfillTests: XCTestCase {
    private typealias Span = TranscriptCoverage.Span

    private func span(_ start: UInt64, _ end: UInt64) -> Span {
        Span(startMs: start, endMs: end)
    }

    private func seg(
        _ start: UInt64, _ end: UInt64, id: String = UUID().uuidString, text: String = "x",
        isFinal: Bool = true, speaker: Int = 2
    ) -> TranscriptSegment {
        TranscriptSegment(
            id: id, source: "mix", speaker: speaker, text: text, isFinal: isFinal,
            startMs: start, endMs: end)
    }

    private func report(gaps: [Span], totalMs: UInt64) -> TranscriptCoverage.Report {
        TranscriptCoverage.Report(totalMs: totalMs, covered: [], gaps: gaps)
    }

    // MARK: planning

    func testShortGapsAreIgnored() {
        let plan = GapBackfill.plan(report(gaps: [span(10_000, 14_999)], totalMs: 60_000))
        XCTAssertEqual(plan, [])
    }

    func testAGapIsPaddedOnBothSides() {
        let plan = GapBackfill.plan(report(gaps: [span(10_000, 20_000)], totalMs: 60_000))
        XCTAssertEqual(plan, [span(8_500, 21_500)])
    }

    func testPaddingIsClampedToTheRecording() {
        let plan = GapBackfill.plan(
            report(gaps: [span(500, 6_000), span(50_000, 59_000)], totalMs: 59_000))
        XCTAssertEqual(plan, [span(0, 7_500), span(48_500, 59_000)])
    }

    func testNearbyPaddedGapsAreJoined() {
        // Padded: [8.5, 21.5) and [23.4, 31.5) — 1.9 s apart, under the join distance.
        let plan = GapBackfill.plan(
            report(gaps: [span(10_000, 20_000), span(24_900, 30_000)], totalMs: 60_000))
        XCTAssertEqual(plan, [span(8_500, 31_500)])
    }

    func testDistantGapsStaySeparate() {
        // Padded: [8.5, 21.5) and [23.5, 31.5) — exactly 2 s apart.
        let plan = GapBackfill.plan(
            report(gaps: [span(10_000, 20_000), span(25_000, 30_000)], totalMs: 60_000))
        XCTAssertEqual(plan, [span(8_500, 21_500), span(23_500, 31_500)])
    }

    func testAFullyCoveredRecordingPlansNothing() {
        let coverage = TranscriptCoverage.report(segments: [seg(0, 60_000)], totalMs: 60_000)
        XCTAssertEqual(GapBackfill.plan(coverage), [])
    }

    func testNoTranscriptIsTheWholeFile() {
        let coverage = TranscriptCoverage.report(segments: [], totalMs: 60_000)
        let plan = GapBackfill.plan(coverage)
        XCTAssertEqual(plan, [span(0, 60_000)])
        XCTAssertTrue(GapBackfill.isWholeFile(plan, totalMs: 60_000))
        XCTAssertFalse(GapBackfill.isWholeFile([span(0, 59_000)], totalMs: 60_000))
        XCTAssertFalse(
            GapBackfill.isWholeFile([span(0, 10_000), span(20_000, 60_000)], totalMs: 60_000))
    }

    func testGapsFromARealReport() {
        // Live speech at [0, 10) s and [40, 60) s of a 90 s recording.
        let coverage = TranscriptCoverage.report(
            segments: [seg(0, 10_000), seg(40_000, 60_000)], totalMs: 90_000)
        XCTAssertEqual(GapBackfill.plan(coverage), [span(8_500, 41_500), span(58_500, 90_000)])
    }

    // MARK: mapping

    private let pieces = [
        OggOpusSlicer.Piece(srcStartMs: 10_000, outStartMs: 0, durationMs: 5_000),
        OggOpusSlicer.Piece(srcStartMs: 40_000, outStartMs: 5_000, durationMs: 3_000),
    ]

    func testSegmentsAreOffsetByTheirPiece() {
        let mapped = GapBackfill.map(
            [seg(1_000, 2_000, text: "a"), seg(6_000, 7_500, text: "b")], pieces: pieces,
            totalMs: 60_000)
        XCTAssertEqual(mapped.map(\.startMs), [11_000, 41_000])
        XCTAssertEqual(mapped.map(\.endMs), [12_000, 42_500])
        XCTAssertEqual(mapped.map(\.text), ["a", "b"])
        XCTAssertEqual(mapped.map(\.id), ["gapfill-11000-0", "gapfill-41000-1"])
        XCTAssertEqual(mapped.map(\.speaker), [0, 0])
        XCTAssertEqual(mapped.map(\.source), ["mix", "mix"])
    }

    func testAnUtteranceAcrossASpliceIsClampedToItsPiece() {
        let mapped = GapBackfill.map([seg(4_000, 6_500)], pieces: pieces, totalMs: 60_000)
        XCTAssertEqual(mapped.first?.startMs, 14_000)
        XCTAssertEqual(mapped.first?.endMs, 15_000)
    }

    func testOverflowPastTheLastPieceBelongsToIt() {
        // Starts inside the last piece and runs past its end: clamped.
        let inside = GapBackfill.map([seg(7_000, 9_000)], pieces: pieces, totalMs: 60_000)
        XCTAssertEqual(inside.first?.startMs, 42_000)
        XCTAssertEqual(inside.first?.endMs, 43_000)
        // A start at the end has no audio of its own left and is dropped.
        XCTAssertEqual(
            GapBackfill.map([seg(8_000, 9_000)], pieces: pieces, totalMs: 60_000), [])
    }

    func testMappingClampsToTheRecordingAndDropsJunk() {
        let mapped = GapBackfill.map(
            [
                seg(6_000, 8_000),  // → [41, 43) but total is 42 s
                seg(1_000, 2_000, text: "  "),
                seg(1_000, 2_000, isFinal: false),
            ], pieces: pieces, totalMs: 42_000)
        XCTAssertEqual(mapped.count, 1)
        XCTAssertEqual(mapped.first?.startMs, 41_000)
        XCTAssertEqual(mapped.first?.endMs, 42_000)
    }

    // MARK: merging

    func testPaddingTheLiveTranscriptHasIsDropped() {
        let live = [seg(0, 10_000, id: "mix-0"), seg(40_000, 60_000, id: "mix-1")]
        let mapped = [
            seg(8_500, 10_500, id: "g-pad", speaker: 0),  // 75 % covered
            seg(10_500, 30_000, id: "g-new", speaker: 0),
            seg(38_000, 42_000, id: "g-half", speaker: 0),  // exactly 50 % covered
        ]
        let result = GapBackfill.merge(live: live, mapped: mapped)
        XCTAssertEqual(result.added, 1)
        XCTAssertEqual(result.segments.map(\.id), ["mix-0", "g-new", "mix-1"])
    }

    func testLiveSegmentsAreKeptUntouched() {
        let tail = seg(55_000, 58_000, id: "mix-tail", isFinal: false)
        let live = [seg(40_000, 50_000, id: "mix-1", speaker: 3), seg(0, 5_000, id: "mix-0"), tail]
        let mapped = [seg(20_000, 25_000, id: "g", speaker: 0), seg(56_000, 57_000, id: "g2", speaker: 0)]
        let result = GapBackfill.merge(live: live, mapped: mapped)
        XCTAssertEqual(result.added, 2)
        // The tail is not coverage, so the gap fill under it survives.
        XCTAssertEqual(result.segments.map(\.id), ["mix-0", "g", "mix-1", "mix-tail", "g2"])
        for original in live {
            XCTAssertEqual(result.segments.first { $0.id == original.id }, original)
        }
    }

    func testEqualStartsAreStable() {
        let live = [seg(10_000, 11_000, id: "mix-0", isFinal: false)]
        let mapped = [seg(10_000, 12_000, id: "g", speaker: 0)]
        XCTAssertEqual(
            GapBackfill.merge(live: live, mapped: mapped).segments.map(\.id), ["mix-0", "g"])
    }

    func testNothingSurvivingAddsNothing() {
        let live = [seg(0, 60_000, id: "mix-0")]
        let result = GapBackfill.merge(live: live, mapped: [seg(10_000, 20_000, id: "g")])
        XCTAssertEqual(result.added, 0)
        XCTAssertEqual(result.segments, live)
    }
}
