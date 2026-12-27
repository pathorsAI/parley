import Foundation

/// Cut a finished Ogg/Opus recording short, in place: keep everything up to a
/// point on the recording's timeline and drop the rest.
///
/// For the silence guard (`SilenceGuard`): a meeting it ends was already
/// recorded to the end, with a quarter of an hour of empty room on the tail.
/// The encoder streams pages to disk as it goes (`OggOpusEncoder`), so the cut
/// is made on the file afterwards rather than by remembering audio.
///
/// Ogg makes that cheap. A page is self-contained and says where the stream
/// has got to (its granule position, in 48 kHz samples), so the cut is: find
/// the first page that reaches the target, mark it as the last page of the
/// stream, and truncate the file after it. Nothing is re-encoded, and the cut
/// lands on a page boundary — at most a second past the target, never before
/// it.
public enum OggOpusTrim {

    public enum Failure: Error, Equatable {
        /// Not an Ogg/Opus stream this code wrote, or damaged. The file is
        /// left exactly as it was.
        case malformed
    }

    /// Keep the first `keepMs` of the recording at `url`. Returns the length
    /// kept, in milliseconds, or nil when the recording was already that short
    /// and nothing was cut.
    ///
    /// The file is only ever written to once the cut point is known, and only
    /// its last kept page is rewritten (one flag and its checksum) before the
    /// truncation, so a failure part-way leaves a recording that still plays.
    @discardableResult
    public static func trim(fileAt url: URL, keepMs: UInt64) throws -> Double? {
        let handle = try FileHandle(forUpdating: url)
        defer { try? handle.close() }

        var preSkip: UInt64 = 0
        var offset: UInt64 = 0
        var index = 0
        var sawTarget: (pageStart: UInt64, pageEnd: UInt64, granule: UInt64)?
        // Resolved once the OpusHead page has been read.
        var target: UInt64?

        while let page = try readPage(handle, at: offset) {
            if index == 0 {
                // OpusHead: "OpusHead", version, channels, then pre-skip (LE16).
                guard page.body.count >= 12, page.body.prefix(8) == Data("OpusHead".utf8) else {
                    throw Failure.malformed
                }
                preSkip = UInt64(page.body[page.body.startIndex + 10])
                    | UInt64(page.body[page.body.startIndex + 11]) << 8
                target = preSkip + keepMs * 48
            } else if index >= 2, let target, page.granule >= target {
                sawTarget = (offset, page.end, page.granule)
                break
            }
            offset = page.end
            index += 1
        }
        // Ran off the end without reaching the target: nothing to cut.
        guard let cut = sawTarget else { return nil }

        // Nothing after it but the stream's closing page (which carries no
        // audio when the recording ended on a page boundary): already short.
        guard let next = try readPage(handle, at: cut.pageEnd), next.granule > cut.granule else {
            return nil
        }

        // Mark the page as the end of the stream and re-checksum it.
        try handle.seek(toOffset: cut.pageStart)
        guard var page = try handle.read(upToCount: Int(cut.pageEnd - cut.pageStart)),
            page.count == Int(cut.pageEnd - cut.pageStart)
        else { throw Failure.malformed }
        page[5] |= 0x04
        page.replaceSubrange(22..<26, with: Data([0, 0, 0, 0]))
        let crc = OggOpusEncoder.oggCRC(page)
        page.replaceSubrange(22..<26, with: withUnsafeBytes(of: crc.littleEndian) { Data($0) })
        try handle.seek(toOffset: cut.pageStart)
        try handle.write(contentsOf: page)
        try handle.truncate(atOffset: cut.pageEnd)

        return Double(cut.granule - preSkip) / 48
    }

    private struct Page {
        let granule: UInt64
        let body: Data
        /// Offset of the byte after this page.
        let end: UInt64
    }

    /// The page starting at `offset`, or nil at the end of the file.
    private static func readPage(_ handle: FileHandle, at offset: UInt64) throws -> Page? {
        try handle.seek(toOffset: offset)
        guard let header = try handle.read(upToCount: 27), !header.isEmpty else { return nil }
        guard header.count == 27, header.prefix(4) == Data("OggS".utf8) else {
            throw Failure.malformed
        }
        var granule: UInt64 = 0
        for i in 0..<8 { granule |= UInt64(header[6 + i]) << (8 * UInt64(i)) }
        let segments = Int(header[26])
        var lacing = Data()
        if segments > 0 {
            guard let read = try handle.read(upToCount: segments), read.count == segments else {
                throw Failure.malformed
            }
            lacing = read
        }
        let bodySize = lacing.reduce(0) { $0 + Int($1) }
        // Only the first page's body is ever looked at (OpusHead); the rest
        // are skipped over, so an 18-hour file costs two small reads a page.
        var body = Data()
        if offset == 0 {
            guard let read = try handle.read(upToCount: bodySize), read.count == bodySize else {
                throw Failure.malformed
            }
            body = read
        }
        return Page(
            granule: granule, body: body,
            end: offset + 27 + UInt64(segments) + UInt64(bodySize))
    }
}
