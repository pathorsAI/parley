package com.pathors.parley.kit

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `426 app_update_required`: which responses raise the app-wide update
 * prompt, that the caller still sees the response untouched, and who may put
 * the prompt away.
 */
class UpdateRequiredTest {
    private val server = MockWebServer()

    @After
    fun tearDown() {
        UpdateRequired.reset()
        AppSignature.reset()
        server.shutdown()
    }

    // ── REST ─────────────────────────────────────────────────────────────────

    @Test
    fun `a cloud 426 app_update_required sets the signal and the caller gets the full body`() {
        server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED).setBody(UPDATE_BODY))

        val response = call(cloudClient())

        assertEquals(UPGRADE_REQUIRED, response.code)
        assertEquals(UPDATE_BODY, response.body!!.string())
        assertTrue(UpdateRequired.required.value)
    }

    @Test
    fun `a 426 from another host does not set the signal`() {
        server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED).setBody(UPDATE_BODY))

        call(client(detector(isCloud = false))).close()

        assertFalse(UpdateRequired.required.value)
    }

    @Test
    fun `401, 403 and 500 do not set the signal`() {
        for (status in listOf(401, 403, 500)) {
            server.enqueue(MockResponse().setResponseCode(status).setBody(UPDATE_BODY))
            call(cloudClient()).close()
            assertFalse("status $status", UpdateRequired.required.value)
        }
    }

    @Test
    fun `a REST 426 with a different error does not set the signal`() {
        for (body in listOf("""{"error":"something_else"}""", "not json", "", """{"error":426}""")) {
            server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED).setBody(body))
            call(cloudClient()).close()
            assertFalse("body $body", UpdateRequired.required.value)
        }
    }

    @Test
    fun `the process-wide interceptor reads the hosts AppSignature was installed with`() {
        AppSignature.install(null, listOf(server.url("/").toString()))
        server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED).setBody(UPDATE_BODY))

        call(client(UpdateRequired.interceptor)).close()

        assertTrue(UpdateRequired.required.value)
    }

    @Test
    fun `the process-wide interceptor ignores a host it was not installed with`() {
        server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED).setBody(UPDATE_BODY))

        call(client(UpdateRequired.interceptor)).close()

        assertFalse(UpdateRequired.required.value)
    }

    // ── the relay's WebSocket upgrade ────────────────────────────────────────

    @Test
    fun `a cloud 426 on the WebSocket upgrade sets the signal`() {
        server.enqueue(MockResponse().setResponseCode(UPGRADE_REQUIRED))
        val failed = CountDownLatch(1)
        var failureCode = 0

        cloudClient().newWebSocket(
            Request.Builder().url(server.url(RELAY_PATH)).build(),
            object : WebSocketListener() {
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    failureCode = response?.code ?: 0
                    failed.countDown()
                }
            },
        )

        assertTrue("the handshake should fail", failed.await(5, TimeUnit.SECONDS))
        assertEquals(UPGRADE_REQUIRED, failureCode)
        assertTrue(UpdateRequired.required.value)
    }

    // ── dismissal ────────────────────────────────────────────────────────────

    @Test
    fun `an official build cannot put the prompt away`() {
        UpdateRequired.report()
        UpdateRequired.dismiss(hasSigningKey = true)

        assertFalse(UpdateRequired.isDismissible(hasSigningKey = true))
        assertFalse(UpdateRequired.dismissed.value)
        assertTrue(UpdateRequired.shouldShow(required = true, dismissed = true, hasSigningKey = true))
    }

    @Test
    fun `a self-built copy can put the prompt away for the process`() {
        UpdateRequired.report()
        UpdateRequired.dismiss(hasSigningKey = false)

        assertTrue(UpdateRequired.isDismissible(hasSigningKey = false))
        assertTrue(UpdateRequired.dismissed.value)
        assertFalse(UpdateRequired.shouldShow(required = true, dismissed = true, hasSigningKey = false))
        assertTrue(UpdateRequired.shouldShow(required = true, dismissed = false, hasSigningKey = false))
    }

    @Test
    fun `nothing shows before the cloud refuses the build`() {
        assertFalse(UpdateRequired.shouldShow(required = false, dismissed = false, hasSigningKey = true))
        assertFalse(UpdateRequired.shouldShow(required = false, dismissed = false, hasSigningKey = false))
    }

    @Test
    fun `hasKey follows the installed provider`() {
        assertFalse(AppSignature.hasKey)
        AppSignature.install({ null }, emptyList())
        assertFalse(AppSignature.hasKey)
        AppSignature.install({ AppSigningKey("android-1", "k") }, emptyList())
        assertTrue(AppSignature.hasKey)
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private fun detector(isCloud: Boolean) = UpdateRequired.Detector(
        isCloudHost = { isCloud },
        onRequired = UpdateRequired::report,
    )

    private fun cloudClient() = client(detector(isCloud = true))

    private fun client(interceptor: Interceptor) = OkHttpClient.Builder().addInterceptor(interceptor).build()

    private fun call(client: OkHttpClient): Response =
        client.newCall(Request.Builder().url(server.url("/me")).build()).execute()

    private companion object {
        const val UPGRADE_REQUIRED = 426
        const val RELAY_PATH = "/stt/v2/stream"
        const val UPDATE_BODY = """{"error":"app_update_required","message":"update"}"""
    }
}
