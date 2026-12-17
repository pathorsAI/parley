package com.pathors.parley.kit

import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response

/**
 * The build-time key a release build signs with, and the key id the cloud
 * looks it up by. [toString] never prints the key.
 */
class AppSigningKey(val kid: String, val key: String) {
    override fun toString(): String = "AppSigningKey(kid=$kid)"
}

/**
 * `X-Parley-Signature` — Parley app request signature, protocol v1.
 *
 * Hosted Parley authenticates a request by its session token alone, so anyone
 * who signs in can copy the token and script the API without the app. Release
 * builds of the official apps carry a build-time key, and every request to the
 * Parley cloud carries an HMAC made with it, so the cloud can tell an official
 * build from a script.
 *
 * ## What this is not
 *
 * A key shipped inside an APK can be extracted by anyone who disassembles it.
 * This raises the cost from "copy a bearer token" to "reverse the binary" and
 * makes a leaked key revocable per platform (one kid per platform). It is not
 * attestation, and nothing here should be read as proving the caller is
 * genuine.
 *
 * ## Wire format
 *
 * `X-Parley-Signature: v1;k=<kid>;t=<ts>;s=<mac>`, where `mac` is base64url
 * (no padding) of HMAC-SHA256 over the UTF-8 bytes of the key string, of
 *
 *     parley-app-sig-v1\n<ts>\n<METHOD>\n<path>\n<tokenHash>
 *
 * `path` is the encoded path as it goes on the wire (no query), `tokenHash` the
 * lower-case hex SHA-256 of the bearer token, or empty when the request has no
 * `Authorization` header. The body and query are not signed.
 *
 * ## Where it is added
 *
 * Like [ParleyClientHeader], once, as an OkHttp application interceptor on
 * every client the app owns (the REST client and the relay's WebSocket
 * client), so no call site can forget it. The bearer token is set on the
 * `Request` before the call is made, so an application interceptor already
 * sees it. Only requests to a Parley cloud host are signed; a request to any
 * other host goes out untouched.
 *
 * A build without a key — every contributor build, every pull-request CI job,
 * local debug — installs no provider, and then the interceptor does nothing at
 * all: requests are byte-identical to what they were before this existed.
 */
object AppSignature {

    /** The header name, exactly as the cloud reads it. */
    const val HEADER = "X-Parley-Signature"

    /** Protocol version, the header's first field. */
    const val VERSION = "v1"

    /** The cloud's `error` value for "MAC good, clock too far off". */
    const val SKEW_ERROR = "app_signature_skew"

    private const val MESSAGE_PREFIX = "parley-app-sig-v1"
    private const val BEARER = "Bearer "
    private const val HTTP_FORBIDDEN = 403

    /** More than enough for `{"error":"app_signature_skew","serverTime":…}`. */
    private const val SKEW_BODY_PEEK_BYTES = 4096L

    /** The kid the cloud accepts: `[a-z0-9-]{1,16}`. */
    private val KID_PATTERN = Regex("[a-z0-9-]{1,16}")

    private val json = Json { ignoreUnknownKeys = true }

    /**
     * Seconds to add to the local clock, learned from the cloud's
     * `serverTime` on a skew refusal. Process-wide because the clock it
     * corrects is the device's, not a client's.
     */
    private val offsetSeconds = AtomicLong(0)

    @Volatile
    private var installedProvider: (() -> AppSigningKey?)? = null

    @Volatile
    private var installedHosts: Set<String> = hostsOf(listOf(SttRelayClient.DEFAULT_RELAY_URL))

    /**
     * Set the key provider and the cloud hosts for the rest of the process.
     * Called once from `Application.onCreate`, before anything can open a
     * connection. A null provider (or one that returns null) signs nothing.
     *
     * @param cloudUrls base URLs of the Parley cloud; only their hosts are
     *   kept. `ws`/`wss` URLs are accepted.
     */
    fun install(keyProvider: (() -> AppSigningKey?)?, cloudUrls: Collection<String>) {
        installedHosts = hostsOf(cloudUrls)
        installedProvider = keyProvider
    }

    /** Forget the provider and the learned clock offset. Tests only. */
    fun reset() {
        installedProvider = null
        installedHosts = hostsOf(listOf(SttRelayClient.DEFAULT_RELAY_URL))
        offsetSeconds.set(0)
    }

    /** The clock offset currently applied, in seconds. */
    val clockOffsetSeconds: Long get() = offsetSeconds.get()

    /**
     * Whether this build carries a usable signing key, i.e. it is an official
     * release build. False for every contributor, CI and fork build.
     */
    val hasKey: Boolean get() = installedProvider?.invoke() != null

    /** Whether [host] is one of the Parley cloud hosts [install] set. */
    fun isCloudHost(host: String): Boolean = host in installedHosts

    /**
     * The process-wide interceptor, reading whatever [install] set. Install it
     * on every OkHttp client that can reach the Parley cloud.
     */
    val interceptor: Interceptor = Signer(
        keyProvider = { installedProvider?.invoke() },
        cloudHosts = { installedHosts },
    )

    /**
     * A provider for a key stored masked in the build: [padHex] and
     * [maskedHex] are hex strings of equal length, and the key is their XOR,
     * decoded as UTF-8. Unmasked once, at first use, and kept in memory.
     *
     * The masking only keeps the key from showing up as one plain string in a
     * `strings` or dex dump. It is a speed bump, not protection: the pad sits
     * right next to the masked half in the same binary.
     *
     * Returns a provider that yields null when the build carries no key (both
     * halves empty) or the halves do not fit together.
     */
    fun maskedKey(kid: String, padHex: String, maskedHex: String): () -> AppSigningKey? {
        val unmasked by lazy(LazyThreadSafetyMode.SYNCHRONIZED) { unmask(kid, padHex, maskedHex) }
        return { unmasked }
    }

