import Foundation
import XCTest

@testable import ParleyKit

/// Every task call the phone can make, held against the registry the cloud
/// serves (`shared/ai-tasks/tasks.generated.json`). The server answers a call
/// that does not match with a 404, 410 or 400 — which the phone survives, by
/// keeping what the user has, but which means the feature silently does
/// nothing. This is where that is caught instead.
final class AiTaskRegistryTests: XCTestCase {
    private struct Registry: Decodable {
        struct Task: Decodable {
            struct Param: Decodable { let `enum`: [String] }
            struct Slot: Decodable { let type: String }
            struct Variant: Decodable { let lane: String? }
            let id: String
            let version: Int
            let feature: String
            let lane: String
            let retired: Bool?
            let params: [String: Param]
            let slots: [String: Slot]
            let variants: [String: Variant]
        }
        let formatVersion: Int
        let tasks: [Task]
    }

    private func registry() throws -> Registry {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("shared/ai-tasks/tasks.generated.json")
        guard let data = try? Data(contentsOf: url) else {
            throw XCTSkip("shared/ai-tasks is not next to this checkout")
        }
        return try JSONDecoder().decode(Registry.self, from: data)
    }

    /// Every task value the call sites can produce: each factory through the
    /// call site's own builder, over every input that changes the task.
    private var everyTaskThePhoneSends: [AiTask] {
        [FilingSuggester.Language.traditionalChinese, .english].map(FilingSuggester.task(language:))
            + PolishStyle.allCases.flatMap { style in
                [[], ["Cerana", "派斯科技"]].map {
                    TranscriptPolisher.task(protectedTerms: $0, style: style)
                }
            }
            + [true, false].map(MicIntro.task(chinese:))
    }

    func testEveryTaskThePhoneSendsIsInTheRegistry() throws {
        let registry = try registry()
        XCTAssertEqual(registry.formatVersion, 1, "the variant key and slot rules this test assumes")
        for task in everyTaskThePhoneSends {
            let label = "\(task.id) [\(task.variantKey)]"
            guard
                let entry = registry.tasks.first(where: { $0.id == task.id && $0.version == task.version })
            else {
                XCTFail("\(label): no task \(task.id) at version \(task.version)")
                continue
            }
            XCTAssertNotEqual(entry.retired, true, "\(label): retired")
            XCTAssertEqual(task.feature.rawValue, entry.feature, "\(label): feature")

            XCTAssertEqual(Set(task.params.keys), Set(entry.params.keys), "\(label): param names")
            for (name, value) in task.params {
                XCTAssertTrue(
                    entry.params[name]?.enum.contains(value) ?? false, "\(label): \(name)=\(value)")
            }
            guard let variant = entry.variants[task.variantKey] else {
                XCTFail("\(label): no such variant")
                continue
            }
            XCTAssertEqual(task.lane, variant.lane ?? entry.lane, "\(label): lane")

            for (name, value) in task.slots {
                guard let declared = entry.slots[name] else {
                    XCTFail("\(label): slot \(name) is not declared")
                    continue
                }
                switch value {
                case .list: XCTAssertEqual(declared.type, "string[]", "\(label): slot \(name)")
                case .text: XCTAssertEqual(declared.type, "string", "\(label): slot \(name)")
                }
            }
        }
    }

    /// The variant key, as the registry spells it: sorted by name, `k=v`,
    /// comma-joined; "" with no params.
    func testTheVariantKeySortsParamsByName() {
        let task = AiTask(
            id: "t", version: 1, feature: .meeting, lane: "fast",
            params: ["mode": "replay", "language": "en", "lens": "decision"], slots: [:])
        XCTAssertEqual(task.variantKey, "language=en,lens=decision,mode=replay")
        XCTAssertEqual(
            AiTask(id: "t", version: 1, feature: .meeting, lane: "fast", params: [:], slots: [:])
                .variantKey, "")
    }
}
