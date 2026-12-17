package com.pathors.parley.kit

import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.BufferedSink
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `X-Parley-Signature` (protocol v1): the pure signer against the shared,
 * normative test vectors, and the interceptor's choices — which requests it
 * signs, and how it handles a clock-skew refusal.
 */
class AppSignatureTest {
    private val server = MockWebServer()

    @After
    fun tearDown() {
        AppSignature.reset()
        server.shutdown()
    }

    // ── the vectors ──────────────────────────────────────────────────────────

    @Test
    fun `matches every shared test vector`() {
        for (v in VECTORS) {
            val expected = "v1;k=$KID;t=${v.ts};s=${v.mac}"
            assertEquals(v.toString(), expected, AppSignature.headerValue(TEST_KEY, KID, v.ts, v.method, v.path, v.token))
        }
    }

    @Test
    fun `an empty token signs the empty token hash, same as no token`() {
        val anonymous = VECTORS.single { it.path == FEEDBACK_PATH }
        val expected = "v1;k=$KID;t=${anonymous.ts};s=${anonymous.mac}"
        assertEquals(expected, AppSignature.headerValue(TEST_KEY, KID, anonymous.ts, "POST", FEEDBACK_PATH, null))
    }

    @Test
    fun `a lower-case method signs as upper case`() {
        val v = VECTORS.first()
        assertEquals(
            AppSignature.headerValue(TEST_KEY, KID, v.ts, "GET", v.path, v.token),
            AppSignature.headerValue(TEST_KEY, KID, v.ts, "get", v.path, v.token),
        )
    }

    @Test
    fun `the header has the exact shape the server parses`() {
        val shape = Regex("^v1;k=[a-z0-9-]{1,16};t=[0-9]+;s=[A-Za-z0-9_-]{43}$")
        for (v in VECTORS) {
            val header = AppSignature.headerValue(TEST_KEY, KID, v.ts, v.method, v.path, v.token)
            assertTrue(header, shape.matches(header))
        }
    }

    @Test
    fun `a non-Bearer or empty Authorization signs as no token`() {
        val anonymous = AppSignature.headerValue(TEST_KEY, KID, NOW_S, "GET", "/me", null)
        for (authorization in listOf("Basic abc", "bearer sess_abc123", "Bearer ")) {
            server.enqueue(MockResponse())
            client(signer()).newCall(
                Request.Builder().url(server.url("/me")).header("Authorization", authorization).build(),
            ).execute().close()
            assertEquals(authorization, anonymous, server.takeRequest().getHeader(AppSignature.HEADER))
        }
    }

    // ── key masking ──────────────────────────────────────────────────────────

    @Test
    fun `a masked key unmasks to the original`() {
        val keyBytes = TEST_KEY.toByteArray()
        val pad = ByteArray(keyBytes.size) { (it * 37 + 11).toByte() }
        val masked = ByteArray(keyBytes.size) { (keyBytes[it].toInt() xor pad[it].toInt()).toByte() }

        val key = AppSignature.maskedKey(KID, pad.hex(), masked.hex())()

        assertNotNull(key)
        assertEquals(KID, key!!.kid)
        assertEquals(TEST_KEY, key.key)
        assertTrue("toString must not print the key", TEST_KEY !in key.toString())
    }

    @Test
    fun `a build without a key yields no key`() {
        assertNull(AppSignature.maskedKey("", "", "")())
        assertNull(AppSignature.maskedKey(KID, "", "")())
        assertNull(AppSignature.maskedKey(KID, "00", "0000")())
        assertNull(AppSignature.maskedKey("Not A Kid", "00", "00")())
    }

    // ── which requests are signed ────────────────────────────────────────────

    @Test
    fun `a cloud request carries a signature bound to its token, method and path`() {
        server.enqueue(MockResponse())
        client(signer()).newCall(
            Request.Builder().url(server.url("/me")).header("Authorization", SESSION_AUTH).build(),
        ).execute().close()

        assertEquals(
            AppSignature.headerValue(TEST_KEY, KID, NOW_S, "GET", "/me", "sess_abc123"),
            server.takeRequest().getHeader(AppSignature.HEADER),
        )
    }

