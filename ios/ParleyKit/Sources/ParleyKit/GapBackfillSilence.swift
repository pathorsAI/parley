import Foundation

/// Leaving silence out of what a gap backfill sends.
///
/// A hole in the live transcript is often a hole in the talking, and sending
/// it bills silence. Before a plan is sliced, its audio level is measured — one
/// RMS value per `energyFrameMs` of 16 kHz mono, in dBFS (`AudioLevels`) — and
/// every run of at least `silenceMinMs` below the speech threshold is taken out
/// of the gaps; what is left is padded and joined like the gaps were. The
/// threshold follows the recording's own noise floor (its quietest tenth of
/// measured frames plus `speechMarginDb`), clamped to
/// [`speechThresholdMinDbfs`, `speechThresholdMaxDbfs`]. Identical to the
/// desktop's `refineGapRanges` and Android's `GapBackfill.refine`; the
/// rationale and measurements are in `logs/pr782-round2/THRESHOLD.md`.
extension GapBackfill {

    /// One level per this many ms of audio, from the start of its range.
    public static let energyFrameMs: UInt64 = 20
    /// Silent runs shorter than this are pauses inside talk and are kept.
    public static let silenceMinMs: UInt64 = gapMinMs
    /// What digital silence (and anything quieter) reads as.
    public static let energyFloorDbfs = -100.0
    /// The noise floor is this percentile of every measured frame.
    public static let noiseFloorPercentile = 10
    /// Speech is at least this far above the noise floor.
    public static let speechMarginDb = 10.0
    /// Bounds on the speech threshold, whatever the floor.
    public static let speechThresholdMinDbfs = -55.0
    public static let speechThresholdMaxDbfs = -35.0
    /// Sound at a gap's edge shorter than this, cut off by a long silence, is
    /// the live line's own tail (decay, reverb, codec delay), not new speech —
    /// at most ~2 CJK characters, which the merge would drop as a repeat anyway.
    public static let speechEdgeMinMs: UInt64 = 500

    private static func finiteLevel(_ db: Double) -> Double {
        db.isFinite ? max(energyFloorDbfs, db) : energyFloorDbfs
    }

    /// The level below which a frame is silence; nil when nothing was measured.
    public static func speechThresholdDbfs(_ levels: [[Double]]) -> Double? {
        let all = levels.joined().map(finiteLevel).sorted()
        guard !all.isEmpty else { return nil }
        let floor = all[(all.count - 1) * noiseFloorPercentile / 100]
        return min(speechThresholdMaxDbfs, max(speechThresholdMinDbfs, floor + speechMarginDb))
    }

    /// Runs of at least `silenceMinMs` in `range` whose frames are all below
    /// `threshold`. Audio past the last frame is not known to be silent.
    private static func longSilences(in range: Span, levels: [Double], threshold: Double) -> [Span] {
        var out: [Span] = []
        var runStart: UInt64?
        func close(at end: UInt64) {
            if let start = runStart, end - start >= silenceMinMs {
                out.append(Span(startMs: start, endMs: end))
            }
            runStart = nil
        }
        for (i, db) in levels.enumerated() {
            let frameStart = range.startMs + UInt64(i) * energyFrameMs
            if frameStart >= range.endMs { break }
            if finiteLevel(db) >= threshold {
                close(at: frameStart)
            } else if runStart == nil {
                runStart = frameStart
            }
        }
        close(at: min(range.endMs, range.startMs + UInt64(levels.count) * energyFrameMs))
        return out
    }

    /// `span` less every one of the ordered, disjoint `cuts`.
    private static func subtract(_ span: Span, _ cuts: [Span]) -> [Span] {
        var out: [Span] = []
        var cursor = span.startMs
        for cut in cuts where cut.endMs > cursor && cut.startMs < span.endMs {
            if cut.startMs > cursor { out.append(Span(startMs: cursor, endMs: cut.startMs)) }
            cursor = max(cursor, cut.endMs)
        }
        if cursor < span.endMs { out.append(Span(startMs: cursor, endMs: span.endMs)) }
        return out
    }

    /// The speech in `gap` once `silences` are out, less a short tail at
    /// either edge (`speechEdgeMinMs`).
    private static func speechParts(in gap: Span, silences: [Span]) -> [Span] {
        subtract(gap, silences).filter { part in
            let atEdge = part.startMs == gap.startMs || part.endMs == gap.endMs
            return !(atEdge && part.durationMs < speechEdgeMinMs)
        }
    }

    /// `plan` with its silence taken out: each gap of at least `gapMinMs` less
    /// every long silent run measured in `levels` (one array of dBFS per planned
    /// range, frame 0 at its start) and less a sliver at its edges
    /// (`speechEdgeMinMs`), then padded and joined like `plan`. Speech
    /// only in the padding — which the live transcript already has — does not
    /// keep a range. Empty means the gaps were silent: send nothing. `plan`
    /// unchanged when the levels do not line up with it or are empty.
    public static func refine(
        _ report: TranscriptCoverage.Report, plan: [Span], levels: [[Double]]
    ) -> [Span] {
        guard levels.count == plan.count, let threshold = speechThresholdDbfs(levels) else {
            return plan
        }
        let silences = TranscriptCoverage.merge(
            zip(plan, levels).flatMap { longSilences(in: $0, levels: $1, threshold: threshold) })
        let speech = report.gaps
            .filter { $0.durationMs >= gapMinMs }
            .flatMap { speechParts(in: $0, silences: silences) }
        return padAndJoin(speech, totalMs: report.totalMs)
    }
}
