import XCTest

@testable import ParleyKit

final class OggOpusSlicerTests: XCTestCase {
    private typealias Span = TranscriptCoverage.Span
    private let preSkip: Int64 = 312

    // MARK: a hand-built stream with known granules

    private struct ParsedPage {
        var bytes: Data
        var flags: UInt8
        var granule: Int64
        var seq: UInt32
        var serial: UInt32
        var body: Data
    }

    private func page(
        payloads: [Data], granule: Int64, seq: UInt32, flags: UInt8, serial: UInt32 = 0xABCD
    ) -> Data {
        var page = Data("OggS".utf8)
        page.append(0)
        page.append(flags)
        withUnsafeBytes(of: UInt64(bitPattern: granule).littleEndian) { page.append(contentsOf: $0) }
        withUnsafeBytes(of: serial.littleEndian) { page.append(contentsOf: $0) }
        withUnsafeBytes(of: seq.littleEndian) { page.append(contentsOf: $0) }
        page.append(contentsOf: [0, 0, 0, 0])
        var lacing: [UInt8] = []
        for p in payloads {
            var n = p.count
            while n >= 255 { lacing.append(255); n -= 255 }
            lacing.append(UInt8(n))
        }
        page.append(UInt8(lacing.count))
        page.append(contentsOf: lacing)
        for p in payloads { page.append(p) }
        let crc = OggOpusEncoder.oggCRC(page)
        withUnsafeBytes(of: crc.littleEndian) { page.replaceSubrange(22..<26, with: $0) }
        return page
    }

    private func headerPages() -> Data {
        var head = Data("OpusHead".utf8)
        head.append(contentsOf: [1, 1])
        withUnsafeBytes(of: UInt16(preSkip).littleEndian) { head.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(16_000).littleEndian) { head.append(contentsOf: $0) }
        head.append(contentsOf: [0, 0, 0])
        var tags = Data("OpusTags".utf8)
        tags.append(contentsOf: [0, 0, 0, 0, 0, 0, 0, 0])
        return page(payloads: [head], granule: 0, seq: 0, flags: 0x02)
            + page(payloads: [tags], granule: 0, seq: 1, flags: 0)
    }

    /// `seconds` one-second audio pages (50 × 20 ms packets each), the last
    /// carrying EOS — the layout `OggOpusEncoder` writes.
    private func stream(seconds: Int) -> Data {
        var data = headerPages()
        for i in 0..<seconds {
            let packets = (0..<50).map { Data(repeating: UInt8(i), count: 10 + $0 % 3) }
            data.append(
                page(
                    payloads: packets, granule: preSkip + Int64(i + 1) * 48_000,
                    seq: UInt32(i + 2), flags: i == seconds - 1 ? 0x04 : 0))
        }
        return data
    }

    private func parse(_ data: Data) -> [ParsedPage] {
        var pages: [ParsedPage] = []
        var offset = 0
        while offset + 27 <= data.count {
            let n = Int(data[offset + 26])
            let bodyLen = data[(offset + 27)..<(offset + 27 + n)].reduce(0) { $0 + Int($1) }
            let end = offset + 27 + n + bodyLen
            let bytes = data.subdata(in: offset..<end)
            func le(_ at: Int, _ count: Int) -> UInt64 {
                (0..<count).reduce(UInt64(0)) { $0 | UInt64(bytes[at + $1]) << (8 * UInt64($1)) }
            }
            pages.append(
                ParsedPage(
                    bytes: bytes, flags: bytes[5], granule: Int64(bitPattern: le(6, 8)),
                    seq: UInt32(le(18, 4)), serial: UInt32(le(14, 4)),
                    body: bytes.subdata(in: (27 + n)..<bytes.count)))
            offset = end
        }
        XCTAssertEqual(offset, data.count, "trailing bytes")
        return pages
    }