    @Test
    fun `an anonymous cloud request signs the empty token hash`() {
        server.enqueue(MockResponse())
        client(signer()).newCall(
            Request.Builder().url(server.url(FEEDBACK_PATH)).post("{}".toRequestBody(JSON)).build(),
        ).execute().close()

        assertEquals(
            AppSignature.headerValue(TEST_KEY, KID, NOW_S, "POST", FEEDBACK_PATH, null),
            server.takeRequest().getHeader(AppSignature.HEADER),
        )
    }

    @Test
    fun `the signed path is the encoded path`() {
        server.enqueue(MockResponse())
        val url = server.url("/").newBuilder()
            .addPathSegment("recordings").addPathSegment("rec-1 a").addPathSegment("audio")
            .addQueryParameter("ignored", "yes")
            .build()
        client(signer()).newCall(
            Request.Builder().url(url).header("Authorization", SESSION_AUTH)
                .put(byteArrayOf(1, 2, 3).toRequestBody(OCTET)).build(),
        ).execute().close()

        val recorded = server.takeRequest()
        assertEquals("/recordings/rec-1%20a/audio?ignored=yes", recorded.path)
        val vector = VECTORS.single { it.method == "PUT" }
        val header = recorded.getHeader(AppSignature.HEADER)!!
        assertEquals(
            AppSignature.headerValue(TEST_KEY, KID, NOW_S, "PUT", vector.path, "sess_abc123"),
            header,
        )
    }

    @Test
    fun `a request to another host is not signed`() {
        server.enqueue(MockResponse())
        client(signer(hosts = setOf("api.parley.tw"))).newCall(
            Request.Builder().url(server.url("/me")).header("Authorization", SESSION_AUTH).build(),
        ).execute().close()

        assertNull(server.takeRequest().getHeader(AppSignature.HEADER))
    }

    @Test
    fun `no key provider means no header at all`() {
        server.enqueue(MockResponse())
        client(AppSignature.interceptor).newCall(
            Request.Builder().url(server.url("/me")).header("Authorization", SESSION_AUTH).build(),
        ).execute().close()

        assertNull(server.takeRequest().getHeader(AppSignature.HEADER))
    }

    @Test
    fun `the process-wide interceptor signs once installed`() {
        AppSignature.install({ AppSigningKey(KID, TEST_KEY) }, listOf(server.url("/").toString()))
        server.enqueue(MockResponse())
        client(AppSignature.interceptor).newCall(Request.Builder().url(server.url("/me")).build()).execute().close()

        val header = server.takeRequest().getHeader(AppSignature.HEADER)
        assertNotNull(header)
        assertTrue(header!!, header.startsWith("v1;k=$KID;t="))
    }

    @Test
    fun `cloud hosts are taken from http and ws URLs alike`() {
        assertEquals(
            setOf("api.parley.tw"),
            AppSignature.hostsOf(listOf("https://api.parley.tw", SttRelayClient.DEFAULT_RELAY_URL)),
        )
    }

    // ── clock skew ───────────────────────────────────────────────────────────

    @Test
    fun `a skew refusal stores the offset and retries exactly once with the corrected time`() {
        server.enqueue(skew(NOW_S + 500))
        server.enqueue(MockResponse().setBody("ok"))

        val response = client(signer()).newCall(
            Request.Builder().url(server.url(RECORDING_PATH)).header("Authorization", "Bearer t")
                .post("""{"a":1}""".toRequestBody(JSON)).build(),
        ).execute()

        assertEquals(200, response.code)
        assertEquals("ok", response.body!!.string())
        assertEquals(2, server.requestCount)
        val first = server.takeRequest()
        val second = server.takeRequest()
        assertEquals(AppSignature.headerValue(TEST_KEY, KID, NOW_S, "POST", RECORDING_PATH, "t"), first.signature)
        assertEquals(AppSignature.headerValue(TEST_KEY, KID, NOW_S + 500, "POST", RECORDING_PATH, "t"), second.signature)
        assertEquals("""{"a":1}""", second.body.readUtf8())
        assertEquals(500L, AppSignature.clockOffsetSeconds)
    }

