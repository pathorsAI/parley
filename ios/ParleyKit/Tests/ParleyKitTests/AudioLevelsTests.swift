import Foundation
import XCTest

@testable import ParleyKit

/// `AudioLevels` and `FrameLevelMeter`: the per-frame levels a gap backfill
/// measures to leave silence out (`GapBackfill.refine`).
final class AudioLevelsTests: XCTestCase {
    private typealias Span = GapBackfill.Span

    func testFramesCountFromEachRangeStart() {
        // 0..1000 ms: digital silence; 1000..2000 ms: a full-scale square wave.
        var samples = [Float](repeating: 0, count: 16_000)
        samples += (0..<16_000).map { $0.isMultiple(of: 2) ? 1 : -1 }
        var meter = FrameLevelMeter(
            ranges: [(990 * 16, 1_030 * 16), (0, 10 * 16), (1_500 * 16, 3_000 * 16)], frameSamples: 320)
        var at = 0
        while at < samples.count {
            let end = min(samples.count, at + 777)
            meter.feed(at: at, samples: samples[at..<end])
            at = end
        }
        let out = meter.finish()
        XCTAssertEqual(out[0], [-3.0, 0.0])
        XCTAssertEqual(out[1], [-100.0])
        // Only 500 ms of the last range was decoded: 25 frames, the rest unknown.
        XCTAssertEqual(out[2], [Double](repeating: 0, count: 25))
    }

    func testDbfsFloorsAndRounds() {
        XCTAssertEqual(FrameLevelMeter.dbfs(meanSquare: 0), -100)
        XCTAssertEqual(FrameLevelMeter.dbfs(meanSquare: 1e-30), -100)
        XCTAssertEqual(FrameLevelMeter.dbfs(meanSquare: 0.5e-6), -63.0)
    }

    /// Through the app's own encoder and AudioToolbox's decoder: tone reads
    /// loud, digital silence and -60 dBFS noise read quiet, and the refine step
    /// drops both silent gaps while keeping the spoken one.
    func testRealOggLevelsDropSilentGaps() throws {
        let rate = OggOpusEncoder.sampleRate
        var noiseState: UInt32 = 12_345
        func tone(_ seconds: Int) -> [Int16] {
            (0..<(rate * seconds)).map { Int16(6_000 * sin(2 * .pi * 300 * Double($0) / Double(rate))) }
        }
        func noise(_ seconds: Int) -> [Int16] {
            // Uniform white noise at RMS ≈ 33 (≈ -60 dBFS).
            (0..<(rate * seconds)).map { _ in
                noiseState = noiseState &* 1_664_525 &+ 1_013_904_223
                return Int16(Int(noiseState >> 16) % 115 - 57)
            }
        }
        // 0-2 tone | 2-10 digital silence | 10-12 tone | 12-20 noise | 20-22 tone | 22-30 tone
        let pcm = tone(2) + [Int16](repeating: 0, count: rate * 8) + tone(2) + noise(8) + tone(2) + tone(8)
        var data = Data()
        let encoder = try OggOpusEncoder { data.append($0) }
        encoder.append(pcm)
        encoder.finalize()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("levels-\(UUID().uuidString).ogg")
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        // Live heard the tones except 22-30; three 8 s gaps.
        let live = [(0, 2_000), (10_000, 12_000), (20_000, 22_000)].enumerated().map { i, s in
            TranscriptSegment(
                id: "l\(i)", source: "mix", speaker: 1, text: "x", isFinal: true,
                startMs: UInt64(s.0), endMs: UInt64(s.1))
        }
        let report = TranscriptCoverage.report(segments: live, totalMs: 30_000)
        let plan = GapBackfill.plan(report)
        XCTAssertEqual(plan, [Span(startMs: 500, endMs: 30_000)])

        let levels = try AudioLevels.frameLevels(url: url, ranges: plan)
        XCTAssertEqual(levels.count, 1)
        let frames = levels[0]
        XCTAssertGreaterThanOrEqual(frames.count, 1_470)
        func level(at ms: Int) -> Double { frames[(ms - 500) / 20] }
        XCTAssertEqual(level(at: 1_000), -17.7, accuracy: 2)
        XCTAssertLessThan(level(at: 6_000), -70)
        XCTAssertEqual(level(at: 16_000), -60, accuracy: 4)
        XCTAssertEqual(level(at: 26_000), -17.7, accuracy: 2)

        let refined = GapBackfill.refine(report, plan: plan, levels: levels)
        XCTAssertEqual(refined, [Span(startMs: 20_500, endMs: 30_000)])
    }

    func testAnUnreadableFileThrows() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("missing-\(UUID().uuidString).ogg")
        XCTAssertThrowsError(try AudioLevels.frameLevels(url: url, ranges: [Span(startMs: 0, endMs: 1_000)]))
    }
}
