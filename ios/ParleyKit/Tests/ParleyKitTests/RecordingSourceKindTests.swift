import XCTest

@testable import ParleyKit

final class RecordingSourceKindTests: XCTestCase {

    private func decode(_ json: String) throws -> CloudRecordingSummary {
        try JSONDecoder().decode(CloudRecordingSummary.self, from: Data(json.utf8))
    }

    func testEachKnownSourceMapsToItsOwnKind() {
        XCTAssertEqual(RecordingSourceKind(source: "live"), .live)
        XCTAssertEqual(RecordingSourceKind(source: "upload"), .upload)
        XCTAssertEqual(RecordingSourceKind(source: "extension"), .extension)
    }

    func testAnUnknownSourceReadsAsAnUpload() {
        XCTAssertEqual(RecordingSourceKind(source: "telepathy"), .upload)
        XCTAssertEqual(RecordingSourceKind(source: ""), .upload)
        XCTAssertEqual(RecordingSourceKind(source: "Extension"), .upload)
    }

    func testAnExtensionImportDecodesWithItsExtensionId() throws {
        let summary = try decode(
            #"{"id":"r1","title":"Standup","source":"extension","extensionId":"recall-meet","#
                + #""createdAt":1,"durationMs":2,"hasAudio":true}"#)
        XCTAssertTrue(summary.isExtension)
        XCTAssertEqual(summary.sourceKind, .extension)
        XCTAssertEqual(summary.extensionId, "recall-meet")
    }

    func testAnOlderPayloadWithoutExtensionIdStillDecodes() throws {
        let summary = try decode(
            #"{"id":"r1","title":"T","source":"upload","createdAt":1,"durationMs":2,"hasAudio":false}"#)
        XCTAssertNil(summary.extensionId)
        XCTAssertFalse(summary.isExtension)
        XCTAssertEqual(summary.sourceKind, .upload)
    }

    func testExtensionIdSurvivesAReEncode() throws {
        let summary = try decode(
            #"{"id":"r1","title":"T","source":"extension","extensionId":"recall-meet","#
                + #""createdAt":1,"durationMs":2,"hasAudio":true}"#)
        let again = try decode(String(decoding: try JSONEncoder().encode(summary), as: UTF8.self))
        XCTAssertEqual(again, summary)
    }

    func testTheProjectedSummaryKeepsTheMetasExtensionId() {
        let meta = RecordingMeta(raw: [
            "id": "r1", "title": "T", "source": "extension", "extensionId": "recall-meet",
            "createdAt": 1.0,
        ])
        let summary = CloudRecordingSummary(projecting: meta)
        XCTAssertTrue(summary.isExtension)
        XCTAssertEqual(summary.extensionId, "recall-meet")
    }

    func testTheProjectedSummaryFallsBackToTheRowsExtensionId() {
        let row = CloudRecordingSummary(
            id: "r1", title: "T", source: "extension", createdAt: 1, durationMs: 2,
            speakerCount: nil, findingsCount: nil, actionItemsCount: nil, hasAudio: true,
            snippet: nil, folderId: nil, updatedAt: nil, extensionId: "recall-meet")
        let meta = RecordingMeta(raw: ["id": "r1", "title": "T", "source": "extension"])
        XCTAssertEqual(CloudRecordingSummary(projecting: meta, fallback: row).extensionId, "recall-meet")
    }
}
