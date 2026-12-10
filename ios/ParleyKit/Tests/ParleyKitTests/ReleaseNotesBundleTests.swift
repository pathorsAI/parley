import XCTest

@testable import ParleyKit

final class ReleaseNotesBundleTests: XCTestCase {

    private func note(
        _ id: String, ios: String?, kind: AnnouncementKind? = nil, features: [String]? = nil
    ) -> Announcement {
        let copy = Announcement.Copy(badge: "b", title: "t", body: "x", also: "a", button: "ok")
        return Announcement(
            id: id, ships: .init(ios: ios), kind: kind, features: features,
            copy: ["en": copy, "zh-Hant": copy])
    }

    private func feature(_ id: String, order: Int? = nil, title: String) -> FeatureGuideEntry {
        let copy = FeatureGuideEntry.Copy(title: title, body: "b", steps: ["one"])
        return FeatureGuideEntry(id: id, order: order, copy: ["en": copy, "zh-Hant": copy])
    }

    // MARK: updates

    func testUpdatesListOnlyWhatThisVersionShipsNewestFirst() {
        let notes = [
            note("2026-08-old", ios: "1.9"),
            note("2026-10-b", ios: "1.10"),
            note("2026-10-a", ios: "1.10"),
            note("2026-12-future", ios: "1.11"),
            note("2026-09-android", ios: nil),
            note("2026-11-fix", ios: "1.10.1", kind: .fixed),
        ]

        let bundle = ReleaseNotesBundle.make(notes: notes, features: [], appVersion: "1.10.1")

        XCTAssertEqual(
            bundle.updates.map(\.id), ["2026-11-fix", "2026-10-b", "2026-10-a", "2026-08-old"],
            "fixed notes are listed; later and other-platform notes are not")
    }

    func testAnUnreadableVersionListsNothing() {
        let bundle = ReleaseNotesBundle.make(
            notes: [note("a", ios: "1.0")], features: [], appVersion: "")
        XCTAssertTrue(bundle.updates.isEmpty)
    }

    func testHowToFollowsTheNotesOrderAndDropsMissingIDs() {
        let features = [
            feature("record", order: 10, title: "Record"),
            feature("replay", order: 30, title: "Replay"),
        ]
        let notes = [note("2026-12-x", ios: "1.0", features: ["replay", "gone", "record"])]

        let bundle = ReleaseNotesBundle.make(notes: notes, features: features, appVersion: "1.0")

        XCTAssertEqual(bundle.updates.first?.howTo.map(\.id), ["replay", "record"])
    }

    func testANoteWithoutFeaturesHasNoHowTo() {
        let bundle = ReleaseNotesBundle.make(
            notes: [note("a", ios: "1.0")], features: [feature("f", title: "F")],
            appVersion: "1.0")
        XCTAssertEqual(bundle.updates.first?.howTo, [])
    }

    // MARK: guide

    func testTheGuideSortsByOrderThenEnglishTitle() {
        let features = [
            feature("c", title: "Zebra"),  // order 100
            feature("a", order: 20, title: "Second"),
            feature("d", title: "Apple"),  // order 100
            feature("b", order: 10, title: "First"),
        ]

        let bundle = ReleaseNotesBundle.make(notes: [], features: features, appVersion: "1.0")

        XCTAssertEqual(bundle.guide.map(\.id), ["b", "a", "d", "c"])
    }

    // MARK: default tab

    func testDefaultTabIsTheGuideForTwoWeeksAfterAFreshInstall() {
        let installed = Date(timeIntervalSince1970: 1_800_000_000)
        let day: TimeInterval = 86_400

        XCTAssertEqual(
            ReleaseNotesBundle.defaultTab(installedAt: installed, now: installed), .guide)
        XCTAssertEqual(
            ReleaseNotesBundle.defaultTab(
                installedAt: installed, now: installed.addingTimeInterval(13.9 * day)),
            .guide)
        XCTAssertEqual(
            ReleaseNotesBundle.defaultTab(
                installedAt: installed, now: installed.addingTimeInterval(14 * day)),
            .updates)
        XCTAssertEqual(
            ReleaseNotesBundle.defaultTab(
                installedAt: installed, now: installed.addingTimeInterval(40 * day)),
            .updates)
    }

    func testDefaultTabIsTheListWhenTheInstallDateIsUnknown() {
        XCTAssertEqual(ReleaseNotesBundle.defaultTab(installedAt: nil, now: Date()), .updates)
    }

    // MARK: loading

    func testTheLoaderWalksSubfoldersAndSortsByType() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("release-notes-\(UUID().uuidString)")
        let features = root.appendingPathComponent("features")
        try FileManager.default.createDirectory(at: features, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        func write(_ name: String, in folder: URL = root, _ json: String) throws {
            try Data(json.utf8).write(to: folder.appendingPathComponent(name))
        }
        let copy = #"{"badge":"b","title":"t","body":"x","also":"a","button":"ok"}"#
        let featureCopy = #"{"title":"t","body":"x","steps":["s"]}"#
        try write("config.json", #"{"product":"parley"}"#)
        try write("2026-10-a.json", #"{"id":"2026-10-a","ships":{"ios":"1.0"},"copy":{"en":\#(copy)}}"#)
        try write(
            "2026-11-b.json",
            #"{"id":"2026-11-b","type":"note","ships":{"ios":"1.0"},"copy":{"en":\#(copy)}}"#)
        try write("_draft.json", #"{"id":"draft","ships":{"ios":"1.0"},"copy":{"en":\#(copy)}}"#)
        try write("2026-12-odd.json", #"{"id":"odd","type":"poster","copy":{}}"#)
        try write("broken.json", "{")
        try write("notes.txt", "not json")
        try write(
            "rec.json", in: features,
            #"{"id":"rec","type":"feature","order":10,"copy":{"en":\#(featureCopy)}}"#)

        let loaded = ReleaseNotesCatalog.load(directory: root)

        XCTAssertEqual(loaded.notes.map(\.id), ["2026-10-a", "2026-11-b"])
        XCTAssertEqual(loaded.features.map(\.id), ["rec"])
        XCTAssertEqual(AnnouncementCatalog.load(directory: root).map(\.id), ["2026-10-a", "2026-11-b"])
    }

    // MARK: getting started

    func testEveryChecklistItemNamesADistinctFeature() {
        let ids = GettingStartedStep.allCases.map(\.featureID)
        XCTAssertEqual(
            ids, ["record-a-meeting", "file-into-folders", "replay-from-a-line", "hand-to-your-ai"])
    }

    func testFeatureCopyFollowsTheUILanguage() {
        let zh = FeatureGuideEntry.Copy(title: "錄音", body: "b", steps: ["一"])
        let en = FeatureGuideEntry.Copy(title: "Record", body: "b", steps: ["one"])
        let entry = FeatureGuideEntry(id: "f", copy: ["zh-Hant": zh, "en": en])

        XCTAssertEqual(entry.copy(forLocalization: "zh-Hant"), zh)
        XCTAssertEqual(entry.copy(forLocalization: "zh-TW"), zh)
        XCTAssertEqual(entry.copy(forLocalization: "en"), en)
        XCTAssertEqual(entry.copy(forLocalization: "ja"), en)
    }
}
