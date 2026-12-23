package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.BroadcastPhase
import com.potatomotato.helm.data.BroadcastSkip
import com.potatomotato.helm.data.BroadcastAttempt
import com.potatomotato.helm.data.BroadcastState
import com.potatomotato.helm.data.BroadcastStore
import com.potatomotato.helm.data.MemoryBroadcastStore
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executor

/**
 * The notice to all root sessions (docs/broadcast.md), over the real client and a lambda link.
 * What matters most: a notice whose fate is unknown is only ever repeated under its own request id.
 */
class BroadcastClientTest {
    private val sent = mutableListOf<JSONObject>()
    private var linked = true
    private var desktop = "desk-1"
    private var onSend: () -> Unit = {}
    private val clock = VirtualClock()
    private val store = FlakyStore()
    private val queue = Lane()
    private val disk = Lane()
    private var client = freshClient()
    private val state: BroadcastState get() = client.broadcast.state.state.value

    @Test
    fun `it is offered only once a preview came back, and withdrawn with the link`() {
        assertFalse(state.offered)
        preview()
        assertTrue(state.offered)

        client.onLinkLost()

        assertFalse(state.offered)
        assertNull(state.preview)
    }

    @Test
    fun `a permission changed on a live link shows and hides it at the next ask`() {
        client.broadcast.refreshPreview()
        fail(DENIED)
        assertFalse(state.offered)
        assertTrue("closes the sheet", state.denied)

        preview()
        assertTrue(state.offered)
        assertFalse(state.denied)

        client.broadcast.refreshPreview()
        fail(DENIED)
        assertFalse(state.offered)
        assertTrue(state.denied)
    }

    @Test
    fun `a refused send stops saying so once the permission is back`() {
        compose()
        client.broadcast.submit()
        fail(DENIED)
        assertEquals(DENIED, state.error)

        preview()

        assertNull(state.error)
        assertEquals("hello", state.text)
        assertTrue(state.canSend)
    }

    @Test
    fun `a refusal is forgotten with the link it came over`() {
        compose()
        client.broadcast.submit()
        fail(DENIED)

        client.onLinkLost()

        assertNull(state.error)
        assertEquals("hello", state.text)
    }

    @Test
    fun `a refused send is still known as one after a preview failed for another reason`() {
        compose()
        client.broadcast.submit()
        fail(DENIED)
        client.broadcast.refreshPreview()
        fail(HelmClient.REQUEST_TIMED_OUT)
        client.broadcast.refreshPreview()
        ok("{}")
        assertEquals(DENIED, state.error)

        preview()

        assertNull(state.error)
        assertTrue(state.canSend)
    }

    @Test
    fun `a refused send is forgotten with the link after a preview failed for another reason`() {
        compose()
        client.broadcast.submit()
        fail(DENIED)
        client.broadcast.refreshPreview()
        fail(HelmClient.REQUEST_TIMED_OUT)

        client.onLinkLost()

        assertNull(state.error)
        assertEquals("hello", state.text)
    }

    @Test
    fun `a lost answer after an earlier refusal is not taken for one`() {
        compose()
        client.broadcast.submit()
        fail(DENIED)
        preview()
        client.broadcast.submit()
        fail(HelmClient.REQUEST_TIMED_OUT)

        preview()

        assertEquals(HelmClient.REQUEST_TIMED_OUT, state.error)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
    }

    @Test
    fun `another error outlives a permission that went and came back`() {
        compose()
        client.broadcast.submit()
        fail("Helm is shutting down")
        client.broadcast.refreshPreview()
        fail(DENIED)

        preview()

        assertEquals("Helm is shutting down", state.error)
    }

    @Test
    fun `a dead link is not a refusal`() {
        preview()
        client.broadcast.refreshPreview()
        client.onLinkLost()

        assertFalse(state.offered)
        assertFalse("the sheet stays up", state.denied)
    }

    @Test
    fun `a refusal keeps a locked notice, and a refused send counts as one`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        client.broadcast.submit()
        fail(DENIED)

