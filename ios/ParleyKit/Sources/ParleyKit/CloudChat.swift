import Foundation

/// Parley Cloud's task endpoint (`POST v1/ai/<task>/chat/completions`, see
/// `AiTask`), and the wire shapes every pass that talks to it needs.
///
/// The body is still OpenAI-shaped, but the server reads only the last user
/// message and `parley_task`: the system prompt, the output format, the model
/// and the limits are the server's, chosen from the registry by the task id,
/// version and params. So the phone sends no system message, no temperature
/// and no output cap — there is nothing for them to say that the server would
/// listen to.
///
/// This exists because there is more than one such pass — the dictation
/// rewrite (`TranscriptPolisher`), the filing pass (`FilingSuggester`) and the
/// mic check (`MicIntro`) — and hand-copied request types drift the moment one
/// of them needs a new field. The endpoint is one contract with the worker, so
/// it is spelled out once.
enum CloudChat {
    /// One gate for the whole process: the provider's rate limit is per
    /// account, not per screen, so two passes from two different features
    /// count against the same budget.
    static let gate = ConcurrencyGate(limit: 2)

    static let retryPolicy = ChatRetryPolicy.standard

    /// The header the cloud attributes a call's credit usage by.
    static let featureHeader = "X-Parley-Feature"

    /// Which product feature a call bills to; the raw value is the header
    /// value. The desktop's `LlmFeature`, and the registry task's `feature`.
    enum Feature: String {
        case voiceTyping = "voice_typing"
        case ask
        case meeting
        case report
    }

    /// One task call's body. `model` is `parley-<lane>`, which the server
    /// ignores (it picks the lane from the task); it is there so the body is
    /// still a well-formed chat completion request.
    struct Request: Encodable, Equatable {
        struct Message: Encodable, Equatable {
            let role: String
            let content: String
        }
        struct Task: Encodable, Equatable {
            let version: Int
            let params: [String: String]
            let slots: [String: AiTask.Slot]
        }
        let model: String
        let messages: [Message]
        let parleyTask: Task

        enum CodingKeys: String, CodingKey {
            case model, messages
            case parleyTask = "parley_task"
        }

        /// The request for `task`, with `input` as its one user message.
        init(task: AiTask, input: String) {
            model = "parley-\(task.lane)"
            messages = [Message(role: "user", content: input)]
            parleyTask = Task(version: task.version, params: task.params, slots: task.slots)
        }
    }

    struct Response: Decodable {
        struct Choice: Decodable {
            struct Message: Decodable { let content: String }
            let message: Message
        }
        let choices: [Choice]
    }

    /// The assistant's text, or `nil` when the response was unparsable or
    /// choiceless. Every caller treats those the same way it treats a network
    /// failure — keep what the user already has — so none wants an error to
    /// interpret here.
    static func content(from data: Data) -> String? {
        guard let response = try? JSONDecoder().decode(Response.self, from: data) else {
            return nil
        }
        return response.choices.first?.message.content
    }
}
