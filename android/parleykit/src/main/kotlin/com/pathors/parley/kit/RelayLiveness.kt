package com.pathors.parley.kit

/**
 * When to stop believing a relay socket that has gone quiet.
 *
 * The case this exists for is the **half-open** connection: the radio dropped,
 * or a middlebox forgot us, and no FIN ever arrived. Writes are still accepted —
 * they go into a queue that will never drain — reads never complete, and nothing
 * in the stack reports an error. Left alone, such a socket stays "connected" for
 * as long as the process lives.
 *
 * ## Why the application keepalive does not detect it
 *
 * The application keepalive ([ParleyStreamProtocol.KEEPALIVE_INTERVAL_MS], 2 s)
 * exists to stop the *service* timing an idle session out. It travels end to end and is
 * never answered, so sending it into a dead socket looks exactly like sending it
 * into a live one. A WebSocket **ping** is different: the peer's stack answers
 * it whether or not anyone is speaking, so the absence of pongs is a signal.
 * The two coexist — neither replaces the other.
 *
 * ## Mapping to OkHttp
 *
 * iOS drives this by hand (`ios/ParleyKit/Sources/ParleyKit/RelayLiveness.swift`
 * — ping every 5 s, declare the peer gone after 15 s of silence). OkHttp has one
 * knob, not two: it pings every `pingInterval` and fails the connection when the
 * pong has not come back by the time the next ping is due. That single number
 * is therefore **how late a pong may be**, and it has to be the deadline, not
 * the cadence.
 *
 * It used to be the cadence (5 s, clamped to half the deadline so a dead peer
 * was noticed inside 15 s), and that turned "three missed pings" into "one pong
 * more than 5 s late" (#838). A late pong is not a dead peer: a ping travels
 * behind the audio already queued on the socket, and the moment a leg has the
 * most queued is right after a reconnect, when the bridge flushes up to 45 s of
 * held audio into it. On an uplink that needs more than 5 s to drain that
 * burst — 1 Mbit/s is not enough for a full hold buffer — the first pong was
 * late, OkHttp failed a socket that was working, the reconnect flushed another
 * burst, and the meeting spent its first half hour redialling every ~15 s.
 *
 * The price is on the other side: a peer that really is gone is now noticed
 * between one and two deadlines later ([worstCaseDetectionMs]) instead of
 * inside one. That window costs live transcript only — the audio file does not
 * depend on the socket and the backfill repairs the gap — whereas every false
 * positive cost a fresh billed session and a hole of its own.
 *
 * @property pingIntervalMs the cadence the other clients ping at. OkHttp cannot
 *   ping faster than it times out, so on Android this only bounds [deadlineMs]
 *   from below; see [okHttpPingIntervalMs].
 * @property deadlineMs silence longer than this means the peer is gone. Three
 *   missed pings at the default cadence: two would be one rough network away
 *   from cutting a healthy session, and much more than three leaves a hole
 *   longer than a reconnected leg wants to carry.
 */
data class RelayLiveness(
    val pingIntervalMs: Long = DEFAULT_PING_INTERVAL_MS,
    val deadlineMs: Long = DEFAULT_DEADLINE_MS,
) {
    init {
        require(pingIntervalMs > 0) { "pingIntervalMs must be positive (got $pingIntervalMs)" }
        require(deadlineMs >= pingIntervalMs) {
            "deadlineMs ($deadlineMs) must not be shorter than pingIntervalMs ($pingIntervalMs)"
        }
    }

    /**
     * What to hand `OkHttpClient.Builder.pingInterval`. See the class docs for
     * why this is [deadlineMs] and not [pingIntervalMs]: OkHttp's single
     * interval is also the pong timeout, and a pong must be allowed the whole
     * deadline before the socket is given up on.
     */
    val okHttpPingIntervalMs: Long
        get() = deadlineMs

    /**
     * Longest a dead peer can go unnoticed once [okHttpPingIntervalMs] is set:
     * one interval until the next ping, one more for its pong to be missed.
     */
    val worstCaseDetectionMs: Long get() = okHttpPingIntervalMs * 2

    companion object {
        const val DEFAULT_PING_INTERVAL_MS = 5_000L
        const val DEFAULT_DEADLINE_MS = 15_000L

        /** The parameters every Parley client uses. */
        val STANDARD = RelayLiveness()
    }
}
