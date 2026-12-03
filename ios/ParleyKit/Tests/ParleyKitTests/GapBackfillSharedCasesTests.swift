import Foundation
import XCTest

@testable import ParleyKit

/// `shared/gap-backfill/cases.json`: the gap-only backfill cases the desktop
/// (`src/lib/meeting/gapBackfillShared.test.ts`) and Android
/// (`GapBackfillSharedCasesTest`) replay too, so the three platforms send the
/// same audio and merge the same lines for the same transcript
/// (parley-internal#109). Read from the working tree, like
/// `RecordingSummaryTests` reads `public/sample`.
final class GapBackfillSharedCasesTests: XCTestCase {

    private struct LiveLine: Decodable {
        var id: String
        var text: String?
        var startMs: UInt64
        var endMs: UInt64
        var isFinal: Bool?
    }

    private struct SliceLine: Decodable {
        var text: String
        var startMs: UInt64
        var endMs: UInt64
        var isFinal: Bool?
    }

    private struct Timed: Decodable, Equatable {
        var text: String
        var startMs: UInt64
        var endMs: UInt64
    }

    private struct PieceJSON: Decodable {
        var srcStartMs: UInt64
        var outStartMs: UInt64
        var durationMs: UInt64
    }

    private struct PlanCase: Decodable {
        var name: String
        var totalMs: UInt64
        var live: [LiveLine]
        var needsBackfill: Bool
        var ranges: [[UInt64]]
        var wholeFile: Bool
    }

    private struct MergeCase: Decodable {
        var name: String
        var totalMs: UInt64
        var live: [LiveLine]
        var pieces: [PieceJSON]
        var slice: [SliceLine]
        var mapped: [Timed]
        var merged: [String]
        var added: Int
    }

    private struct SilenceCase: Decodable {
        var name: String
        var totalMs: UInt64
        var live: [LiveLine]
        var ranges: [[UInt64]]
        /// Per range, run-length encoded `[dBFS, frames]` pairs.
        var levels: [[[Double]]]
        var thresholdDbfs: Double?
        var refined: [[UInt64]]
    }

    private struct Constants: Decodable {
        var gapMinMs: UInt64
        var gapPadMs: UInt64
        var gapJoinMs: UInt64
        var mergeTimeCover: Double
        var mergeNovelMinTokens: Int
        var mergeNovelMinRatio: Double
        var mergeTextWindowMs: UInt64
        var energyFrameMs: UInt64
        var silenceMinMs: UInt64
        var energyFloorDbfs: Double
        var noiseFloorPercentile: Int
        var speechMarginDb: Double
        var speechThresholdMinDbfs: Double
        var speechThresholdMaxDbfs: Double
        var speechEdgeMinMs: UInt64
    }

    private struct Cases: Decodable {
        var constants: Constants
        var plans: [PlanCase]
        var merges: [MergeCase]
        var silences: [SilenceCase]
    }

    private func loadCases() throws -> Cases {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("shared/gap-backfill/cases.json")
        guard let data = try? Data(contentsOf: url) else {
            throw XCTSkip("shared/gap-backfill is not next to this checkout")
        }
        return try JSONDecoder().decode(Cases.self, from: data)
    }

    private func live(_ l: LiveLine) -> TranscriptSegment {
        TranscriptSegment(
            id: l.id, source: "mix", speaker: 1, text: l.text ?? l.id, isFinal: l.isFinal ?? true,
            startMs: l.startMs, endMs: l.endMs)
    }