    private func assertCRCs(_ pages: [ParsedPage], file: StaticString = #filePath, line: UInt = #line) {
        for (i, p) in pages.enumerated() {
            var zeroed = p.bytes
            let stored = UInt32(zeroed[22]) | UInt32(zeroed[23]) << 8 | UInt32(zeroed[24]) << 16
                | UInt32(zeroed[25]) << 24
            zeroed.replaceSubrange(22..<26, with: [0, 0, 0, 0])
            XCTAssertEqual(OggOpusEncoder.oggCRC(zeroed), stored, "page \(i) CRC", file: file, line: line)
        }
    }

    // MARK: tests

    func testSelectsOverlappingPagesAndRewritesHeaders() throws {
        let source = stream(seconds: 10)
        let sourcePages = parse(source)
        // [2.5, 4.2) s touches pages 2, 3, 4; [7, 8) s touches page 7 only.
        let slice = try XCTUnwrap(
            OggOpusSlicer.slice(
                source, ranges: [Span(startMs: 2_500, endMs: 4_200), Span(startMs: 7_000, endMs: 8_000)]))

        XCTAssertEqual(
            slice.pieces,
            [
                .init(srcStartMs: 2_000, outStartMs: 0, durationMs: 3_000),
                .init(srcStartMs: 7_000, outStartMs: 3_000, durationMs: 1_000),
            ])

        let pages = parse(slice.data)
        XCTAssertEqual(pages.count, 2 + 4)
        assertCRCs(pages)
        // Header pages are byte-for-byte the source's.
        XCTAssertEqual(pages[0].bytes, sourcePages[0].bytes)
        XCTAssertEqual(pages[1].bytes, sourcePages[1].bytes)
        // Audio bodies are the selected source pages, in order.
        XCTAssertEqual(pages[2...].map(\.body), [2, 3, 4, 7].map { sourcePages[$0 + 2].body })
        // Sequence renumbered, granules continuous from pre-skip.
        XCTAssertEqual(pages.map(\.seq), Array(0..<6))
        XCTAssertEqual(
            pages[2...].map(\.granule), (1...4).map { preSkip + Int64($0) * 48_000 })
        // EOS only on the last page; BOS only on the first; one serial.
        XCTAssertEqual(pages.map { $0.flags & 0x04 != 0 }, [false, false, false, false, false, true])
        XCTAssertEqual(pages.map { $0.flags & 0x02 != 0 }, [true, false, false, false, false, false])
        XCTAssertEqual(Set(pages.map(\.serial)).count, 1)
    }

    func testFirstAndLastPagesCanBeSelected() throws {
        let source = stream(seconds: 5)
        let slice = try XCTUnwrap(
            OggOpusSlicer.slice(
                source, ranges: [Span(startMs: 0, endMs: 500), Span(startMs: 4_999, endMs: 5_000)]))
        XCTAssertEqual(
            slice.pieces,
            [
                .init(srcStartMs: 0, outStartMs: 0, durationMs: 1_000),
                .init(srcStartMs: 4_000, outStartMs: 1_000, durationMs: 1_000),
            ])
        let pages = parse(slice.data)
        XCTAssertEqual(pages.count, 4)
        XCTAssertEqual(pages.last?.granule, preSkip + 2 * 48_000)
        // The source's EOS page survives as the output's EOS page.
        XCTAssertEqual(pages.map { $0.flags & 0x04 != 0 }, [false, false, false, true])
        assertCRCs(pages)
    }

    func testAdjacentRangesMakeOnePiece() throws {
        let slice = try XCTUnwrap(
            OggOpusSlicer.slice(
                stream(seconds: 6),
                ranges: [Span(startMs: 1_200, endMs: 1_800), Span(startMs: 2_100, endMs: 3_500)]))
        XCTAssertEqual(slice.pieces, [.init(srcStartMs: 1_000, outStartMs: 0, durationMs: 3_000)])
    }

