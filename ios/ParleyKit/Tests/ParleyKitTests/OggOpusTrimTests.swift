import XCTest

@testable import ParleyKit

final class OggOpusTrimTests: XCTestCase {

    private var url: URL!

    override func setUpWithError() throws {
        url = FileManager.default.temporaryDirectory
            .appendingPathComponent("trim-\(UUID().uuidString).ogg")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: url)
    }

    /// A recording of `seconds`, written the way a meeting's is.
    private func record(seconds: Double) throws {
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let handle = try FileHandle(forWritingTo: url)
        let encoder = try OggOpusEncoder { try? handle.write(contentsOf: $0) }
        let total = Int(Double(OggOpusEncoder.sampleRate) * seconds)
        var fed = 0
        while fed < total {
            let n = min(1_600, total - fed)
            encoder.append(
                (0..<n).map { i in
                    Int16(8_000 * sin(Double(fed + i) / Double(OggOpusEncoder.sampleRate) * 2 * .pi * 440))
                })
            fed += n
        }
        encoder.finalize()
        try handle.close()
    }

    private struct Page {
        let flags: UInt8
        let granule: UInt64
        let crcOK: Bool
    }

    private func pages() throws -> [Page] {
        let data = try Data(contentsOf: url)
        var out: [Page] = []
        var offset = 0
        while offset < data.count {
            XCTAssertEqual(data.subdata(in: offset..<offset + 4), Data("OggS".utf8))
            let segments = Int(data[offset + 26])
            let body = data[(offset + 27)..<(offset + 27 + segments)].reduce(0) { $0 + Int($1) }
            let end = offset + 27 + segments + body
            var page = data.subdata(in: offset..<end)
            var granule: UInt64 = 0
            for i in 0..<8 { granule |= UInt64(page[6 + i]) << (8 * UInt64(i)) }
            let stored = page.subdata(in: 22..<26).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
            page.replaceSubrange(22..<26, with: Data([0, 0, 0, 0]))
            out.append(
                Page(
                    flags: page[5], granule: granule,
                    crcOK: OggOpusEncoder.oggCRC(page) == UInt32(littleEndian: stored)))
            offset = end
        }
        return out
    }

    func testCutsAtTheFirstPageThatReachesTheTargetAndClosesTheStream() throws {
        try record(seconds: 20)
        let before = try pages()
        let preSkip = before[2].granule - 48_000  // first audio page = 1 s

        let kept = try XCTUnwrap(try OggOpusTrim.trim(fileAt: url, keepMs: 7_500))
        // Page granularity: a second at most past the target, never short.
        XCTAssertEqual(kept, 8_000, accuracy: 0.001)

        let after = try pages()
        XCTAssertEqual(after.count, 2 + 8)
        XCTAssertTrue(after.allSatisfy(\.crcOK))
        XCTAssertEqual(after.last?.flags, 0x04)
        XCTAssertEqual(after.last?.granule, preSkip + 8 * 48_000)
        // Everything before the last kept page is byte-for-byte what it was.
        XCTAssertEqual(after.dropLast().map(\.granule), before.prefix(9).map(\.granule))
        XCTAssertTrue(after.dropLast().allSatisfy { $0.flags & 0x04 == 0 })
    }

    func testARecordingAlreadyThatShortIsLeftAlone() throws {
        try record(seconds: 5)
        let before = try Data(contentsOf: url)
        XCTAssertNil(try OggOpusTrim.trim(fileAt: url, keepMs: 60_000))
        XCTAssertNil(try OggOpusTrim.trim(fileAt: url, keepMs: 5_000))
        XCTAssertEqual(try Data(contentsOf: url), before)
    }

    func testTheCutFilePlaysBack() throws {
        try record(seconds: 12)
        _ = try OggOpusTrim.trim(fileAt: url, keepMs: 4_000)
        // The system's own reader, which is what plays a recording back.
        let duration = try XCTUnwrap(AudioFileDecoder.durationSeconds(of: url))
        XCTAssertEqual(duration, 4, accuracy: 0.2)
    }

    func testSomethingThatIsNotOggIsLeftAlone() throws {
        let junk = Data(repeating: 7, count: 4_096)
        try junk.write(to: url)
        XCTAssertThrowsError(try OggOpusTrim.trim(fileAt: url, keepMs: 1_000))
        XCTAssertEqual(try Data(contentsOf: url), junk)
    }
}
