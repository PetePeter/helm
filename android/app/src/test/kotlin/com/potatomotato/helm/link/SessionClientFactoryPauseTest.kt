package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.TestScheduler
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.data.PauseCall
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/** Pausing and resuming a factory from the phone, and hearing of a flip made elsewhere. */
class SessionClientFactoryPauseTest {
    private val sent = mutableListOf<JSONObject>()
    private var linked = true
    private var now = 1_700_000_000_000L
    private val scheduler = TestScheduler()
    private val client = HelmClient(
        send = { bytes -> if (linked) sent.add(JSONObject(String(bytes, Charsets.UTF_8))) else false },
        now = { now },
        scheduler = scheduler,
    )

    private val factory: FactorySummary get() = client.sessions.factories.factories.value.single()

    @Before
    fun aRunningFactory() {
        client.sessions.refreshFactories()
        answer(summary(paused = false))
    }

    @Test
    fun `a pause is sent as a boolean, shows as under way, and lands when Helm says ok`() {
        client.sessions.setFactoryPaused("f1", true)

        assertEquals("factory_set_paused", sent.last().getString("method"))
        val params = sent.last().getJSONObject("params")
        assertEquals("f1", params.getString("factoryId"))
        assertEquals(true, params.get("paused"))
        assertEquals(PauseCall.Sending, factory.pauseCall)
        assertEquals(false, factory.paused)

        answer("""{"id":"f1","paused":true}""")
        assertEquals(true, factory.paused)
        assertNull(factory.pauseCall)
    }

    @Test
    fun `a second tap while the first is under way sends nothing`() {
        client.sessions.setFactoryPaused("f1", true)
        val before = sent.size
        client.sessions.setFactoryPaused("f1", true)
        assertEquals(before, sent.size)
    }

    @Test
    fun `a refusal and a fault each keep their reason, and the state does not move`() {
        client.sessions.setFactoryPaused("f1", true)
        fail("Tool not permitted")
        assertEquals(PauseCall.Refused, factory.pauseCall)
        assertEquals(false, factory.paused)

        client.sessions.setFactoryPaused("f1", true)
        fail("Factory not found: f1")
        assertEquals(PauseCall.Failed(pausing = true, message = "Factory not found: f1"), factory.pauseCall)
        assertEquals(false, factory.paused)
    }

    @Test
    fun `with no link the tap says so instead of hanging`() {
        linked = false
        client.sessions.setFactoryPaused("f1", true)
        assertEquals(PauseCall.Failed(pausing = true, message = HelmClient.NOT_LINKED), factory.pauseCall)
    }

