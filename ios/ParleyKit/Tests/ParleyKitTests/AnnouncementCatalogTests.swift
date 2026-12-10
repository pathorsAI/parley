import XCTest

@testable import ParleyKit

/// The repository's `announcements/` folder, as every app will read it.
///
/// Read from the working tree through `#filePath` rather than copied into the
/// test bundle, for the same reason `RecordingSummaryTests` reads
/// `public/sample`: the file under test is the one that ships, and a copy
/// would be a second file to keep in step.
final class AnnouncementCatalogTests: XCTestCase {

    private var folder: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("announcements")
    }

    /// Every entry file, recursively — the same walk the apps do.
    private func entryFiles() -> [URL] {
        ReleaseNotesCatalog.entryFiles(in: folder)
    }

    private func type(of url: URL) throws -> ReleaseNotesCatalog.EntryType {
        try ReleaseNotesCatalog.entryType(of: Data(contentsOf: url))
    }

    private func noteFiles() throws -> [URL] {
        try entryFiles().filter { try type(of: $0) == .note }
    }

    private func featureFiles() throws -> [URL] {
        try entryFiles().filter { try type(of: $0) == .feature }
    }

    private func notes() throws -> [Announcement] {
        try noteFiles().map { try AnnouncementCatalog.decode(Data(contentsOf: $0)) }
    }

    private func features() throws -> [FeatureGuideEntry] {
        try featureFiles().map { try ReleaseNotesCatalog.decodeFeature(Data(contentsOf: $0)) }
    }

    func testTheFolderIsThereAndNotEmpty() throws {
        XCTAssertFalse(try noteFiles().isEmpty, "no notes found at \(folder.path)")
        XCTAssertFalse(try featureFiles().isEmpty, "no features found at \(folder.path)")
    }

    /// Every file is a note or a feature: a `type` the apps skip is a file
    /// nobody would ever see.
    func testEveryEntryHasATypeTheAppsKnow() throws {
        for url in entryFiles() {
            let kind = try type(of: url)
            XCTAssertTrue(
                kind == .note || kind == .feature,
                "\(url.lastPathComponent): unknown type \(kind)")
        }
    }

    func testConfigJSONIsNotAnEntry() throws {
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: folder.appendingPathComponent("config.json").path),
            "config.json is expected at the top of the folder")
        XCTAssertFalse(
            entryFiles().contains { $0.lastPathComponent == "config.json" },
            "config.json was walked as an entry")
        let loaded = ReleaseNotesCatalog.load(directory: folder)
        XCTAssertEqual(loaded.notes.count, try noteFiles().count)
        XCTAssertEqual(loaded.features.count, try featureFiles().count)
    }

    /// The What's New gate's loader must never hand it a feature.
    func testTheNotesLoaderReturnsOnlyNotes() throws {
        let featureIDs = Set(try features().map(\.id))
        let loaded = AnnouncementCatalog.load(directory: folder)
        XCTAssertFalse(loaded.isEmpty)
        XCTAssertTrue(loaded.allSatisfy { !featureIDs.contains($0.id) })
        XCTAssertEqual(loaded.map(\.id), try notes().map(\.id))
    }

    /// Decoded one by one, so a broken file is named — `AnnouncementCatalog`
    /// skips what it cannot read, which is right on a phone and wrong here.
    func testEveryFileDecodesAndCarriesBothLanguagesInFull() throws {
        for url in try noteFiles() {
            let name = url.lastPathComponent
            let item = try AnnouncementCatalog.decode(Data(contentsOf: url))

            XCTAssertFalse(item.id.isEmpty, "\(name): empty id")
            XCTAssertEqual(
                name, "\(item.id).json", "\(name): the file should be named after its id")

            for platform in [item.ships.ios, item.ships.android, item.ships.desktop] {
                if let version = platform {
                    XCTAssertNotNil(AppVersion(version), "\(name): unreadable version \(version)")
                }
            }
            if let audience = item.audience {
                XCTAssertNotEqual(
                    audience, .unknown(audience.rawValue),
                    "\(name): audience \(audience.rawValue) is not one the apps know")
            }
            if let kind = item.kind {
                XCTAssertNotEqual(
                    kind, .unknown(kind.rawValue),
                    "\(name): kind \(kind.rawValue) is not one the apps know")
            }

            for locale in [Announcement.traditionalChinese, Announcement.english] {
                guard let copy = item.copy[locale] else {
                    XCTFail("\(name): no \(locale) copy")
                    continue
                }
                for field in copy.fields {
                    XCTAssertFalse(
                        field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        "\(name): an empty \(locale) field")
                }
            }
        }
        XCTAssertEqual(
            AnnouncementCatalog.load(directory: folder).count, try noteFiles().count,
            "the loader skipped a file the checks above accepted")
    }

    func testEveryFeatureDecodesWithBothLanguagesAndMatchingSteps() throws {
        for url in try featureFiles() {
            let name = url.lastPathComponent
            let item = try ReleaseNotesCatalog.decodeFeature(Data(contentsOf: url))

            XCTAssertEqual(
                name, "\(item.id).json", "\(name): the file should be named after its id")
            var stepCounts: [Int] = []
            for locale in [Announcement.traditionalChinese, Announcement.english] {
                guard let copy = item.copy[locale] else {
                    XCTFail("\(name): no \(locale) copy")
                    continue
                }
                for field in [copy.title, copy.body] + copy.steps {
                    XCTAssertFalse(
                        field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        "\(name): an empty \(locale) field")
                }
                XCTAssertTrue(
                    (1...5).contains(copy.steps.count),
                    "\(name): \(locale) has \(copy.steps.count) steps; 1–5 allowed")
                stepCounts.append(copy.steps.count)
            }
            XCTAssertEqual(
                Set(stepCounts).count, 1, "\(name): the languages have different step counts")
        }
        XCTAssertEqual(
            ReleaseNotesCatalog.load(directory: folder).features.count, try featureFiles().count,
            "the loader skipped a feature the checks above accepted")
    }

    func testIDsAreUniqueAcrossNotesAndFeatures() throws {
        var ids: Set<String> = []
        for id in try notes().map(\.id) + features().map(\.id) {
            XCTAssertTrue(ids.insert(id).inserted, "duplicate id \(id)")
        }
    }

    func testEveryNotesFeaturesExist() throws {
        let featureIDs = Set(try features().map(\.id))
        for note in try notes() {
            for id in note.features ?? [] {
                XCTAssertTrue(featureIDs.contains(id), "\(note.id): no feature \(id)")
            }
        }
    }

    func testEveryGettingStartedStepPointsAtAFeature() throws {
        let featureIDs = Set(try features().map(\.id))
        for step in GettingStartedStep.allCases {
            XCTAssertTrue(
                featureIDs.contains(step.featureID),
                "\(step.rawValue): no feature \(step.featureID)")
        }
    }

    /// App Store Connect's What's New field rejects Bopomofo with a 409, and
    /// this copy is kept in step with the release notes — so a 注音 character
    /// here is a release-day failure waiting to happen.
    func testNoCopyContainsBopomofo() throws {
        let bopomofo: [ClosedRange<UInt32>] = [0x3100...0x312F, 0x31A0...0x31BF]
        var texts: [(String, String, [String])] = []
        for item in try notes() {
            for (locale, copy) in item.copy { texts.append((item.id, locale, copy.fields)) }
        }
        for item in try features() {
            for (locale, copy) in item.copy {
                let fields =
                    [copy.title, copy.body] + copy.steps
                    + [copy.area, copy.badge, copy.also, copy.button].compactMap { $0 }
                texts.append((item.id, locale, fields))
            }
        }
        for (id, locale, fields) in texts {
            for field in fields {
                let offending = field.unicodeScalars.filter { scalar in
                    bopomofo.contains { $0.contains(scalar.value) }
                }
                XCTAssertTrue(
                    offending.isEmpty,
                    "\(id) [\(locale)]: Bopomofo \(String(String.UnicodeScalarView(offending))) in \"\(field)\""
                )
            }
        }
    }

    /// The check above is only worth something if it can fail.
    func testTheBopomofoRangesCatchZhuyin() {
        let sample = "ㄅㄆㄇ ㆠ"
        let ranges: [ClosedRange<UInt32>] = [0x3100...0x312F, 0x31A0...0x31BF]
        let caught = sample.unicodeScalars.filter { s in ranges.contains { $0.contains(s.value) } }
        XCTAssertEqual(caught.count, 4)
    }
}
