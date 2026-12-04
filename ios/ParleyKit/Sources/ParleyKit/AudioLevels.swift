import AudioToolbox
import Foundation

/// The level of every `GapBackfill.energyFrameMs` frame of some ranges of a
/// recording, in dBFS — what a gap backfill measures to leave silence out of
/// what it sends (`GapBackfill.refine`).
///
/// Decoded the way `AudioPeaks` decodes the player's overview: `ExtAudioFile`
/// to 16 kHz mono float, which reads the app's own Ogg/Opus with no parser of
/// ours. One sequential pass that stops after the last range, so memory is one
/// read buffer plus two numbers per frame.
public enum AudioLevels {
    /// Samples per ms at the decode rate.
    private static let samplesPerMs = Int(OggOpusEncoder.sampleRate) / 1_000
    /// Samples per `ExtAudioFileRead`: one second, as in `AudioPeaks`.
    private static let readSamples = 16_000

    /// One array of dBFS per range of `ranges`, frame 0 at the range's start.
    /// A range running past the end of the audio has fewer frames than its
    /// length. Throws when the file cannot be decoded.
    public static func frameLevels(url: URL, ranges: [GapBackfill.Span]) throws -> [[Double]] {
        var meter = FrameLevelMeter(
            ranges: ranges.map { (Int($0.startMs) * samplesPerMs, Int($0.endMs) * samplesPerMs) },
            frameSamples: Int(GapBackfill.energyFrameMs) * samplesPerMs)
        guard let last = meter.lastSample, last > 0 else { return meter.finish() }
        let reader = try MonoFloatReader(url: url)
        var scratch = [Float](repeating: 0, count: readSamples)
        var at = 0
        while at < last {
            let count = try reader.read(into: &scratch)
            if count == 0 { break }
            meter.feed(at: at, samples: scratch[0..<count])
            at += count
        }
        return meter.finish()
    }
}

/// Per-frame mean squares over sample ranges, fed a decoded chunk at a time.
/// Pure, so the frame arithmetic is tested without audio. The same arithmetic
/// as the desktop's `FrameLevels` (`replay_audio.rs`).
struct FrameLevelMeter {
    /// `[start, end)` in samples, as asked for.
    let ranges: [(start: Int, end: Int)]
    let frameSamples: Int
    private var sums: [[Double]]
    private var counts: [[Int]]

    init(ranges: [(Int, Int)], frameSamples: Int) {
        self.ranges = ranges.map { (start: $0.0, end: max($0.0, $0.1)) }
        self.frameSamples = frameSamples
        let frames = self.ranges.map { ($0.end - $0.start + frameSamples - 1) / frameSamples }
        sums = frames.map { [Double](repeating: 0, count: $0) }
        counts = frames.map { [Int](repeating: 0, count: $0) }
    }

    /// The end of the last range, in samples; nil with no ranges.
    var lastSample: Int? { ranges.map(\.end).max() }

    /// Account for `samples`, the first of which is absolute sample `at`.
    mutating func feed(at: Int, samples: ArraySlice<Float>) {
        let end = at + samples.count
        let base = samples.startIndex
        for (r, range) in ranges.enumerated() {
            let from = max(range.start, at)
            let to = min(range.end, end)
            guard from < to else { continue }
            for abs in from..<to {
                let v = Double(samples[base + abs - at])
                let frame = (abs - range.start) / frameSamples
                sums[r][frame] += v * v
                counts[r][frame] += 1
            }
        }
    }

    /// Each range's frame levels in dBFS, to 0.1 dB, floored at
    /// `GapBackfill.energyFloorDbfs`; frames the decode never reached are left
    /// off (unknown is not silence).
    func finish() -> [[Double]] {
        zip(sums, counts).map { sums, counts in
            zip(sums, counts).prefix { $0.1 > 0 }.map { Self.dbfs(meanSquare: $0.0 / Double($0.1)) }
        }
    }

    static func dbfs(meanSquare: Double) -> Double {
        guard meanSquare > 0 else { return GapBackfill.energyFloorDbfs }
        let db = max(GapBackfill.energyFloorDbfs, 10 * log10(meanSquare))
        return (db * 10).rounded() / 10
    }
}
