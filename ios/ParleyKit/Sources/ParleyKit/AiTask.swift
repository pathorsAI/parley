import Foundation

/// One hosted AI call as Parley Cloud's task API names it
/// (`POST v1/ai/<id>/chat/completions`).
///
/// The server, not the phone, owns the system prompt, the output format, the
/// model lane and the limits of every task: it builds them from the registry
/// (`shared/ai-tasks/tasks.generated.json`, generated from the desktop's own
/// prompt builders) and reads only three things from the request — the last
/// user message as the input, the `params` that pick a prompt variant, and the
/// `slots` of user content the prompt carries (dictionary words). So a prompt
/// fix ships once, on the server, to every client already in people's hands,
/// and the phone never has to carry a copy that drifts.
///
/// Call sites never spell an id or a param out: they use the factories below,
/// and `AiTaskRegistryTests` holds every value those factories can produce
/// against the registry. The desktop's half of the same contract is
/// `src/lib/ai/tasks/catalog.ts`.
struct AiTask: Equatable, Sendable {
    /// User content a prompt carries: text, or a list of terms.
    enum Slot: Equatable, Sendable, Encodable {
        case text(String)
        case list([String])

        func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            switch self {
            case .text(let s): try c.encode(s)
            case .list(let items): try c.encode(items)
            }
        }
    }

    /// The two languages a prompt variant is written in — the `language`
    /// param's whole enum.
    enum Language: String, Sendable {
        case zhTW = "zh-TW"
        case en
    }

    let id: String
    /// Bumped by the registry only for a breaking change to the input or the
    /// output schema. Every task the phone uses is at 1.
    let version: Int
    /// What the call bills to (`X-Parley-Feature`): the registry task's
    /// `feature`.
    let feature: CloudChat.Feature
    /// The model lane the server runs this variant on. Sent only as the
    /// request's `model` (`parley-<lane>`), which the server ignores; kept so
    /// the contract test can hold it against the registry.
    let lane: String
    let params: [String: String]
    let slots: [String: Slot]

    var path: String { "v1/ai/\(id)/chat/completions" }

    /// The registry's variant key: params as `name=value`, sorted by name,
    /// joined with commas; "" for a task without params.
    var variantKey: String {
        params.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
            .joined(separator: ",")
    }

    // MARK: the tasks the phone calls

    /// The title + folder pass after a recording is transcribed
    /// (`FilingSuggester`). The language is the app's UI language, which the
    /// title and the reasons are written in.
    static func filing(language: Language) -> AiTask {
        AiTask(
            id: "filing", version: 1, feature: .meeting, lane: "fast",
            params: ["language": language.rawValue], slots: [:])
    }

    /// The dictation rewrite (`TranscriptPolisher`). Concise runs on its own,
    /// larger lane. `terms` is the personal dictionary as the polish already
    /// cut it; the server renders it into the prompt with the same line the
    /// phone used to append itself. `.off` never sends a request; it is mapped
    /// to tidy only so this stays total.
    static func polish(style: PolishStyle, terms: [String]) -> AiTask {
        let concise = style == .concise
        return AiTask(
            id: "polish", version: 1, feature: .voiceTyping, lane: concise ? "concise" : "fast",
            params: ["style": concise ? "concise" : "tidy"],
            slots: terms.isEmpty ? [:] : ["terms": .list(terms)])
    }

    /// The onboarding mic check's self-introduction summary (`MicIntro`).
    static func summarizeIntro(language: Language) -> AiTask {
        AiTask(
            id: "summarize_intro", version: 1, feature: .meeting, lane: "fast",
            params: ["language": language.rawValue], slots: [:])
    }
}
