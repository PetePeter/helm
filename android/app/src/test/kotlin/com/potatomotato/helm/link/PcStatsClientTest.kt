package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.PcDisk
import com.potatomotato.helm.data.PcMeter
import com.potatomotato.helm.data.PcStats
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** The PC stats over a real client; only the link, the clock and the wait between reads are fakes. */
class PcStatsClientTest {
    private val sent = mutableListOf<JSONObject>()
    private var clock = 1_700_000_000_000L
    private val client = HelmClient(
        send = { bytes -> sent.add(JSONObject(String(bytes, Charsets.UTF_8))) },
        now = { clock },
        scheduler = object : ChannelScheduler {
            override fun schedule(delayMs: Long, action: () -> Unit) = Cancellable {}
        },
    )
    private val scope = CoroutineScope(Dispatchers.Unconfined + Job())
    private val turns = Channel<Unit>()
    private val pauses = mutableListOf<Long>()

    @After
    fun stop() {
        scope.coroutineContext[Job]?.cancel()
    }

    @Test
    fun `a desktop that does not list the stats is never asked for them`() {
        watch()
        assertEquals("unknown surface: only the tool list is asked", listOf("__mobile_tools__"), methods())

        answer(sent.last(), """{"tools":[{"name":"session_list"}]}""")
        nextTurn()

        assertEquals(listOf("__mobile_tools__"), methods())
        assertNull(client.pcStats.stats.value)
    }

    @Test
    fun `missing values stay missing and alerts are taken as sent`() {
        offerStats()
        watch()
        answer(
            sent.last(),
            """{"cpu":null,"ram":{"percent":90,"alert":true,"history":[null,0,61]},
               "disks":[{"name":"C:","percent":90,"alert":false},{"name":"X:","percent":91,"alert":true}]}""",
        )

        assertEquals(
            PcStats(
                cpu = null,
                ram = PcMeter(90, alert = true, history = listOf(null, 0, 61)),
                disks = listOf(PcDisk("C:", 90, alert = false), PcDisk("X:", 91, alert = true)),
            ),
            client.pcStats.stats.value,
        )
    }

    @Test
    fun `a lost link clears the values and its late answer does not bring them back`() {
        offerStats()
        watch()
        answer(sent.last(), STATS)
        nextTurn()
        val open = sent.last()

        client.onLinkLost()
        assertNull(client.pcStats.stats.value)

        answer(open, STATS)
        assertNull(client.pcStats.stats.value)
    }

    @Test
    fun `one failed read keeps the values, 45 seconds without an answer drops them`() {
        offerStats()
        watch()
        answer(sent.last(), STATS)

        nextTurn()
        fail(sent.last())
        assertNotNull(client.pcStats.stats.value)

        nextTurn()
        val asked = sent.size
        nextTurn()
        assertNull(client.pcStats.stats.value)
        assertEquals("the open read is not doubled", asked, sent.size)
    }

    @Test
    fun `reads at once, every 15 seconds, not during a transfer, and not after the screen is left`() {
        offerStats()
        var transferring = false
        val watching = watch { !transferring }
        assertEquals(1, reads())
        answer(sent.last(), STATS)

        nextTurn()
        assertEquals(2, reads())
        answer(sent.last(), STATS)

        transferring = true
        nextTurn()
        assertEquals(2, reads())

        transferring = false
        nextTurn()
        assertEquals(3, reads())
        assertEquals(setOf(15_000L), pauses.toSet())

        answer(sent.last(), STATS)
        watching.cancel()
        assertEquals("nothing is left waiting to read again", false, turns.trySend(Unit).isSuccess)
        assertEquals(3, reads())
    }

    private fun watch(mayRead: () -> Boolean = { true }): Job = scope.launch {
        client.pcStats.watch(mayRead) { ms ->
            pauses.add(ms)
            turns.receive()
        }
    }

    private fun nextTurn() {
        clock += 15_000L
        check(turns.trySend(Unit).isSuccess) { "nothing is watching" }
    }

    private fun offerStats() {
        client.workspace.refreshCapabilities()
        answer(sent.last(), """{"tools":[{"name":"__pc_stats__"}]}""")
        sent.clear()
    }

    private fun methods() = sent.map { it.getString("method") }

    private fun reads() = methods().count { it == "__pc_stats__" }

    private fun answer(call: JSONObject, result: String) =
        client.onInbound("""{"v":1,"t":"result","id":"${call.getString("id")}","result":$result}""".toByteArray())

    private fun fail(call: JSONObject) = client.onInbound(
        """{"v":1,"t":"error","id":"${call.getString("id")}","error":{"code":-32000,"message":"busy"}}""".toByteArray(),
    )

    private companion object {
        const val STATS = """{"cpu":{"percent":23,"alert":false,"history":[12]},"ram":null,"disks":[]}"""
    }
}