    func testUnexpectedLayoutsAreRefused() {
        let header = headerPages()
        let audio = { (flags: UInt8, granule: Int64) in
            self.page(payloads: [Data(count: 10)], granule: granule, seq: 2, flags: flags)
        }
        let all = [Span(startMs: 0, endMs: 10_000)]

        XCTAssertNil(OggOpusSlicer.slice(header + audio(0x01, preSkip + 960), ranges: all), "continued")
        XCTAssertNil(OggOpusSlicer.slice(header + audio(0, -1), ranges: all), "granule -1")
        // A page whose last lacing value is 255: its packet continues on the next page.
        var spilling = page(payloads: [Data(count: 10)], granule: preSkip + 960, seq: 2, flags: 0)
        spilling.replaceSubrange(27..<(27 + 1 + 10), with: [255] + [UInt8](repeating: 0, count: 255))
        XCTAssertNil(OggOpusSlicer.slice(header + spilling, ranges: all), "packet running off the page")
        XCTAssertNil(OggOpusSlicer.slice(stream(seconds: 3).dropFirst(10), ranges: all), "garbage")
        XCTAssertNil(OggOpusSlicer.slice(Data(), ranges: all), "empty")
        // No OpusHead: the tags page first.
        let pages = parse(stream(seconds: 2))
        XCTAssertNil(
            OggOpusSlicer.slice(pages[1].bytes + pages[1].bytes + pages[2].bytes, ranges: all),
            "no OpusHead")
        // Nothing selected.
        XCTAssertNil(OggOpusSlicer.slice(stream(seconds: 2), ranges: [Span(startMs: 5_000, endMs: 6_000)]))
        XCTAssertNil(OggOpusSlicer.slice(stream(seconds: 2), ranges: []))
    }

    func testSlicesWhatTheRealEncoderWrites() throws {
        var source = Data()
        let encoder = try OggOpusEncoder { source.append($0) }
        let samples = (0..<(OggOpusEncoder.sampleRate * 6)).map {
            Int16(6000 * sin(2 * .pi * 300 * Double($0) / Double(OggOpusEncoder.sampleRate)))
        }
        encoder.append(samples)
        encoder.finalize()

        let slice = try XCTUnwrap(
            OggOpusSlicer.slice(source, ranges: [Span(startMs: 1_500, endMs: 2_500)]))
        let pages = parse(slice.data)
        assertCRCs(pages)
        XCTAssertEqual(pages.prefix(2).map(\.bytes), parse(source).prefix(2).map(\.bytes))
        XCTAssertEqual(pages.map(\.seq), (0..<UInt32(pages.count)).map { $0 })
        XCTAssertEqual(pages.last.map { $0.flags & 0x04 != 0 }, true)
        XCTAssertEqual(pages.dropLast().filter { $0.flags & 0x04 != 0 }.count, 0)
        let granules = pages.dropFirst(2).map(\.granule)
        XCTAssertEqual(granules, granules.sorted())
        XCTAssertEqual(slice.pieces.count, 1)
        let piece = try XCTUnwrap(slice.pieces.first)
        XCTAssertLessThanOrEqual(piece.srcStartMs, 1_500)
        XCTAssertGreaterThanOrEqual(piece.srcStartMs + piece.durationMs, 2_500)
        XCTAssertEqual(granules.last, preSkip(of: source) + Int64(piece.durationMs) * 48)
        XCTAssertLessThan(slice.data.count, source.count)

        // The slice opens as audio, and runs as long as its piece table says.
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("slice-\(UUID().uuidString).ogg")
        try slice.data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let seconds = try XCTUnwrap(AudioFileDecoder.durationSeconds(of: url))
        XCTAssertEqual(seconds, Double(piece.durationMs) / 1_000, accuracy: 0.2)
    }

    private func preSkip(of data: Data) -> Int64 {
        let body = parse(data)[0].body
        return Int64(body[10]) | Int64(body[11]) << 8
    }
}
