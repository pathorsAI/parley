package com.pathors.parley.kit

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Parley Cloud's task endpoint (`POST v1/ai/<task>/chat/completions`), as the
 * phone's one-shot LLM passes use it. iOS `ParleyKit/CloudChat.swift`.
 *
 * The body is the OpenAI chat shape, but the server reads only the LAST user
 * message and the `parley_task` beside it: the system prompt, the output
 * schema, the model and its limits are the server's, built from the task
 * registry (`shared/ai-tasks/tasks.generated.json`). So the phone sends no
 * system message, no temperature and no `max_tokens` — the prompts live on the
 * server, not in the app.
 *
 * The transport is the app's `CloudClient` (it owns the bearer token and the
 * 401 discipline); this module only knows the wire shapes, so the passes built
 * on it can be tested against a fake without a server.
 */
fun interface ChatCompletions {
    /**
     * Send [userMessage] as [task] (to [AiTask.path], billed to
     * [AiTask.feature]) and return the response body. Throws on transport or
     * HTTP failure.
     */
    suspend fun chatCompletion(task: AiTask, userMessage: String): String
}

object CloudChat {
    /** The header the cloud attributes a call's credit usage by. */
    const val FEATURE_HEADER = "X-Parley-Feature"

    /** Which product feature a call bills to; [wire] is the header value. The desktop's `LlmFeature`. */
    enum class Feature(val wire: String) {
        VOICE_TYPING("voice_typing"),
        ASK("ask"),
        MEETING("meeting"),
        REPORT("report"),
    }

    /**
     * The request body for one task call: `model` (ignored by the server, it
     * only names the lane), the one user message, and
     * `parley_task: {version, params, slots}`.
     */
    fun requestBody(task: AiTask, userMessage: String): String = buildJsonObject {
        put("model", task.model)
        putJsonArray("messages") {
            addJsonObject {
                put("role", "user")
                put("content", userMessage)
            }
        }
        putJsonObject("parley_task") {
            put("version", task.version)
            putJsonObject("params") { task.params.forEach { (name, value) -> put(name, value) } }
            putJsonObject("slots") {
                task.slots.forEach { (name, slot) ->
                    when (slot) {
                        is AiTask.Slot.Text -> put(name, slot.value)
                        is AiTask.Slot.Terms -> putJsonArray(name) { slot.values.forEach { add(it) } }
                    }
                }
            }
        }
    }.toString()

    @Serializable
    private data class Response(val choices: List<Choice> = emptyList())

    @Serializable
    private data class Choice(val message: ChoiceMessage? = null)

    @Serializable
    private data class ChoiceMessage(val content: String? = null)

    private val json = Json { ignoreUnknownKeys = true }

    /**
     * The assistant's text, or null when the response was unparsable or
     * choiceless. Callers treat that exactly like a network failure — keep what
     * the user already has — so there is no error to interpret here.
     */
    fun content(responseJson: String): String? =
        runCatching { json.decodeFromString(Response.serializer(), responseJson) }
            .getOrNull()
            ?.choices
            ?.firstOrNull()
            ?.message
            ?.content
}