    @Test
    fun `a factories notice refetches the summary, so a flip on the desktop shows by itself`() {
        client.onInbound("""{"v":1,"t":"changes","kind":"factories","seq":1}""".toByteArray(Charsets.UTF_8))
        assertEquals("factory_summary", sent.last().getString("method"))
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a flip missed while the link was down is picked up after it, though no session moved`() {
        client.onLinkLost()
        client.sessions.refreshSessions()
        answerFor("session_list", """{"epoch":"e","seq":1,"full":false,"sessions":[],"removed":[]}""")
        assertEquals("factory_summary", sent.last().getString("method"))
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a summary that failed is asked again with the next session pass, until one has arrived`() {
        watching()
        notice()
        fail("Rate limit exceeded")
        val before = asked("factory_summary").size

        client.sessions.refreshStaleSessions()
        assertEquals(before + 1, asked("factory_summary").size)
        client.sessions.refreshStaleSessions()
        assertEquals("one is under way", before + 1, asked("factory_summary").size)

        answer(summary(paused = true))
        assertEquals(true, factory.paused)
        client.sessions.refreshStaleSessions()
        assertEquals("it arrived", before + 1, asked("factory_summary").size)
    }

    @Test
    fun `an empty session answer also brings a failed summary along`() {
        notice()
        fail("Rate limit exceeded")
        val before = asked("factory_summary").size
        client.sessions.refreshSessions()
        answerFor("session_list", NOTHING_MOVED)
        assertEquals(before + 1, asked("factory_summary").size)
    }

    @Test
    fun `a refused summary is an answer, so it is not asked over and over`() {
        watching()
        notice()
        fail("Tool not permitted")
        val before = asked("factory_summary").size
        client.sessions.refreshStaleSessions()
        assertEquals(before, asked("factory_summary").size)
    }

    @Test
    fun `a summary asked before the pause and answered after it does not show Running again`() {
        watching()
        client.sessions.refreshFactories()
        val old = lastId()
        client.sessions.setFactoryPaused("f1", true)
        answer(PAUSED_OK)

        answerTo(old, summary(paused = false))
        assertEquals(true, factory.paused)

        client.sessions.refreshStaleSessions()
        assertEquals("the dropped answer is asked for again", "factory_summary", sent.last().getString("method"))
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `two summaries answered in swapped order leave the newer one standing`() {
        client.sessions.refreshFactories()
        val old = lastId()
        client.sessions.refreshFactories()
        answer(summary(paused = true))
        answerTo(old, summary(paused = false))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a summary that shows the pause ends the call, and its late answer cannot touch the resume that follows`() {
        for (late in listOf<(String) -> Unit>({ answerTo(it, PAUSED_OK) }, { failTo(it, "Request timed out") })) {
            client.sessions.refreshFactories()
            answer(summary(paused = false))
            client.sessions.setFactoryPaused("f1", true)
            val pause = lastId()
            notice()
            answer(summary(paused = true))
            assertNull(factory.pauseCall)

            client.sessions.setFactoryPaused("f1", false)
            val resume = lastId()
            late(pause)
            assertEquals(true, factory.paused)
            assertEquals(PauseCall.Sending, factory.pauseCall)

            answerTo(resume, """{"id":"f1","paused":false}""")
            assertEquals(false, factory.paused)
            assertNull(factory.pauseCall)
        }
    }

    @Test
    fun `a summary that does not show the pause yet leaves it under way`() {
        client.sessions.setFactoryPaused("f1", true)
        val pause = lastId()
        client.sessions.refreshFactories()
        answer(summary(paused = false))
        assertEquals(PauseCall.Sending, factory.pauseCall)
        answerTo(pause, PAUSED_OK)
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a link lost during the call says so, and the summary after it tells what really happened`() {
        client.sessions.setFactoryPaused("f1", true)
        val pause = lastId()
        client.onLinkLost()
        assertEquals(PauseCall.Unknown(pausing = true), factory.pauseCall)

        client.sessions.refreshSessions()
        answerFor("session_list", NOTHING_MOVED)
        answer(summary(paused = false))
        answerTo(pause, PAUSED_OK)
        assertEquals("the late answer belongs to a call that is over", false, factory.paused)
        assertEquals(PauseCall.Unknown(pausing = true), factory.pauseCall)
    }

    @Test
    fun `a summary whose answer is lost is asked again after a minute, however busy the link is`() {
        watching()
        notice()
        val before = asked("factory_summary").size

        busyFor(seconds = 54)
        client.sessions.refreshStaleSessions()
        assertEquals("still in time", before, asked("factory_summary").size)

        busyFor(seconds = 9)
        client.sessions.refreshStaleSessions()
        assertEquals(before + 1, asked("factory_summary").size)
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a session answer that never comes does not hold the summary up`() {
        client.sessions.watchSessions(true)
        notice()
        fail("Rate limit exceeded")
        val before = asked("factory_summary").size
        client.sessions.refreshStaleSessions()
        assertEquals(before + 1, asked("factory_summary").size)
    }

    @Test
    fun `a pause whose answer is lost ends after a minute as unknown, and its late answer is ignored`() {
        watching()
        client.sessions.setFactoryPaused("f1", true)
        val pause = lastId()
        busyFor(seconds = 54)
        client.sessions.refreshStaleSessions()
        assertEquals(PauseCall.Sending, factory.pauseCall)

        busyFor(seconds = 9)
        client.sessions.refreshStaleSessions()
        assertEquals(PauseCall.Unknown(pausing = true), factory.pauseCall)
        assertEquals("factory_summary", sent.last().getString("method"))
        answer(summary(paused = false))
        answerTo(pause, PAUSED_OK)
        assertEquals(false, factory.paused)

        client.sessions.setFactoryPaused("f1", true)
        assertEquals("the button works again", "factory_set_paused", sent.last().getString("method"))
    }

    @Test
    fun `a pause or resume the silent desktop never answers is unknown, and the next summary shows what happened`() {
        watching()
        for (paused in listOf(true, false)) {
            client.sessions.setFactoryPaused("f1", paused)
            now += HelmClient.REQUEST_DEADLINE_MS
            scheduler.fire()
            assertEquals(PauseCall.Unknown(pausing = paused), factory.pauseCall)
            assertEquals("nothing is guessed", !paused, factory.paused)

            client.sessions.refreshStaleSessions()
            answerFor("factory_summary", summary(paused))
            assertEquals(paused, factory.paused)
            assertNull(factory.pauseCall)
        }
    }

    @Test
    fun `a pause answered after the desktop resumed does not write Paused over it`() {
        client.sessions.setFactoryPaused("f1", true)
        val pause = lastId()
        repeat(2) {
            notice()
            answer(summary(paused = false))
        }

        answerTo(pause, PAUSED_OK)
        assertEquals(false, factory.paused)
        assertEquals("the truth is asked for at once", "factory_summary", sent.last().getString("method"))
        answer(summary(paused = false))
        assertEquals(false, factory.paused)
        assertNull(factory.pauseCall)
    }

    @Test
    fun `a pause whose own notice comes before its answer stays under way until the summary shows it`() {
        client.sessions.setFactoryPaused("f1", true)
        val pause = lastId()
        notice()
        answerTo(pause, PAUSED_OK)
        assertEquals("never Running with a live button in between", PauseCall.Sending, factory.pauseCall)
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
        assertNull(factory.pauseCall)
    }

    @Test
    fun `an unreadable summary is asked again, and a good one then lands`() {
        watching()
        notice()
        answer(UNREADABLE)
        client.sessions.refreshStaleSessions()
        assertEquals("factory_summary", sent.last().getString("method"))
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `after three unreadable summaries in a row it stops, until a new notice`() {
        watching()
        val before = asked("factory_summary").size
        repeat(2) { round ->
            notice()
            answer(UNREADABLE)
            repeat(5) {
                val asked = asked("factory_summary").size
                client.sessions.refreshStaleSessions()
                if (asked("factory_summary").size > asked) answer(UNREADABLE)
            }
            assertEquals(before + 3 * (round + 1), asked("factory_summary").size)
        }
    }

    @Test
    fun `a pause confirmed too late, with no pass in between, asks for the state instead of writing it`() {
        watching()
        client.sessions.setFactoryPaused("f1", true)
        now += 61_000
        answer(PAUSED_OK)
        assertEquals(false, factory.paused)
        assertEquals("factory_summary", sent.last().getString("method"))

        client.sessions.refreshStaleSessions()
        assertEquals("until the summary lands", PauseCall.Sending, factory.pauseCall)
        answer(summary(paused = false))
        assertEquals(false, factory.paused)
        assertNull(factory.pauseCall)
    }

    @Test
    fun `a summary that comes too late, with no pass in between, is dropped and asked again`() {
        watching()
        notice()
        now += 61_000
        answer(summary(paused = true))
        assertEquals(false, factory.paused)

        val before = asked("factory_summary").size
        client.sessions.refreshStaleSessions()
        assertEquals(before + 1, asked("factory_summary").size)
        answer(summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a late summary cannot land before the answer of the one that replaced it`() {
        watching()
        notice()
        val old = lastId()
        now += 61_000
        client.sessions.refreshStaleSessions()
        val retry = lastId()
        assertNotEquals(old, retry)

        answerTo(old, summary(paused = true))
        assertEquals(false, factory.paused)
        answerTo(retry, summary(paused = true))
        assertEquals(true, factory.paused)
    }

    @Test
    fun `a summary is asked for while a lost session answer holds a newer session notice back`() {
        client.sessions.watchSessions(true)
        client.onInbound("""{"v":1,"t":"changes","kind":"sessions","seq":5}""".toByteArray(Charsets.UTF_8))
        notice()
        fail("Rate limit exceeded")
        val before = asked("factory_summary").size
        client.sessions.refreshStaleSessions()
        assertEquals(before + 1, asked("factory_summary").size)
    }

    /** Time passes with other traffic coming in, which keeps pushing the newest call's idle deadline on. */
    private fun busyFor(seconds: Int) = repeat(seconds / 9) {
        now += 9_000
        client.onInboundProgress()
        scheduler.fire()
    }

    /** A screen is up and its session list is fresh, so a pass asks only for what is still owed. */
    private fun watching() {
        client.sessions.watchSessions(true)
        answerFor("session_list", NOTHING_MOVED)
    }

    private fun notice() =
        client.onInbound("""{"v":1,"t":"changes","kind":"factories","seq":1}""".toByteArray(Charsets.UTF_8))

    private fun asked(method: String) = sent.filter { it.getString("method") == method }

    private fun lastId() = sent.last().getString("id")

    private fun answerTo(id: String, result: String) = reply(id, """"t":"result","result":$result""")

    private fun failTo(id: String, message: String) =
        reply(id, """"t":"error","error":{"code":-32000,"message":"$message"}""")

    private fun summary(paused: Boolean) = """[{"factoryId":"f1","name":"Toycalc","paused":$paused}]"""

    private fun answer(result: String) = answerTo(lastId(), result)

    private fun answerFor(method: String, result: String) =
        answerTo(asked(method).last().getString("id"), result)

    private fun fail(message: String) = failTo(lastId(), message)

    private fun reply(id: String, body: String) =
        client.onInbound("""{"v":1,"id":"$id",$body}""".toByteArray(Charsets.UTF_8))

    private companion object {
        const val NOTHING_MOVED = """{"epoch":"e","seq":1,"full":false,"sessions":[],"removed":[]}"""
        const val UNREADABLE = """{"oops":1}"""
        const val PAUSED_OK = """{"id":"f1","paused":true}"""
    }
}
