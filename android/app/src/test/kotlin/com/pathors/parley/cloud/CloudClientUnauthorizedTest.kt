package com.pathors.parley.cloud

import com.pathors.parley.auth.AuthManager
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A 401 signs out the session it answered, and only that one.
 *
 * The race this guards: a request leaves with the old token, the person signs
 * out and straight back in, and the old request's 401 lands afterwards. Clearing
 * unconditionally would sign the brand-new session out for a token nobody holds
 * any more. [CloudClient] reports the token the request carried, and
 * [AuthManager.shouldClear] — the rule `clearSessionIfMatches` applies inside
 * its DataStore edit — only clears when that is still the stored one.
 */
class CloudClientUnauthorizedTest {
    private val server = MockWebServer()

    /** Stands in for the DataStore: `clearSessionIfMatches` on a plain variable. */
    private class FakeSession(var stored: String?) {
        val rejected = mutableListOf<String?>()

        fun onUnauthorized(token: String?) {
            rejected += token
            if (AuthManager.shouldClear(stored = stored, expected = token)) stored = null
        }
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun `a 401 for the current token clears it`() = runBlocking {
        val session = FakeSession("current-token")
        val client = CloudClient(
            baseUrl = server.url("/").toString(),
            tokenProvider = { session.stored },
            onUnauthorized = session::onUnauthorized,
        )
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"code":"unauthorized"}"""))

        val error = runCatching { client.me() }.exceptionOrNull() as CloudException

        assertTrue(error.isAuthExpired)
        assertEquals(listOf<String?>("current-token"), session.rejected)
        assertNull(session.stored)
    }

    @Test
    fun `a late 401 for an old token does not clear the new session`() = runBlocking {
        val session = FakeSession("old-token")
        val client = CloudClient(
            baseUrl = server.url("/").toString(),
            tokenProvider = {
                // The request reads the old token and leaves with it; by the
                // time its answer lands, a new sign-in has stored another.
                val sent = session.stored
                session.stored = "new-token"
                sent
            },
            onUnauthorized = session::onUnauthorized,
        )
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"code":"unauthorized"}"""))

        runCatching { client.me() }

        assertEquals("Bearer old-token", server.takeRequest().getHeader("Authorization"))
        assertEquals(listOf<String?>("old-token"), session.rejected)
        assertEquals("new-token", session.stored)
    }

    @Test
    fun `the clearing rule`() {
        assertTrue(AuthManager.shouldClear(stored = "a", expected = "a"))
        assertFalse(AuthManager.shouldClear(stored = "b", expected = "a"))
        // Already signed out: nothing to protect, clearing is a no-op.
        assertFalse(AuthManager.shouldClear(stored = null, expected = "a"))
        // A request that carried no token says nothing about which session to
        // keep — the unconditional clear, as before.
        assertTrue(AuthManager.shouldClear(stored = "a", expected = null))
        // saveToken trims what it stores.
        assertTrue(AuthManager.shouldClear(stored = "a", expected = " a "))
    }
}