    @Test
    fun `later requests use the stored offset without another refusal`() {
        server.enqueue(skew(NOW_S - 42))
        server.enqueue(MockResponse())
        server.enqueue(MockResponse())
        val http = client(signer())

        http.newCall(Request.Builder().url(server.url("/me")).build()).execute().close()
        http.newCall(Request.Builder().url(server.url("/me")).build()).execute().close()

        server.takeRequest()
        server.takeRequest()
        assertEquals(
            AppSignature.headerValue(TEST_KEY, KID, NOW_S - 42, "GET", "/me", null),
            server.takeRequest().signature,
        )
    }

    @Test
    fun `a second skew refusal is returned, not retried again`() {
        server.enqueue(skew(NOW_S + 500))
        server.enqueue(skew(NOW_S + 900))
        server.enqueue(MockResponse())

        val response = client(signer()).newCall(Request.Builder().url(server.url("/me")).build()).execute()

        assertEquals(403, response.code)
        response.close()
        assertEquals(2, server.requestCount)
        assertEquals(900L, AppSignature.clockOffsetSeconds)
    }

    @Test
    fun `a one-shot body is not retried, but the offset is stored for the caller's retry`() {
        server.enqueue(skew(NOW_S + 500))
        server.enqueue(MockResponse())
        val oneShot = object : RequestBody() {
            override fun contentType() = OCTET
            override fun isOneShot() = true
            override fun writeTo(sink: BufferedSink) {
                sink.writeUtf8("stream")
            }
        }

        val response = client(signer()).newCall(
            Request.Builder().url(server.url("/stt/batch")).post(oneShot).build(),
        ).execute()

        assertEquals(403, response.code)
        assertTrue(response.body!!.string().contains(AppSignature.SKEW_ERROR))
        assertEquals(1, server.requestCount)
        assertEquals(500L, AppSignature.clockOffsetSeconds)
    }

    @Test
    fun `any other 403 passes through untouched with its body readable`() {
        val body = """{"error":"app_signature_invalid"}"""
        server.enqueue(MockResponse().setResponseCode(403).setBody(body))
        server.enqueue(MockResponse())

        val response = client(signer()).newCall(Request.Builder().url(server.url("/me")).build()).execute()

        assertEquals(403, response.code)
        assertEquals(body, response.body!!.string())
        assertEquals(1, server.requestCount)
        assertEquals(0L, AppSignature.clockOffsetSeconds)
    }

