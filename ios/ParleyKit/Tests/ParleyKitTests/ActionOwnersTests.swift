import XCTest

@testable import ParleyKit

final class ActionOwnersTests: XCTestCase {
    private func seg(_ speaker: Int, _ ms: Double, source: String = "mix") -> [String: Any] {
        ["id": "\(source)-\(speaker)-\(ms)", "source": source, "speaker": speaker, "text": "words",
         "isFinal": true, "startMs": ms, "endMs": ms + 1000]
    }

    private func meta(items: [[String: Any]], names: [String: String] = [:], selfKey: String? = nil)
        -> RecordingMeta
    {
        var raw: [String: Any] = [
            "id": "r", "segments": [seg(1, 0), seg(2, 2000), seg(3, 4000)],
            "speakerNames": names, "actionItems": items,
        ]
        if let selfKey { raw["selfSpeaker"] = selfKey }
        return RecordingMeta(raw: raw)
    }

    func testTheUserFirstThenSpeakersThenNamesThenNobody() {
        let m = meta(
            items: [
                ["id": "a", "text": "nobody's", "done": false],
                ["id": "b", "text": "dana's", "done": false, "owner": "Dana"],
                ["id": "c", "text": "first speaker's", "done": false, "owner": "Speaker 1"],
                ["id": "d", "text": "mine", "done": false, "owner": "Jack"],
                ["id": "e", "text": "third's", "done": false, "ownerKey": "mix-3", "owner": "Speaker 3"],
            ],
            names: ["mix-2": "Jack"], selfKey: "mix-2")
        let groups = m.actionItemsByOwner
        XCTAssertEqual(groups.map(\.kind), [
            .speaker(key: "mix-2", isSelf: true), .speaker(key: "mix-1", isSelf: false),
            .speaker(key: "mix-3", isSelf: false), .named, .unassigned,
        ])
        XCTAssertEqual(groups.map { $0.items.map(\.id) }, [["d"], ["c"], ["e"], ["b"], ["a"]])
        XCTAssertEqual(groups[0].name, "Jack")
        XCTAssertEqual(groups[3].name, "Dana")
    }

    func testARenamedSpeakerKeepsTheirItems() {
        var m = meta(
            items: [["id": "a", "text": "x", "done": false, "owner": "Bob", "ownerKey": "mix-1"]],
            names: ["mix-1": "Bob"])
        m.setSpeakerName("mix-1", to: "Robert")
        XCTAssertEqual(m.actionItemsByOwner.first?.name, "Robert")
        XCTAssertEqual(m.actionItemsByOwner.first?.kind, .speaker(key: "mix-1", isSelf: false))
    }

    func testAnOwnerTwoSpeakersCouldBeIsNotGuessed() {
        let m = meta(
            items: [["id": "a", "text": "x", "done": false, "owner": "Sam"]],
            names: ["mix-1": "Sam", "mix-2": "Sam"])
        XCTAssertEqual(m.actionItemsByOwner.map(\.kind), [.named])
    }

    /// The owner the model wrote is the label shown before the rename, with no
    /// ownerKey: renaming still carries the items to the new name.
    func testRenamingASpeakerOwnedByTheirOldLabelMovesTheirItems() {
        var m = meta(items: [["id": "a", "text": "x", "done": false, "owner": "Speaker 2"]])
        let label = m.speakerLabel(for: TranscriptSegment(
            id: "s", source: "mix", speaker: 2, text: "w", isFinal: true, startMs: 0, endMs: 1))
        var raw = m.raw
        raw["actionItems"] = [["id": "a", "text": "x", "done": false, "owner": label]]
        m = RecordingMeta(raw: raw)
        XCTAssertTrue(m.setSpeakerName("mix-2", to: "Morgan"))
        let group = m.actionItemsByOwner.first
        XCTAssertEqual(group?.kind, .speaker(key: "mix-2", isSelf: false))
        XCTAssertEqual(group?.name, "Morgan")
        XCTAssertEqual(m.actionItems.first?.ownerKey, "mix-2")
    }

    /// An owner written under a phone speaker's old letter label (講者 B,
    /// before #809) still finds that speaker, now shown as 說話者 2.
    func testAnOwnerWrittenAsTheOldLetterLabelFindsTheSpeaker() {
        let m = meta(items: [["id": "a", "text": "x", "done": false, "owner": "講者 B"]])
        XCTAssertEqual(m.actionItemsByOwner.first?.kind, .speaker(key: "mix-2", isSelf: false))
    }

    /// Renamed twice, and the second time on a copy that never stamped the
    /// key: the earlier name, kept as an alias, still finds the speaker.
    func testAnOwnerWrittenAsAnEarlierNameFindsTheSpeaker() {
        let m = RecordingMeta(raw: [
            "id": "r", "segments": [seg(1, 0), seg(2, 2000)],
            "speakerNames": ["mix-2": "Morgan"], "speakerAliases": ["mix-2": ["Mo"]],
            "actionItems": [["id": "a", "text": "x", "done": false, "owner": "Mo"]],
        ])
        XCTAssertEqual(m.actionItemsByOwner.first?.name, "Morgan")
    }
}
