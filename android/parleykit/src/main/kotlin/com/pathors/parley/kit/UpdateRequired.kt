package com.pathors.parley.kit

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response

/**
 * "This build can no longer be used": the Parley cloud answered `426
 * app_update_required`, and the app has to send the user to the store.
 *
 * Process-wide, like [AppSignature]: the answer is about the build, not about
 * one request or one client. Set by [interceptor], which sits on every OkHttp
 * client that can reach the cloud (the REST client and the relay's WebSocket
 * client) so no call site can miss it. Nothing here changes what the caller
 * sees: the 426 still reaches it, body intact, and it handles the failure as
 * it always did (a recording keeps recording, a queued upload stays queued).
 *
 * What counts:
 * - a REST response from a cloud host with status 426 **and** a JSON body whose
 *   `error` is `app_update_required`;
 * - a WebSocket upgrade to a cloud host refused with 426 (the relay's handshake
 *   refusal has no body worth reading).
 *
 * Any other host, and any other status (401, 403, 500 …), never sets it.
 */
object UpdateRequired {

    /** The cloud's `error` value for "this build is no longer accepted". */
    const val ERROR = "app_update_required"

    /** HTTP 426 Upgrade Required. */
    const val HTTP_UPGRADE_REQUIRED = 426

    /** More than enough for `{"error":"app_update_required", …}`. */
    private const val BODY_PEEK_BYTES = 4096L

    private val json = Json { ignoreUnknownKeys = true }

    private val requiredState = MutableStateFlow(false)
    private val dismissedState = MutableStateFlow(false)

    /** True once the cloud has refused this build. Never goes back to false in a process. */
    val required: StateFlow<Boolean> = requiredState.asStateFlow()

    /** True once the user chose "Later" in a build that may (see [isDismissible]). */
    val dismissed: StateFlow<Boolean> = dismissedState.asStateFlow()

    /** Record that the cloud refused this build. */
    fun report() {
        requiredState.value = true
    }

    /**
     * Hide the prompt for the rest of the process. Ignored when the build may
     * not dismiss it, so a stray call cannot hide it in an official build.
     */
    fun dismiss(hasSigningKey: Boolean) {
        if (isDismissible(hasSigningKey)) dismissedState.value = true
    }

    /** Forget everything. Tests only. */
    fun reset() {
        requiredState.value = false
        dismissedState.value = false
    }

    /**
     * Whether the prompt may be put away. An official build (one with a
     * signing key) may not: the cloud will not take it any more. A self-built
     * copy may, because it can still record locally.
     */
    fun isDismissible(hasSigningKey: Boolean): Boolean = !hasSigningKey

    /** Whether the prompt should be on screen now. */
    fun shouldShow(required: Boolean, dismissed: Boolean, hasSigningKey: Boolean): Boolean =
        required && !(dismissed && isDismissible(hasSigningKey))

    /**
     * The process-wide interceptor. Install it on every OkHttp client that can
     * reach the Parley cloud; it reads the cloud hosts [AppSignature.install] set.
     */
    val interceptor: Interceptor = Detector(isCloudHost = AppSignature::isCloudHost, onRequired = ::report)

    /**
     * Whether [response] to [request] says this build must be updated. Reads
     * the body with `peekBody`, so the caller can still read all of it.
     */
    internal fun isUpdateRequired(request: Request, response: Response): Boolean {
        if (response.code != HTTP_UPGRADE_REQUIRED) return false
        return isWebSocketUpgrade(request) || hasUpdateError(response)
    }

    private fun isWebSocketUpgrade(request: Request): Boolean =
        request.header("Upgrade").equals("websocket", ignoreCase = true)

    private fun hasUpdateError(response: Response): Boolean {
        val text = runCatching { response.peekBody(BODY_PEEK_BYTES).string() }.getOrNull() ?: return false
        val obj = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return false
        val error = obj["error"] as? JsonPrimitive ?: return false
        return error.isString && error.content == ERROR
    }

    /** The interceptor itself, with its inputs injectable for tests. */
    class Detector(
        private val isCloudHost: (String) -> Boolean,
        private val onRequired: () -> Unit,
    ) : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            val response = chain.proceed(request)
            if (isCloudHost(request.url.host) && isUpdateRequired(request, response)) onRequired()
            return response
        }
    }
}