    func testConstantsMatch() throws {
        let c = try loadCases().constants
        XCTAssertEqual(GapBackfill.gapMinMs, c.gapMinMs)
        XCTAssertEqual(GapBackfill.gapPadMs, c.gapPadMs)
        XCTAssertEqual(GapBackfill.gapJoinMs, c.gapJoinMs)
        XCTAssertEqual(GapBackfill.mergeTimeCover, c.mergeTimeCover)
        XCTAssertEqual(GapBackfill.mergeNovelMinTokens, c.mergeNovelMinTokens)
        XCTAssertEqual(GapBackfill.mergeNovelMinRatio, c.mergeNovelMinRatio)
        XCTAssertEqual(GapBackfill.mergeTextWindowMs, c.mergeTextWindowMs)
        XCTAssertEqual(GapBackfill.energyFrameMs, c.energyFrameMs)
        XCTAssertEqual(GapBackfill.silenceMinMs, c.silenceMinMs)
        XCTAssertEqual(GapBackfill.energyFloorDbfs, c.energyFloorDbfs)
        XCTAssertEqual(GapBackfill.noiseFloorPercentile, c.noiseFloorPercentile)
        XCTAssertEqual(GapBackfill.speechMarginDb, c.speechMarginDb)
        XCTAssertEqual(GapBackfill.speechThresholdMinDbfs, c.speechThresholdMinDbfs)
        XCTAssertEqual(GapBackfill.speechThresholdMaxDbfs, c.speechThresholdMaxDbfs)
        XCTAssertEqual(GapBackfill.speechEdgeMinMs, c.speechEdgeMinMs)
    }

    func testPlans() throws {
        let cases = try loadCases().plans
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let report = TranscriptCoverage.report(segments: c.live.map(live), totalMs: c.totalMs)
            XCTAssertEqual(report.needsBackfill(), c.needsBackfill, c.name)
            let plan = GapBackfill.plan(report)
            XCTAssertEqual(plan.map { [$0.startMs, $0.endMs] }, c.ranges, c.name)
            XCTAssertEqual(GapBackfill.isWholeFile(plan, totalMs: c.totalMs), c.wholeFile, c.name)
        }
    }

    func testMapsAndMerges() throws {
        let cases = try loadCases().merges
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let liveSegments = c.live.map(live)
            let slice = c.slice.enumerated().map { i, s in
                TranscriptSegment(
                    id: "batch-\(i)", source: "mix", speaker: 3, text: s.text,
                    isFinal: s.isFinal ?? true, startMs: s.startMs, endMs: s.endMs)
            }
            let pieces = c.pieces.map {
                OggOpusSlicer.Piece(
                    srcStartMs: $0.srcStartMs, outStartMs: $0.outStartMs, durationMs: $0.durationMs)
            }
            let mapped = GapBackfill.map(slice, pieces: pieces, totalMs: c.totalMs)
            XCTAssertEqual(
                mapped.map { Timed(text: $0.text, startMs: $0.startMs, endMs: $0.endMs) }, c.mapped,
                c.name)
            XCTAssertTrue(mapped.allSatisfy { $0.speaker == 0 && $0.isFinal }, c.name)
            XCTAssertEqual(Set(mapped.map(\.id)).count, mapped.count, c.name)

            let merged = GapBackfill.merge(live: liveSegments, mapped: mapped)
            XCTAssertEqual(merged.segments.map(\.text), c.merged, c.name)
            XCTAssertEqual(merged.added, c.added, c.name)
            for l in liveSegments {
                XCTAssertTrue(merged.segments.contains(l), "\(c.name): live \(l.id) changed")
            }
        }
    }

    func testSilenceIsLeftOut() throws {
        let cases = try loadCases().silences
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let report = TranscriptCoverage.report(segments: c.live.map(live), totalMs: c.totalMs)
            let plan = GapBackfill.plan(report)
            XCTAssertEqual(plan.map { [$0.startMs, $0.endMs] }, c.ranges, c.name)
            let levels = c.levels.map { runs in
                runs.flatMap { [Double](repeating: $0[0], count: Int($0[1])) }
            }
            XCTAssertEqual(GapBackfill.speechThresholdDbfs(levels), c.thresholdDbfs, c.name)
            let refined = GapBackfill.refine(report, plan: plan, levels: levels)
            XCTAssertEqual(refined.map { [$0.startMs, $0.endMs] }, c.refined, c.name)
        }
    }
}
