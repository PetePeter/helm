package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** One lost `session_list` answer on a link that stays up and busy must not stop the list for good. */
class SessionClientRefreshLimitTest {
    private val sent = mutableListOf<JSONObject>()
    private val clock = SteppedClock()
    private val client = HelmClient(
        send = { bytes -> sent.add(JSONObject(String(bytes, Charsets.UTF_8))) },
        now = { clock.now },
        scheduler = clock,
    )

    private val asks: List<String>
        get() = sent.filter { it.getString("method") == "session_list" }.map { it.getString("id") }

    private val names: List<String> get() = client.sessions.state.sessions.value.map { it.name }

    @Test
    fun `a watched list whose answer is lost is asked again at the limit, not before and only once`() {
        client.sessions.watchSessions(true)
        busyFor(59)
        client.sessions.refreshStaleSessions()
        assertEquals(1, asks.size)

        busyFor(1)
        assertEquals(2, asks.size)
        client.sessions.refreshStaleSessions()
        assertEquals("the retry is under way", 2, asks.size)

        answer(asks.last(), full(1, "work"))
        assertEquals(listOf("work"), names)
        busyFor(120)
        assertEquals("it arrived", 2, asks.size)
    }

    @Test
    fun `a refresh queued behind the lost one goes out at the limit, with no screen looking`() {
        client.sessions.refreshSessions()
        busyFor(30)
        client.sessions.refreshSessions()
        assertEquals(1, asks.size)

        busyFor(30)
        assertEquals(2, asks.size)
        answer(asks.last(), full(1, "work"))
        assertEquals("the queued one was the retry itself", 2, asks.size)
    }

    @Test
    fun `an answer that is only slow is still used, and does not end the request that replaced it`() {
        client.sessions.watchSessions(true)
        busyFor(60)
        val (slow, retry) = asks

        answer(slow, full(1, "work"))
        assertEquals(listOf("work"), names)
        assertFalse("a newer answer is due", client.sessions.state.current.value)
        client.sessions.refreshSessions()
        assertEquals("the retry is still waited for", 2, asks.size)

        answer(retry, full(2, "renamed"))
        assertEquals(listOf("renamed"), names)
        assertEquals("then the queued refresh goes", 3, asks.size)
    }

    @Test
    fun `an old answer or refusal after the newer one changes nothing`() {
        for (late in listOf<(String) -> Unit>(
            { answer(it, full(1, "outdated")) },
            { reply(it, """"t":"error","error":{"code":-32000,"message":"desktop busy"}""") },
        )) {
            client.sessions.watchSessions(false)
            client.onLinkLost()
            client.sessions.watchSessions(true)
            busyFor(60)
            val (old, retry) = asks.takeLast(2)
            answer(retry, full(2, "work"))
            val before = asks.size

            late(old)
            assertEquals(listOf("work"), names)
            assertEquals(2L, client.sessions.state.cursor?.seq)
            assertTrue(client.sessions.state.current.value)
            client.sessions.refreshStaleSessions()
            assertEquals(before, asks.size)
        }
    }

    @Test
    fun `a new link asks at once, and an answer of the old one never counts`() {
        for (lossSeen in listOf(true, false)) {
            client.sessions.watchSessions(true)
            val old = asks.last()
            if (lossSeen) client.onLinkLost()
            client.onLinkUp()
            val fresh = asks.last()
            assertTrue("asked on the new link", old != fresh)

            answer(old, full(9, "old link"))
            assertEquals(emptyList<String>(), names)
            answer(fresh, full(1, "work"))
            assertEquals(listOf("work"), names)

            // Leave an unanswered request behind for the round without a loss hook.
            client.sessions.state.clear()
            client.sessions.refreshSessions()
        }
    }

    /** Seconds pass in which other traffic keeps coming in. */
    private fun busyFor(seconds: Int) = repeat(seconds) {
        client.onInboundProgress()
        clock.advance(1_000)
    }

    private fun full(seq: Int, name: String) =
        """{"epoch":"e","seq":$seq,"full":true,"sessions":[{"id":"s1","name":"$name"}],"removed":[]}"""

    private fun answer(id: String, result: String) = reply(id, """"t":"result","result":$result""")

    private fun reply(id: String, body: String) =
        client.onInbound("""{"v":1,"id":"$id",$body}""".toByteArray(Charsets.UTF_8))

    /** Runs every timer at its own time, in order. */
    private class SteppedClock : ChannelScheduler {
        private class Timer(val at: Long, val action: () -> Unit)

        private val timers = mutableListOf<Timer>()
        var now = 1_700_000_000_000L
            private set

        override fun schedule(delayMs: Long, action: () -> Unit): Cancellable {
            val timer = Timer(now + delayMs, action).also { timers += it }
            return Cancellable { timers -= timer }
        }

        fun advance(ms: Long) {
            val until = now + ms
            while (true) {
                val next = timers.filter { it.at <= until }.minByOrNull { it.at } ?: break
                timers -= next
                now = maxOf(now, next.at)
                next.action()
            }
            now = until
        }
    }
}