    @Test
    fun `a skew body whose serverTime is not a number is not a skew refusal`() {
        server.enqueue(
            MockResponse().setResponseCode(403)
                .setBody("""{"error":"app_signature_skew","serverTime":"1766000500"}"""),
        )
        server.enqueue(MockResponse())

        val response = client(signer()).newCall(Request.Builder().url(server.url("/me")).build()).execute()

        assertEquals(403, response.code)
        response.close()
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `a 426 passes through and is not retried`() {
        server.enqueue(MockResponse().setResponseCode(426).setBody("""{"error":"app_update_required"}"""))
        server.enqueue(MockResponse())

        val response = client(signer()).newCall(Request.Builder().url(server.url("/me")).build()).execute()

        assertEquals(426, response.code)
        assertEquals("""{"error":"app_update_required"}""", response.body!!.string())
        assertEquals(1, server.requestCount)
    }

    // ── the relay's WebSocket upgrade ────────────────────────────────────────

    @Test
    fun `a skewed relay handshake is retried once and the socket opens`(): Unit = runBlocking {
        AppSignature.install({ AppSigningKey(KID, TEST_KEY) }, listOf(server.url("/").toString()))
        server.enqueue(skew(System.currentTimeMillis() / 1000 + 1000))
        server.enqueue(MockResponse().withWebSocketUpgrade(readyEchoListener()))
        val relay = SttRelayClient(
            SttRelayClient.Options(bearerToken = "cloud-token", relayUrl = server.url(RELAY_PATH).toString()),
        )
        try {
            relay.connect()
            assertTrue("the relay should be live", !relay.isTerminated)
            val refused = server.takeRequest(5, TimeUnit.SECONDS)!!
            val upgrade = server.takeRequest(5, TimeUnit.SECONDS)!!
            assertNotNull(refused.signature)
            val ts = upgrade.signature!!.substringAfter(";t=").substringBefore(";").toLong()
            assertEquals(
                AppSignature.headerValue(TEST_KEY, KID, ts, "GET", RELAY_PATH, "cloud-token"),
                upgrade.signature,
            )
            assertTrue(AppSignature.clockOffsetSeconds in 990L..1010L)
        } finally {
            relay.cancel()
        }
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private fun signer(hosts: Set<String> = setOf(server.hostName)) = AppSignature.Signer(
        keyProvider = { AppSigningKey(KID, TEST_KEY) },
        cloudHosts = { hosts },
        nowMillis = { NOW_S * 1000 + 999 },
    )

    private fun client(interceptor: okhttp3.Interceptor) =
        OkHttpClient.Builder().addInterceptor(interceptor).build()

    private fun skew(serverTime: Long) = MockResponse().setResponseCode(403)
        .setHeader("Content-Type", "application/json")
        .setBody("""{"error":"app_signature_skew","serverTime":$serverTime}""")

    private val RecordedRequest.signature: String? get() = getHeader(AppSignature.HEADER)

    private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

    private fun readyEchoListener() = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) = Unit

        override fun onMessage(webSocket: WebSocket, text: String) {
            webSocket.send("""{"type":"ready","session_id":"s"}""")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, null)
        }
    }

    private data class Vector(
        val ts: Long,
        val method: String,
        val path: String,
        val token: String,
        val mac: String,
    )

    private companion object {
        const val FEEDBACK_PATH = "/feedback"
        const val SESSION_AUTH = "Bearer sess_abc123"
        const val RECORDING_PATH = "/recordings/r1"
        const val RELAY_PATH = "/stt/v2/stream"
        const val TEST_KEY = "test-key-do-not-use-0123456789abcdefghijklmnopqr"
        const val KID = "android-1"
        const val NOW_S = 1766000000L
        val JSON = "application/json".toMediaType()
        val OCTET = "application/octet-stream".toMediaType()

        /**
         * The shared, normative vectors (`vec.txt` of the protocol spec),
         * verbatim. All four implementations must produce these MACs.
         */
        val VECTORS = listOf(
            Vector(1766000000, "GET", "/me", "sess_abc123", "QiHGExv9QxjNKtHbxrRXQPVGoGqIHPHtELgyDhHdB10"),
            Vector(1766000000, "POST", "/v1/ai/report/chat/completions", "sess_abc123", "CXbn8Yfrki-TsAptaP8IjgkUWDjkQ9H8AZjS2zF_u14"),
            Vector(1766000123, "POST", FEEDBACK_PATH, "", "Ytj38qmdZYtpGirEi8HAwjIGbZ4n_Gwjci6aI29pFZI"),
            Vector(1766000000, "GET", RELAY_PATH, "sess_abc123", "V1dpO2bAI84LtDq-mS0h3f_pwF3X45tvddpNSAG9n9g"),
            Vector(1766000000, "PUT", "/recordings/rec-1%20a/audio", "sess_abc123", "P98eiC5eVFxcjh_L1bVPQcKFYeXPjv3vkSzI5p5cw_g"),
        )
    }
}