        assertTrue(state.denied)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals("hello", state.text)
        client.broadcast.submit()
        assertEquals(1, ids().size)
    }

    @Test
    fun `skip reasons this app does not know are added up as other`() {
        preview(skipped = """{"frozen":2,"atPrompt":1,"fromTheFuture":3,"alsoNew":1}""")

        assertEquals(
            listOf(BroadcastSkip.Frozen to 2, BroadcastSkip.AtPrompt to 1, BroadcastSkip.Other to 4),
            state.preview!!.skipped,
        )
    }

    @Test
    fun `nothing is sent without text or without recipients`() {
        preview()
        client.broadcast.edit("  \n")
        assertFalse(state.canSend)
        client.broadcast.submit()

        preview(recipients = "[]")
        client.broadcast.edit("hello")
        assertFalse(state.canSend)
        client.broadcast.submit()

        assertTrue(sends().isEmpty())
    }

    @Test
    fun `a second tap while sending does not send again`() {
        compose()
        client.broadcast.submit()
        client.broadcast.submit()

        assertEquals(1, sends().size)
        assertEquals("hello", sends().single().getString("text"))
        assertTrue(Regex("[\\w-]{8,100}").matches(sends().single().getString("requestId")))
    }

    @Test
    fun `sessions still sending are followed up with the same id until they settle`() {
        compose()
        client.broadcast.submit()
        ok(result(queued = """[{"sessionId":"a","name":"A","reason":"sending"}]"""))
        assertEquals(BroadcastPhase.Sending, state.phase)

        clock.advance(BroadcastClient.FOLLOW_UP_MS)
        ok(result(sent = NAME_A))

        assertEquals(BroadcastPhase.Finished, state.phase)
        assertEquals(listOf("A"), state.result!!.sent)
        assertEquals(1, sends().map { it.getString("requestId") }.toSet().size)
        assertEquals(2, sends().size)
        clock.advance(BroadcastClient.SUBMIT_LIMIT_MS)
        assertEquals("nothing left to ask", 2, sends().size)
    }

    @Test
    fun `the follow-up gives up at its limit and a retry keeps the id`() {
        compose()
        client.broadcast.submit()
        val sending = result(queued = """[{"sessionId":"a","name":"A","reason":"sending"}]""")
        ok(sending)
        while (state.phase == BroadcastPhase.Sending) {
            clock.advance(BroadcastClient.FOLLOW_UP_MS)
            ok(sending)
            assertTrue("must stop asking", clock.now <= START + BroadcastClient.SUBMIT_LIMIT_MS + BroadcastClient.FOLLOW_UP_MS)
        }
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(1, state.result!!.stillSending)

        client.broadcast.submit()

        assertEquals(1, sends().map { it.getString("requestId") }.toSet().size)
    }

    @Test
    fun `a lost answer locks the text and the retry repeats id and text`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        assertEquals(BroadcastPhase.Unanswered, state.phase)

        client.broadcast.edit("changed")
        assertEquals("hello", state.text)
        client.broadcast.submit()

        val (first, second) = sends()
        assertEquals(first.toMap(), second.toMap())
    }

    @Test
    fun `an answer that never comes is a lost answer`() {
        compose()
        client.broadcast.submit()
        clock.advance(HelmClient.REQUEST_DEADLINE_MS)

        assertEquals(BroadcastPhase.Unanswered, state.phase)
    }

    @Test
    fun `an answer this app cannot read is a lost answer`() {
        compose()
        client.broadcast.submit()
        ok("""{"nope":true}""")

        assertEquals(BroadcastPhase.Unanswered, state.phase)
    }

    @Test
    fun `an error or dead link on a retry does not unlock a notice that may have arrived`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        linked = false
        client.broadcast.submit()
        assertEquals(BroadcastPhase.Unanswered, state.phase)

        linked = true
        client.broadcast.submit()
        fail("Rate limited")

        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals("Rate limited", state.error)
    }

    @Test
    fun `a refused first send keeps the text open, and its id until the text changes`() {
        compose()
        client.broadcast.submit()
        fail("Rate limited")
        assertEquals(BroadcastPhase.Edit, state.phase)
        assertEquals("hello", state.text)
        client.broadcast.submit()
        fail("Rate limited")
        client.broadcast.edit("hello again")
        client.broadcast.submit()

        val ids = sends().map { it.getString("requestId") }
        assertEquals(ids[0], ids[1])
        assertNotEquals(ids[1], ids[2])
    }

    @Test
    fun `when every session failed the text opens again under a new id`() {
        compose()
        client.broadcast.submit()
        ok(result(failed = """[{"sessionId":"a","name":"A","error":"gone"}]"""))
        assertEquals(BroadcastPhase.Edit, state.phase)
        assertEquals("gone", state.result!!.failed.single().error)
        assertEquals("hello", state.text)
        answerPreview()

        client.broadcast.submit()

        assertNotEquals(sends()[0].getString("requestId"), sends()[1].getString("requestId"))
    }

    @Test
    fun `a partly failed notice is finished and cannot be sent again`() {
        compose()
        client.broadcast.submit()
        ok(result(sent = NAME_A, failed = """[{"sessionId":"b","name":"B","error":"gone"}]"""))
        assertEquals(BroadcastPhase.Finished, state.phase)

        client.broadcast.submit()

        assertEquals(1, sends().size)
    }

    @Test
    fun `a locked notice is never repeated to another desktop`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        desktop = "desk-2"

        client.broadcast.submit()

        assertEquals(1, sends().size)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(BroadcastClient.OTHER_DESKTOP, state.error)
    }

    @Test
    fun `a dropped notice ignores its late answer`() {
        compose()
        client.broadcast.submit()
        val late = sent.last().getString("id")
        client.broadcast.drop()
        client.onInbound("""{"v":1,"t":"result","id":"$late","result":${result(sent = NAME_A)}}""".toByteArray())

        assertEquals("", state.text)
        assertEquals(BroadcastPhase.Edit, state.phase)
        assertNull(state.result)
    }

    @Test
    fun `an app killed before the answer comes back locked and repeats the same notice`() {
        compose()
        var storedWhenSent: String? = null
        onSend = { storedWhenSent = store.load()?.requestId }
        client.broadcast.submit()
        assertEquals("stored before it goes out", ids().single(), storedWhenSent)

        client = freshClient()

        assertEquals(BroadcastPhase.Unanswered, state.phase)
        client.broadcast.edit("changed")
        client.broadcast.submit()
        val (first, second) = sends()
        assertEquals(first.toMap(), second.toMap())
    }

    @Test
    fun `an app killed while sessions are still sending comes back locked to its desktop`() {
        compose()
        client.broadcast.submit()
        ok(SENDING)
        desktop = "desk-2"

        client = freshClient()
        client.broadcast.submit()

        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(BroadcastClient.OTHER_DESKTOP, state.error)
        assertEquals(1, sends().size)
    }

    @Test
    fun `a settled, dropped or refused notice does not come back after a restart`() {
        val endings = listOf<() -> Unit>(
            { ok(result(sent = NAME_A)) },
            { ok(result(failed = """[{"sessionId":"a","name":"A","error":"gone"}]""")) },
            { fail("Rate limited") },
            { client.broadcast.drop() },
        )
        for ((index, end) in endings.withIndex()) {
            client = freshClient()
            compose()
            client.broadcast.submit()
            assertEquals(BroadcastPhase.Sending, state.phase)
            end()
            client = freshClient()
            assertEquals("ending $index", BroadcastPhase.Edit, state.phase)
            assertEquals("ending $index", "", state.text)
        }
    }

    @Test
    fun `other traffic cannot keep a lost follow-up sending past the limit`() {
        compose()
        client.broadcast.submit()
        ok(SENDING)
        repeat(59) { tickWithTraffic() }
        assertEquals(BroadcastPhase.Sending, state.phase)

        tickWithTraffic()

        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(1, ids().size)
    }

    @Test
    fun `an answer just before the limit starts no send after it`() {
        compose()
        client.broadcast.submit()
        repeat(59) { tickWithTraffic() }
        ok(SENDING)
        repeat(10) { tickWithTraffic() }

        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(1, sends().size)
    }

    @Test
    fun `an answer after the limit updates the result but never sends`() {
        compose()
        client.broadcast.submit()
        repeat(61) { tickWithTraffic() }
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        ok(SENDING)
        repeat(10) { tickWithTraffic() }

        assertEquals(1, state.result!!.stillSending)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(1, sends().size)
    }

    @Test
    fun `a final answer after the limit finishes the notice`() {
        compose()
        client.broadcast.submit()
        repeat(61) { tickWithTraffic() }
        ok(result(sent = NAME_A))

        assertEquals(BroadcastPhase.Finished, state.phase)
        assertNull(store.load())
    }

    @Test
    fun `a retry has its own limit and ignores what the last try left behind`() {
        compose()
        client.broadcast.submit()
        val firstCall = sent.last().getString("id")
        repeat(61) { tickWithTraffic() }
        client.broadcast.submit()
        answer(firstCall, SENDING)
        repeat(59) { tickWithTraffic() }

        assertEquals("the old answer started no follow-up", 2, sends().size)
        assertEquals(BroadcastPhase.Sending, state.phase)
        tickWithTraffic()
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        assertEquals(1, ids().size)
    }

    @Test
    fun `a slow disk holds up the send but neither the screen nor the limit`() {
        compose()
        disk.held = true
        client.broadcast.submit()
        assertEquals(BroadcastPhase.Sending, state.phase)
        assertTrue("not stored, so not sent", sends().isEmpty())

        clock.advance(BroadcastClient.SUBMIT_LIMIT_MS)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
        disk.release()

        assertTrue("its time was up", sends().isEmpty())
    }

    @Test
    fun `a notice that cannot be stored is not sent, and can be tried again`() {
        for (failure in listOf<() -> Boolean>({ false }, { throw IllegalStateException("disk") })) {
            compose()
            sent.clear()
            store.write = failure
            client.broadcast.submit()

            assertTrue(sends().isEmpty())
            assertEquals(BroadcastPhase.Edit, state.phase)
            assertEquals(BroadcastClient.NOT_STORED, state.error)
            assertEquals("hello", state.text)
            assertTrue(state.canSend)
            val refused = store.asked.filterNotNull().last()

            store.write = { true }
            client.broadcast.submit()
            assertEquals("the retry keeps the refused id", refused.requestId, sends().single().getString("requestId"))
            assertNull(state.error)

            client = freshClient()
            assertEquals("stored this time", BroadcastPhase.Unanswered, state.phase)
            client.broadcast.submit()
            assertEquals(1, ids().size)
            client.broadcast.drop()
        }
    }

    @Test
    fun `a dropped notice the disk would not clear is cleared by the next drop`() {
        for (failure in listOf<() -> Boolean>({ false }, { throw IllegalStateException("disk") })) {
            compose()
            client.broadcast.submit()
            store.write = failure
            client.broadcast.drop()
            assertEquals(BroadcastPhase.Edit, state.phase)
            assertEquals("hello", store.load()?.text)

            store.write = { true }
            client.broadcast.drop()

            assertNull(store.load())
        }
    }

    @Test
    fun `a notice the disk would not clear is replaced by the next one`() {
        compose()
        client.broadcast.submit()
        store.write = { false }
        client.broadcast.drop()
        store.write = { true }
        compose()
        client.broadcast.submit()

        assertEquals(sends().last().getString("requestId"), store.load()?.requestId)
        assertEquals(2, ids().size)
        ok(result(sent = NAME_A))
        assertNull(store.load())
    }

    @Test
    fun `a late clear leaves the newer notice on the disk, and it is still cleared at its end`() {
        compose()
        client.broadcast.submit()
        disk.held = true
        client.broadcast.drop()
        compose()
        client.broadcast.submit()
        disk.release()

        assertEquals(2, ids().size)
        assertEquals(sends().last().getString("requestId"), store.load()?.requestId)
        ok(result(sent = NAME_A))
        assertNull(store.load())
    }

    @Test
    fun `a retry of a stored notice needs no room on the disk`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        store.write = { false }

        client.broadcast.submit()

        assertEquals(2, sends().size)
        assertEquals(1, ids().size)
    }

    @Test
    fun `a notice dropped while it is being stored is never sent and does not come back`() {
        compose()
        disk.held = true
        client.broadcast.submit()
        client.broadcast.drop()
        disk.release()

        assertTrue(sends().isEmpty())
        assertNull(store.load())
        assertEquals(BroadcastPhase.Edit, state.phase)
    }

    @Test
    fun `a follow-up overtaken by the limit is not sent`() {
        compose()
        client.broadcast.submit()
        ok(SENDING)
        queue.held = true
        clock.advance(BroadcastClient.FOLLOW_UP_MS)
        clock.advance(BroadcastClient.SUBMIT_LIMIT_MS)
        queue.release()

        assertEquals(1, sends().size)
        assertEquals(BroadcastPhase.Unanswered, state.phase)
    }

    @Test
    fun `a retry is not ended by the last try's failure, whichever comes first`() {
        for (retryFirst in listOf(true, false)) {
            client.broadcast.drop()
            compose()
            client.broadcast.submit()
            val firstCall = sent.last().getString("id")
            repeat(61) { tickWithTraffic() }
            assertEquals(BroadcastPhase.Unanswered, state.phase)
            sent.clear()

            queue.held = true
            if (retryFirst) client.broadcast.submit()
            answerError(firstCall, "Rate limited")
            if (!retryFirst) client.broadcast.submit()
            queue.release()

            assertEquals("retry first: $retryFirst", BroadcastPhase.Sending, state.phase)
            assertEquals(1, sends().size)
            ok(result(sent = NAME_A))
            assertEquals(BroadcastPhase.Finished, state.phase)
        }
    }

    @Test
    fun `back on its own desktop a lost notice repeats its id, after another desktop was refused it`() {
        compose()
        client.broadcast.submit()
        client.onLinkLost()
        desktop = "desk-2"
        preview()
        client.broadcast.submit()
        assertEquals(BroadcastClient.OTHER_DESKTOP, state.error)
        client.onLinkLost()
        desktop = "desk-1"
        preview()

        client.broadcast.submit()
        ok(result(sent = NAME_A))

        val (first, second) = sends()
        assertEquals(first.toMap(), second.toMap())
        assertEquals(2, sends().size)
        assertEquals(BroadcastPhase.Finished, state.phase)
        assertNull(state.error)
    }

    @Test
    fun `a notice that finished behind a closed sheet shows its result when it is opened again`() {
        compose()
        client.broadcast.submit()
        ok(result(sent = NAME_A))
        preview()

        assertEquals(BroadcastPhase.Finished, state.phase)
        assertEquals("hello", state.text)
        assertEquals(listOf("A"), state.result!!.sent)
        client.broadcast.submit()
        assertEquals(1, sends().size)
    }

    @Test
    fun `a notice nobody was left to receive says so, also beside a new list of sessions`() {
        compose()
        client.broadcast.submit()
        ok(result())
        answerPreview()
        preview()

        assertTrue(state.result!!.nobodyLeft)
        assertEquals(2, state.preview!!.recipients.size)
        assertTrue(state.canSend)
        client.broadcast.submit()
        assertEquals("nobody had it, so it is a new notice", 2, ids().size)
    }

    @Test
    fun `failures speak for themselves`() {
        compose()
        client.broadcast.submit()
        ok(result(failed = """[{"sessionId":"a","name":"A","error":"gone"}]"""))

        assertFalse(state.result!!.nobodyLeft)
    }

    /** What a killed app leaves behind is the store alone. */
    private fun freshClient() = HelmClient(
        send = { bytes ->
            linked.also {
                if (it) {
                    onSend()
                    sent.add(JSONObject(String(bytes, Charsets.UTF_8)))
                }
            }
        },
        now = { clock.now },
        scheduler = clock,
        broadcastQueue = queue,
        broadcastDisk = disk,
        monotonicNow = { clock.now },
    ).apply {
        linkedDesktop = { desktop }
        broadcast.useStore(store)
    }

    /** One second in which the link carries something, though never this notice's answer. */
    private fun tickWithTraffic() {
        client.onInboundProgress()
        clock.advance(1_000)
    }

    private fun ids(): Set<String> = sends().map { it.getString("requestId") }.toSet()

    private fun compose() {
        preview()
        client.broadcast.edit("hello")
    }

    private fun preview(recipients: String = RECIPIENTS, skipped: String = "{}") {
        client.broadcast.refreshPreview()
        answerPreview(recipients, skipped)
    }

    private fun answerPreview(recipients: String = RECIPIENTS, skipped: String = "{}") {
        assertEquals("__broadcast_preview__", sent.last().getString("method"))
        ok("""{"recipients":$recipients,"skipped":$skipped,"skippedTotal":0}""")
    }

    private fun sends(): List<JSONObject> =
        sent.filter { it.getString("method") == "__broadcast_send__" }.map { it.getJSONObject("params") }

    private fun result(sent: String = "[]", queued: String = "[]", failed: String = "[]") =
        """{"requestId":"r","sent":$sent,"queued":$queued,"failed":$failed,"skipped":{},"skippedTotal":0}"""

    private fun ok(result: String) = answer(sent.last().getString("id"), result)

    private fun answer(callId: String, result: String) =
        client.onInbound("""{"v":1,"t":"result","id":"$callId","result":$result}""".toByteArray())

    private fun fail(message: String) = answerError(sent.last().getString("id"), message)

    private fun answerError(callId: String, message: String) =
        client.onInbound(
            """{"v":1,"t":"error","id":"$callId","error":{"code":-32000,"message":"$message"}}""".toByteArray(),
        )

    /** The memory store, with a disk that can refuse. */
    private class FlakyStore(private val inner: BroadcastStore = MemoryBroadcastStore()) : BroadcastStore by inner {
        var write: () -> Boolean = { true }
        val asked = mutableListOf<BroadcastAttempt?>()

        override fun save(attempt: BroadcastAttempt?): Boolean {
            asked.add(attempt)
            return write() && inner.save(attempt)
        }
    }

    /** A serial executor: a task never starts inside another, and [held] keeps them waiting. */
    private class Lane : Executor {
        var held = false
        private var running = false
        private val tasks = ArrayDeque<Runnable>()

        override fun execute(task: Runnable) {
            tasks.addLast(task)
            drain()
        }

        fun release() {
            held = false
            drain()
        }

        private fun drain() {
            if (running) return
            running = true
            while (!held) (tasks.removeFirstOrNull() ?: break).run()
            running = false
        }
    }

    /** Runs what is due, in order, as time is moved on. */
    private class VirtualClock : ChannelScheduler {
        var now = START
            private set
        private val tasks = mutableListOf<Pair<Long, () -> Unit>>()

        override fun schedule(delayMs: Long, action: () -> Unit): Cancellable {
            val task = (now + delayMs) to action
            tasks.add(task)
            return Cancellable { tasks.remove(task) }
        }

        fun advance(ms: Long) {
            now += ms
            while (true) {
                val due = tasks.filter { it.first <= now }.minByOrNull { it.first } ?: return
                tasks.remove(due)
                due.second()
            }
        }
    }

    private companion object {
        const val DENIED = "Tool not permitted"
        const val SENDING =
            """{"requestId":"r","sent":[],"queued":[{"sessionId":"a","name":"A","reason":"sending"}],"failed":[]}"""
        const val START = 1_700_000_000_000L
        const val NAME_A = """[{"sessionId":"a","name":"A"}]"""
        const val RECIPIENTS = """[{"sessionId":"a","name":"A","kind":"factoryManager"},{"sessionId":"b","name":"B","kind":"individual"}]"""
    }
}
