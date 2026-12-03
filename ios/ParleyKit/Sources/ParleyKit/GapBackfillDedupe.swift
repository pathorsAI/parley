import Foundation

/// Which gap lines only repeat what the live transcript already says.
///
/// A gap line is dropped as a repeat only when BOTH hold: at least
/// `timeCover` of it lies under live speech, AND it brings fewer than
/// `novelMinTokens` tokens (or less than `novelMinRatio` of its tokens) that
/// the live lines around it — overlapping it, widened by `textWindowMs` — do
/// not already have. Text is tokenized per CJK character and per Latin word
/// (`textTokens`). The numbers, and why, are in the desktop twin
/// `src/lib/meeting/coverageBackfill.ts` and `logs/pr782-round2/THRESHOLD.md`;
/// `shared/gap-backfill/cases.json` holds the three platforms to them.
extension GapBackfill {

    public struct MergeRule: Sendable, Equatable {
        public var timeCover: Double
        public var novelMinTokens: Int
        public var novelMinRatio: Double
        public var textWindowMs: UInt64

        public init(timeCover: Double, novelMinTokens: Int, novelMinRatio: Double, textWindowMs: UInt64) {
            self.timeCover = timeCover
            self.novelMinTokens = novelMinTokens
            self.novelMinRatio = novelMinRatio
            self.textWindowMs = textWindowMs
        }

        public static let standard = MergeRule(
            timeCover: mergeTimeCover, novelMinTokens: mergeNovelMinTokens,
            novelMinRatio: mergeNovelMinRatio, textWindowMs: mergeTextWindowMs)
    }

    /// A gap line at least this share under live speech may be a repeat…
    public static let mergeTimeCover = 0.4
    /// …unless it has at least this many tokens the live lines around it lack…
    public static let mergeNovelMinTokens = 4
    /// …making up at least this share of its tokens.
    public static let mergeNovelMinRatio = 0.25
    /// Live lines this close to a gap line count as "around it".
    public static let mergeTextWindowMs: UInt64 = 1_000

    /// Code point ranges that tokenize one character at a time: kana, CJK
    /// Extension A, CJK Unified, Hangul syllables, CJK Compatibility, and the
    /// supplementary CJK planes.
    private static let cjkRanges: [ClosedRange<UInt32>] = [
        0x3040...0x30FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xAC00...0xD7AF, 0xF900...0xFAFF,
        0x20000...0x2FFFF,
    ]

    private static func isCjk(_ cp: UInt32) -> Bool { cjkRanges.contains { $0.contains(cp) } }

    /// Fullwidth ASCII to ASCII, then A-Z and À-Þ (not ×) to lower case.
    private static func fold(_ cp: UInt32) -> UInt32 {
        let ascii = (0xFF01...0xFF5E).contains(cp) ? cp - 0xFEE0 : cp
        let upper = (0x41...0x5A).contains(ascii) || ((0xC0...0xDE).contains(ascii) && ascii != 0xD7)
        return upper ? ascii + 0x20 : ascii
    }

    /// A folded code point that belongs to a Latin word.
    private static func isWordCodePoint(_ cp: UInt32) -> Bool {
        (0x30...0x39).contains(cp) || (0x61...0x7A).contains(cp)
            || ((0xDF...0x24F).contains(cp) && cp != 0xF7)
    }

    /// `text` as dedupe tokens: every CJK character one token, every run of
    /// Latin letters and digits one (case and fullwidth folded); the rest
    /// separates.
    public static func textTokens(_ text: String) -> [String] {
        var tokens: [String] = []
        var word = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            if isCjk(scalar.value) {
                if !word.isEmpty { tokens.append(String(word)) }
                word = String.UnicodeScalarView()
                tokens.append(String(scalar))
                continue
            }
            let folded = fold(scalar.value)
            if isWordCodePoint(folded), let foldedScalar = Unicode.Scalar(folded) {
                word.append(foldedScalar)
            } else if !word.isEmpty {
                tokens.append(String(word))
                word = String.UnicodeScalarView()
            }
        }
        if !word.isEmpty { tokens.append(String(word)) }
        return tokens
    }

    /// How many of `tokens` are not in `pool`, taking each pool token once.
    private static func novelCount(_ tokens: [String], pool: [String]) -> Int {
        var left: [String: Int] = [:]
        for token in pool { left[token, default: 0] += 1 }
        var novel = 0
        for token in tokens {
            if let n = left[token], n > 0 {
                left[token] = n - 1
            } else {
                novel += 1
            }
        }
        return novel
    }

    /// Whether `line` only repeats `live` (the lines that count, `covered`
    /// their merged spans).
    static func isRepeat(
        _ line: TranscriptSegment, live: [TranscriptSegment], covered: [Span], rule: MergeRule
    ) -> Bool {
        guard line.endMs > line.startMs else { return true }
        let duration = line.endMs - line.startMs
        let overlap = covered.reduce(UInt64(0)) { sum, span in
            let start = max(span.startMs, line.startMs)
            let end = min(span.endMs, line.endMs)
            return end > start ? sum + (end - start) : sum
        }
        if Double(overlap) < Double(duration) * rule.timeCover { return false }
        let from = Int64(line.startMs) - Int64(rule.textWindowMs)
        let to = Int64(line.endMs) + Int64(rule.textWindowMs)
        let pool = live
            .filter { Int64($0.endMs) > from && Int64($0.startMs) < to }
            .flatMap { textTokens($0.text) }
        let tokens = textTokens(line.text)
        let novel = novelCount(tokens, pool: pool)
        return novel < rule.novelMinTokens || Double(novel) < Double(tokens.count) * rule.novelMinRatio
    }
}