    internal fun unmask(kid: String, padHex: String, maskedHex: String): AppSigningKey? {
        if (padHex.isEmpty() || maskedHex.isEmpty()) return null
        if (!KID_PATTERN.matches(kid)) return null
        val pad = decodeHex(padHex) ?: return null
        val masked = decodeHex(maskedHex) ?: return null
        if (pad.size != masked.size) return null
        val key = ByteArray(pad.size) { i -> (pad[i].toInt() xor masked[i].toInt()).toByte() }
        return AppSigningKey(kid, String(key, Charsets.UTF_8))
    }

    /**
     * The header value for one request. Pure: same inputs, same output, on
     * every platform (checked against the shared test vectors).
     *
     * @param token the bearer token (without `Bearer `), or null / empty when
     *   the request has no `Authorization` header.
     */
    fun headerValue(
        key: String,
        kid: String,
        ts: Long,
        method: String,
        path: String,
        token: String?,
    ): String {
        val tokenHash = if (token.isNullOrEmpty()) "" else sha256Hex(token)
        val message = listOf(
            MESSAGE_PREFIX,
            ts.toString(),
            method.uppercase(Locale.ROOT),
            path,
            tokenHash,
        ).joinToString("\n")
        val mac = Mac.getInstance("HmacSHA256").apply {
            init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        }.doFinal(message.toByteArray(Charsets.UTF_8))
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(mac)
        return "$VERSION;k=$kid;t=$ts;s=$encoded"
    }

    /**
     * The bearer token of [request], or null when it has no `Authorization`
     * header. A non-Bearer `Authorization` is treated as no token.
     */
    internal fun bearerToken(request: Request): String? {
        val header = request.header("Authorization") ?: return null
        return if (header.startsWith(BEARER)) header.substring(BEARER.length) else null
    }

    /**
     * `serverTime` from a skew refusal, or null for any other response. Uses
     * `peekBody`, so the caller can still read the body of a response this
     * returns null for.
     */
    internal fun skewServerTime(response: Response): Long? {
        if (response.code != HTTP_FORBIDDEN) return null
        val text = runCatching { response.peekBody(SKEW_BODY_PEEK_BYTES).string() }.getOrNull() ?: return null
        val obj = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        val error = obj["error"] as? JsonPrimitive ?: return null
        if (!error.isString || error.content != SKEW_ERROR) return null
        val serverTime = obj["serverTime"] as? JsonPrimitive ?: return null
        if (serverTime.isString) return null
        return serverTime.longOrNull ?: serverTime.content.toDoubleOrNull()?.toLong()
    }

    /** Record `offset = serverTime − localNow` for every later signature. */
    internal fun recordServerTime(serverTime: Long, nowMillis: Long) {
        offsetSeconds.set(serverTime - nowMillis / 1000)
    }

    internal fun timestamp(nowMillis: Long): Long = nowMillis / 1000 + offsetSeconds.get()

    internal fun hostsOf(urls: Collection<String>): Set<String> =
        urls.mapNotNull { httpUrl(it)?.host }.toSet()

    /** OkHttp's own `ws:` → `http:` mapping, so a relay URL parses too. */
    private fun httpUrl(url: String): HttpUrl? {
        val normalized = when {
            url.startsWith("ws:", ignoreCase = true) -> "http:" + url.substring(3)
            url.startsWith("wss:", ignoreCase = true) -> "https:" + url.substring(4)
            else -> url
        }
        return normalized.toHttpUrlOrNull()
    }

    private fun sha256Hex(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun decodeHex(hex: String): ByteArray? {
        if (hex.length % 2 != 0) return null
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(hex[2 * i], 16)
            val lo = Character.digit(hex[2 * i + 1], 16)
            if (hi < 0 || lo < 0) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    /**
     * The interceptor itself, with its inputs injectable for tests.
     *
     * Clock skew: a `403 {"error":"app_signature_skew","serverTime":n}` stores
     * the offset for the whole process and retries the request **once** with a
     * fresh signature — unless its body is one-shot and cannot be sent again,
     * in which case the refusal goes back to the caller and the caller's own
     * retry signs with the corrected clock. Any other 403, and a 426, pass
     * through untouched with their bodies still readable.
     *
     * A WebSocket upgrade runs through here too (OkHttp runs application
     * interceptors for it), so a skewed handshake is retried here as well and
     * a second failure still leaves the corrected offset for the relay's own
     * reconnect.
     */
    class Signer(
        private val keyProvider: () -> AppSigningKey?,
        private val cloudHosts: () -> Set<String>,
        private val nowMillis: () -> Long = System::currentTimeMillis,
    ) : Interceptor {

        override fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            if (request.url.host !in cloudHosts()) return chain.proceed(request)
            val key = keyProvider() ?: return chain.proceed(request)

            val first = chain.proceed(sign(request, key))
            val serverTime = skewServerTime(first) ?: return first
            recordServerTime(serverTime, nowMillis())

            val body = request.body
            if (body != null && body.isOneShot()) return first
            first.close()

            val second = chain.proceed(sign(request, key))
            // No second retry, but a still-skewed answer still corrects the clock.
            skewServerTime(second)?.let { recordServerTime(it, nowMillis()) }
            return second
        }

        private fun sign(request: Request, key: AppSigningKey): Request {
            val value = headerValue(
                key = key.key,
                kid = key.kid,
                ts = timestamp(nowMillis()),
                method = request.method,
                path = request.url.encodedPath,
                token = bearerToken(request),
            )
            return request.newBuilder().header(HEADER, value).build()
        }
    }
}
