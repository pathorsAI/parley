import Foundation

/// Cuts the audio pages that cover some time ranges out of a recording's Ogg/Opus
/// file and splices them into one shorter, valid Ogg/Opus file.
///
/// Used by the automatic backfill to send only the stretches the live
/// transcript missed to batch STT, instead of billing the whole recording a
/// second time (parley-internal#109).
///
/// Page-granular on purpose: no decoding or re-encoding, just copying whole
/// pages and rewriting their headers. What comes out is therefore wider than
/// what was asked for (a page is ~1 s), and `pieces` records what was actually
/// copied — mapping transcript times back must use those, not the requested
/// ranges.
///
/// Only the layout `OggOpusEncoder` writes is accepted: one logical stream,
/// OpusHead and OpusTags on their own pages, packets never spanning a page.
/// Anything else returns `nil` and the caller transcribes the whole file —
/// a wrong splice would put words at the wrong time, which is worse than
/// paying for the full file.
public enum OggOpusSlicer {

    /// One contiguous run of source audio copied into the output.
    public struct Piece: Sendable, Equatable {
        /// Where the run starts in the source recording.
        public var srcStartMs: UInt64
        /// Where it starts in the sliced output.
        public var outStartMs: UInt64
        public var durationMs: UInt64

        public init(srcStartMs: UInt64, outStartMs: UInt64, durationMs: UInt64) {
            self.srcStartMs = srcStartMs
            self.outStartMs = outStartMs
            self.durationMs = durationMs
        }
    }

    public struct Slice: Sendable {
        public var data: Data
        /// In output order, back to back from 0.
        public var pieces: [Piece]
    }

    private struct Page {
        var range: Range<Int>
        var flags: UInt8
        var granule: Int64
        var serial: UInt32
        var lacing: [UInt8]
        var bodyStart: Int
    }

    /// Slice `data` down to the audio pages overlapping any of `ranges`
    /// (milliseconds from the start of the recording, half-open).
    public static func slice(_ data: Data, ranges: [TranscriptCoverage.Span]) -> Slice? {
        let data = Data(data)  // zero-based indices
        guard let pages = parsePages(data), pages.count >= 2 else { return nil }

        // Header pages: OpusHead (BOS), then OpusTags. Both whole packets.
        let head = pages[0]
        let tags = pages[1]
        guard head.flags & 0x02 != 0, startsWith(data, page: head, "OpusHead"),
            startsWith(data, page: tags, "OpusTags"),
            tags.flags & 0x01 == 0, tags.lacing.last != 255,
            head.bodyStart + 12 <= data.count
        else { return nil }
        let preSkip = Int64(data[head.bodyStart + 10]) | Int64(data[head.bodyStart + 11]) << 8
        let serial = head.serial

        let wanted = ranges.filter { $0.durationMs > 0 }.map {
            (start: Int64($0.startMs) * 48, end: Int64($0.endMs) * 48)
        }
        guard !wanted.isEmpty else { return nil }

        var out = Data()
        var seq: UInt32 = 0
        func emit(_ page: Page, granule: Int64, flags: UInt8) {
            var bytes = data.subdata(in: page.range)
            bytes[5] = flags
            withUnsafeBytes(of: UInt64(bitPattern: granule).littleEndian) {
                bytes.replaceSubrange(6..<14, with: $0)
            }
            withUnsafeBytes(of: seq.littleEndian) { bytes.replaceSubrange(18..<22, with: $0) }
            bytes.replaceSubrange(22..<26, with: [0, 0, 0, 0])
            let crc = OggOpusEncoder.oggCRC(bytes)
            withUnsafeBytes(of: crc.littleEndian) { bytes.replaceSubrange(22..<26, with: $0) }
            out.append(bytes)
            seq += 1
        }
        emit(head, granule: head.granule, flags: head.flags)
        emit(tags, granule: tags.granule, flags: tags.flags)

        // Select audio pages by their decoded span, in 48 kHz units.
        var kept: [(page: Page, start: Int64, end: Int64)] = []
        var prevGranule: Int64 = 0
        for page in pages.dropFirst(2) {
            guard page.serial == serial, page.flags & 0x01 == 0, page.granule != -1,
                page.lacing.last != 255
            else { return nil }
            let start = max(0, prevGranule - preSkip)
            let end = page.granule - preSkip
            prevGranule = page.granule
            guard end > start else { continue }
            if wanted.contains(where: { $0.start < end && $0.end > start }) {
                kept.append((page, start, end))
            }
        }
        guard !kept.isEmpty else { return nil }

        var pieces: [Piece] = []
        var cumulative: Int64 = 0
        var outMs: UInt64 = 0
        for (i, entry) in kept.enumerated() {
            cumulative += entry.end - entry.start
            let isLast = i == kept.count - 1
            let flags = (entry.page.flags & ~UInt8(0x04)) | (isLast ? 0x04 : 0)
            emit(entry.page, granule: preSkip + cumulative, flags: flags)

            let startMs = UInt64(entry.start / 48)
            let endMs = UInt64(entry.end / 48)
            // Pages that follow on in the source extend the same piece.
            if i > 0, entry.start == kept[i - 1].end, var last = pieces.last {
                last.durationMs = endMs - last.srcStartMs
                pieces[pieces.count - 1] = last
            } else {
                if let last = pieces.last { outMs = last.outStartMs + last.durationMs }
                pieces.append(Piece(srcStartMs: startMs, outStartMs: outMs, durationMs: endMs - startMs))
            }
        }
        return Slice(data: out, pieces: pieces)
    }

    private static func parsePages(_ data: Data) -> [Page]? {
        var pages: [Page] = []
        var offset = 0
        while offset < data.count {
            guard offset + 27 <= data.count,
                data[offset] == 0x4F, data[offset + 1] == 0x67,
                data[offset + 2] == 0x67, data[offset + 3] == 0x53
            else { return nil }
            let segments = Int(data[offset + 26])
            guard offset + 27 + segments <= data.count else { return nil }
            let lacing = [UInt8](data[(offset + 27)..<(offset + 27 + segments)])
            let bodyStart = offset + 27 + segments
            let end = bodyStart + lacing.reduce(0) { $0 + Int($1) }
            guard end <= data.count else { return nil }
            pages.append(
                Page(
                    range: offset..<end, flags: data[offset + 5],
                    granule: Int64(bitPattern: readLE(data, at: offset + 6, bytes: 8)),
                    serial: UInt32(readLE(data, at: offset + 14, bytes: 4)),
                    lacing: lacing, bodyStart: bodyStart))
            offset = end
        }
        return pages
    }

    private static func readLE(_ data: Data, at offset: Int, bytes: Int) -> UInt64 {
        var value: UInt64 = 0
        for i in 0..<bytes { value |= UInt64(data[offset + i]) << (8 * UInt64(i)) }
        return value
    }

    private static func startsWith(_ data: Data, page: Page, _ magic: String) -> Bool {
        let tag = Array(magic.utf8)
        guard page.bodyStart + tag.count <= page.range.upperBound else { return false }
        return Array(data[page.bodyStart..<(page.bodyStart + tag.count)]) == tag
    }
}
