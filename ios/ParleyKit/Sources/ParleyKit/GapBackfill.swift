import Foundation

/// Gap-only backfill (parley-internal#109): send only what the live transcript
/// missed to batch STT and merge the result into it, rather than paying for
/// the whole recording again and replacing a transcript that was mostly fine.
///
/// The trigger is unchanged (`TranscriptCoverage.Report.needsBackfill`); this
/// only decides what a triggered backfill transcribes. The constants are shared
/// with desktop and Android, so the three platforms bill the same audio for the
/// same transcript.
public enum GapBackfill {
    /// Holes shorter than this are ordinary pauses between utterances.
    public static let gapMinMs: UInt64 = 5_000
    /// Context on each side of a hole, so a word cut at its edge is heard whole.
    public static let gapPadMs: UInt64 = 1_500
    /// Padded holes closer than this become one range — one splice instead of two.
    public static let gapJoinMs: UInt64 = 2_000

    public typealias Span = TranscriptCoverage.Span

    /// The ranges to transcribe, ordered and non-overlapping. Empty means there
    /// is nothing worth sending.
    public static func plan(_ report: TranscriptCoverage.Report) -> [Span] {
        let total = report.totalMs
        var planned: [Span] = []
        for gap in report.gaps where gap.durationMs >= gapMinMs {
            let start = gap.startMs > gapPadMs ? gap.startMs - gapPadMs : 0
            let end = min(total, gap.endMs + gapPadMs)
            guard end > start else { continue }
            if let last = planned.last, start < last.endMs + gapJoinMs {
                planned[planned.count - 1].endMs = max(last.endMs, end)
            } else {
                planned.append(Span(startMs: start, endMs: end))
            }
        }
        return planned
    }

    /// A plan that is the whole recording — no live transcript to merge with —
    /// goes down the existing whole-file path instead of being sliced.
    public static func isWholeFile(_ plan: [Span], totalMs: UInt64) -> Bool {
        plan.count == 1 && plan[0].startMs == 0 && plan[0].endMs == totalMs
    }

    /// Move segments transcribed from a slice back onto the recording's own
    /// timeline.
    ///
    /// Speakers are reset to 0: the slice was diarized on its own, and its
    /// "speaker 1" is not the live transcript's speaker 1 — a live speaker's
    /// name on the wrong voice is worse than no name.
    public static func map(
        _ segments: [TranscriptSegment], pieces: [OggOpusSlicer.Piece], totalMs: UInt64
    ) -> [TranscriptSegment] {
        guard !pieces.isEmpty else { return [] }
        var mapped: [TranscriptSegment] = []
        for (index, segment) in segments.enumerated() {
            guard segment.isFinal,
                !segment.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { continue }
            let piece =
                pieces.first {
                    segment.startMs >= $0.outStartMs
                        && segment.startMs < $0.outStartMs + $0.durationMs
                } ?? (segment.startMs < pieces[0].outStartMs ? pieces[0] : pieces[pieces.count - 1])

            let src = Int64(piece.srcStartMs)
            let out = Int64(piece.outStartMs)
            let duration = Int64(piece.durationMs)
            // An utterance that runs across a splice is clamped to its own piece.
            let rawStart = src + (Int64(segment.startMs) - out)
            let rawEnd = src + min(Int64(segment.endMs) - out, duration)
            let start = UInt64(min(max(0, rawStart), Int64(totalMs)))
            let end = UInt64(min(max(0, rawEnd), Int64(totalMs)))
            guard end > start else { continue }

            mapped.append(
                TranscriptSegment(
                    id: "gapfill-\(start)-\(index)", source: segment.source, speaker: 0,
                    text: segment.text, isFinal: true, startMs: start, endMs: end))
        }
        return mapped
    }

    /// `live` with the mapped segments the live transcript does not already
    /// speak for added, sorted by start. `added` is how many survived; zero
    /// means the backfill changed nothing and nothing should be pushed.
    ///
    /// A mapped segment at least half covered by live speech is dropped: that
    /// is the padding around a hole, which the live transcript already has.
    /// Live segments are kept exactly as they are.
    public static func merge(
        live: [TranscriptSegment], mapped: [TranscriptSegment]
    ) -> (segments: [TranscriptSegment], added: Int) {
        let covered = TranscriptCoverage.merge(
            live
                .filter { $0.isFinal && !$0.id.hasSuffix("-tail") }
                .map { Span(startMs: $0.startMs, endMs: $0.endMs) })

        let kept = mapped.filter { segment in
            let duration = segment.endMs - segment.startMs
            guard duration > 0 else { return false }
            let overlap = covered.reduce(UInt64(0)) { sum, span in
                let start = max(span.startMs, segment.startMs)
                let end = min(span.endMs, segment.endMs)
                return end > start ? sum + (end - start) : sum
            }
            return overlap * 2 < duration
        }

        // Stable: equal starts keep live before mapped, and their own order.
        let merged = (live + kept).enumerated()
            .sorted { a, b in
                a.element.startMs == b.element.startMs
                    ? a.offset < b.offset : a.element.startMs < b.element.startMs
            }
            .map(\.element)
        return (merged, kept.count)
    }
}
