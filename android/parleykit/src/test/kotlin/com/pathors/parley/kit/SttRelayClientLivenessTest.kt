package com.pathors.parley.kit

import java.io.Closeable
import java.io.DataInputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The liveness rule against a relay whose pongs are **late** (#838).
 *
 * MockWebServer answers a ping the instant it reads it, so it cannot stand in
 * for the case that mattered in the field: a phone whose uplink is behind — the
 * burst of held audio a reconnect flushes, a weak cell — delivers its ping
 * late, and the pong comes back late with it. [LatePongRelay] is a bare
 * WebSocket server that can hold its pongs back, or never send them.
 *
 * The liveness numbers are scaled down (a 1.2 s deadline instead of 15 s) so
 * the suite does not sit through real ones; the rule under test is the ratio.
 */
class SttRelayClientLivenessTest {
    private var relay: LatePongRelay? = null
    private var client: SttRelayClient? = null

    @After
    fun tearDown() {
        client?.cancel()
        relay?.close()
    }

    private fun connect(server: LatePongRelay): SttRelayClient {
        relay = server
        val created =
            SttRelayClient(
                SttRelayClient.Options(
                    bearerToken = "cloud-token",
                    relayUrl = server.url,
                    liveness = RelayLiveness(pingIntervalMs = PING_MS, deadlineMs = DEADLINE_MS),
                )
            )
        client = created
        runBlocking { withTimeout(5_000) { created.connect() } }
        return created
    }

    @Test
    fun aPongThatIsLateButInsideTheDeadlineDoesNotCutTheSession(): Unit = runBlocking {
        // Two ping cadences late: what a few seconds of uplink backlog does to
        // a 5 s ping. The socket is alive and says so — just not promptly.
        val server = LatePongRelay(pongDelayMs = PING_MS * 2)
        val session = connect(server)

        // Long enough for several ping rounds under either rule.
        val ended = withTimeoutOrNull(DEADLINE_MS * 4) { session.events.first { it !is SttRelayEvent.Segment } }

        assertNull("a slow pong was read as a dead relay: $ended", ended)
        assertFalse(session.isTerminated)
        assertTrue("the relay was pinged", server.pings.get() >= 2)
    }

    @Test
    fun aRelayThatNeverAnswersIsStillGivenUpOn(): Unit = runBlocking {
        val server = LatePongRelay(pongDelayMs = null)
        val session = connect(server)

        val liveness = RelayLiveness(pingIntervalMs = PING_MS, deadlineMs = DEADLINE_MS)
        val ended = withTimeout(liveness.worstCaseDetectionMs + 2_000) { session.events.first() }

        assertTrue("expected a transport close, got $ended", ended is SttRelayEvent.Closed)
        assertTrue(session.isTerminated)
    }

    private companion object {
        const val PING_MS = 400L
        const val DEADLINE_MS = 1_200L
    }
}

/**
 * A minimal WebSocket server for one connection: completes the upgrade, answers
 * the start frame with `ready`, and answers each ping after [pongDelayMs] — or
 * not at all when it is null. [readBytesPerSecond] throttles how fast it takes
 * frames off the wire, which is what a slow uplink looks like from here.
 */
internal class LatePongRelay(
    private val pongDelayMs: Long?,
    private val readBytesPerSecond: Long? = null,
) : Closeable {
    private val listener =
        ServerSocket().apply {
            if (readBytesPerSecond != null) receiveBufferSize = SMALL_BUFFER_BYTES
            bind(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 1)
        }
    private val timer = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var socket: Socket? = null

    val url: String get() = "ws://127.0.0.1:${listener.localPort}/stt/v2/stream"
    val pings = AtomicInteger()
    val audioBytes = AtomicInteger()

    init {
        thread(isDaemon = true, name = "late-pong-relay") { runCatching { serve() } }
    }

    private fun serve() {
        val accepted = listener.accept().also { socket = it }
        val input = DataInputStream(accepted.getInputStream().buffered())
        val output = accepted.getOutputStream()

        upgrade(input, output)

        while (true) {
            val (opcode, payload) = readFrame(input)

            when (opcode) {
                OP_TEXT ->
                    if (String(payload).contains("\"type\":\"start\"")) {
                        send(output, OP_TEXT, """{"type":"ready","session_id":"late-pong"}""".toByteArray())
                    }
                OP_BINARY -> audioBytes.addAndGet(payload.size)
                OP_PING -> {
                    pings.incrementAndGet()
                    val delayMs = pongDelayMs ?: continue
                    timer.schedule({ runCatching { send(output, OP_PONG, payload) } }, delayMs, TimeUnit.MILLISECONDS)
                }
                OP_CLOSE -> return
            }
            if (readBytesPerSecond != null && payload.isNotEmpty()) {
                Thread.sleep(payload.size * 1000L / readBytesPerSecond)
            }
        }
    }

    /** Reads the HTTP upgrade request and answers it with the 101. */
    private fun upgrade(input: DataInputStream, output: OutputStream) {
        var key = ""
        while (true) {
            val line = readLine(input)
            if (line.isEmpty()) break
            if (line.startsWith("Sec-WebSocket-Key:", ignoreCase = true)) key = line.substringAfter(':').trim()
        }
        // SHA-1 is not a choice here: RFC 6455 §4.2.2 defines Sec-WebSocket-Accept
        // as the SHA-1 of the key plus a fixed GUID, and OkHttp rejects the
        // upgrade without it. It is a handshake echo, not a security control.
        val digest = MessageDigest.getInstance("SHA-1") // NOSONAR kotlin:S4790 — mandated by RFC 6455
        val accept = Base64.getEncoder().encodeToString(digest.digest((key + WEBSOCKET_GUID).toByteArray()))
        output.write(
            ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
                "Connection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n").toByteArray()
        )
        output.flush()
    }

    /** Reads one client frame and returns its opcode and unmasked payload. */
    private fun readFrame(input: DataInputStream): Pair<Int, ByteArray> {
        val opcode = input.readUnsignedByte() and 0x0F
        val second = input.readUnsignedByte()
        val length =
            when (val short = second and 0x7F) {
                126 -> input.readUnsignedShort().toLong()
                127 -> input.readLong()
                else -> short.toLong()
            }
        val mask = ByteArray(4).also(input::readFully)
        val payload = ByteArray(length.toInt()).also(input::readFully)
        for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
        return opcode to payload
    }

    private fun send(output: OutputStream, opcode: Int, payload: ByteArray) {
        require(payload.size < 126) { "test frames are short" }
        synchronized(output) {
            output.write(0x80 or opcode)
            output.write(payload.size)
            output.write(payload)
            output.flush()
        }
    }

    private fun readLine(input: DataInputStream): String {
        val line = StringBuilder()
        while (true) {
            val c = input.readUnsignedByte()
            if (c == '\n'.code) return line.toString().trimEnd('\r')
            line.append(c.toChar())
        }
    }

    override fun close() {
        timer.shutdownNow()
        runCatching { socket?.close() }
        runCatching { listener.close() }
    }

    private companion object {
        const val WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        const val SMALL_BUFFER_BYTES = 16 * 1024
        const val OP_TEXT = 0x1
        const val OP_BINARY = 0x2
        const val OP_CLOSE = 0x8
        const val OP_PING = 0x9
        const val OP_PONG = 0xA
    }
}
