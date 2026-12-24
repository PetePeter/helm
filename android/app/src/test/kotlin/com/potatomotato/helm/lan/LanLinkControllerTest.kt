package com.potatomotato.helm.lan

import com.potatomotato.helm.ble.HelmLink
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.ble.RANK_BLE
import com.potatomotato.helm.ble.RANK_LAN
import com.potatomotato.helm.data.LanAddressStore
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * LanLinkController — WHEN the phone dials, and what owns the link afterwards.
 *
 * The pump runs inline here rather than on a thread, so a test observes the
 * whole life of a link deterministically.
 */
class LanLinkControllerTest {

    @After
    fun tearDown() = HelmLink.detach()

    /** The redial curve never arms in a test that is not about the redial curve. */
    private val never: (Long, () -> Unit) -> Unit = { _, _ -> }

    /** Steps the redial schedule by hand. */
    private class ManualSchedule : (Long, () -> Unit) -> Unit {
        val delays = mutableListOf<Long>()
        val actions = mutableListOf<() -> Unit>()
        override fun invoke(delayMs: Long, action: () -> Unit) {
            delays += delayMs
            actions += action
        }
        fun runNext() = actions.removeAt(0)()
    }

    private class MemoryAddresses(private val byMachine: MutableMap<String, List<String>>) :
        LanAddressStore {
        override fun save(machineId: String, addresses: List<String>) {
            byMachine[machineId] = addresses
        }
        override fun load(machineId: String) = byMachine[machineId] ?: emptyList()
        override fun forget(machineId: String) { byMachine.remove(machineId) }
    }

    private open class FakeConnection(incoming: ByteArray = ByteArray(0)) : LanLinkSession.Connection {
        override val input: InputStream = ByteArrayInputStream(incoming)
        override val output: OutputStream = ByteArrayOutputStream()
        var closed = false
        override fun close() { closed = true }
    }

    private class FakeDialer(private val reachable: Map<String, FakeConnection>) :
        LanLinkSession.Dialer {
        val attempts = mutableListOf<String>()
        override fun dial(host: String, port: Int): LanLinkSession.Connection {
            attempts += "$host:$port"
            return reachable["$host:$port"] ?: throw IOException("unreachable")
        }
    }

    /** `pump` deferred, so a test can inspect the link while it is still up. */
    private class DeferredPump : (() -> Unit) -> Unit {
        var body: (() -> Unit)? = null
        override fun invoke(p1: () -> Unit) { body = p1 }
        fun run() { body?.invoke() }
    }

    /** Every pump body kept, so overlapping links can end in order. */
    private class PumpQueue : (() -> Unit) -> Unit {
        val bodies = mutableListOf<() -> Unit>()
        override fun invoke(p1: () -> Unit) { bodies += p1 }
    }

    @Test
    fun `pairing by address dials that address with no stored desktop and carries the link`() {
        val dialer = FakeDialer(mapOf("10.98.1.140:47476" to FakeConnection()))
        val controller = LanLinkController(MemoryAddresses(mutableMapOf()), dialer, DeferredPump(), schedule = never)

        assertTrue(controller.pairAt("10.98.1.140:47476"))

        assertEquals(listOf("10.98.1.140:47476"), dialer.attempts)
        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `pairing by address replaces a live LAN link to another desktop`() {
        val mac = FakeConnection()
        val dialer = FakeDialer(mapOf("10.98.1.21:47475" to mac, "10.98.1.140:47476" to FakeConnection()))
        val controller = LanLinkController(
            MemoryAddresses(mutableMapOf("mac" to listOf("10.98.1.21:47475"))), dialer, DeferredPump(), schedule = never,
        )
        controller.tryConnect("mac")

        assertTrue(controller.pairAt("10.98.1.140:47476"))

        assertTrue(mac.closed)
        assertEquals("10.98.1.140:47476", dialer.attempts.last())
    }

    @Test
    fun `only the link the user asked to pair on counts as a pairing, until it is done`() {
        val dialer = FakeDialer(mapOf("10.98.1.21:47475" to FakeConnection(), "10.98.1.140:47476" to FakeConnection()))
        val controller = LanLinkController(
            MemoryAddresses(mutableMapOf("mac" to listOf("10.98.1.21:47475"))), dialer, DeferredPump(), schedule = never,
        )
        val seenOnLink = mutableListOf<Boolean>()
        HelmLink.onLinkChanged = { _, state -> if (state == LinkState.Linked) seenOnLink += controller.pairing }
        try {
            controller.pairAt("10.98.1.140:47476")
            controller.pairingDone("desk")
            assertFalse(controller.pairing)

            controller.pairAt("10.98.1.140:47476")
            controller.switchTo("mac")
        } finally {
            HelmLink.onLinkChanged = null
        }

        assertEquals("a stored key may only be passed over on the pairing links", listOf(true, true, false), seenOnLink)
    }

    @Test
    fun `a pairing that comes to nothing leads back to the old desktop, and is not interrupted before`() {
        val schedule = ManualSchedule()
        val pumps = PumpQueue()
        val stranger = FakeConnection()
        val mac = "10.98.1.21:47475"
        val dialer = FakeDialer(mapOf(mac to FakeConnection(), "10.98.1.140:47476" to stranger))
        val controller = LanLinkController(
            MemoryAddresses(mutableMapOf("mac" to listOf(mac))), dialer, pumps, schedule = schedule, runWrite = { it() },
        )
        controller.tryConnect("mac")

        controller.pairAt("10.98.1.140:47476")
        assertFalse("a search finds the line taken", controller.tryConnect("mac"))
        schedule.runNext()
        assertFalse(stranger.closed)
        assertEquals(listOf(mac, "10.98.1.140:47476"), dialer.attempts)

        // Refused on the phone: the desktop does not know, so the phone has to hang up.
        controller.pairingFailed()
        assertTrue(stranger.closed)
        pumps.bodies.last()()
        schedule.runNext()
        assertEquals(listOf(mac, "10.98.1.140:47476", mac), dialer.attempts)

        controller.pairAt("10.98.1.99:47476")
        schedule.runNext()
        assertEquals("nobody at the address", listOf("10.98.1.99:47476", mac), dialer.attempts.takeLast(2))
    }

    @Test
    fun `the search that starts when the old link is closed does not take the line from the user's choice`() {
        val (mac, desk, stranger) = listOf("10.98.1.21:47475", "10.98.1.30:47475", "10.98.1.140:47476")
        val known = mapOf("mac" to listOf(mac), "desk" to listOf(desk), "off" to listOf("10.98.1.99:47475"))
        fun dialsAfter(choice: (LanLinkController) -> Unit): Pair<List<String>, ManualSchedule> {
            lateinit var controller: LanLinkController
            var closing = true
            val live = object : FakeConnection() {
                override fun close() {
                    super.close()
                    if (closing) { closing = false; controller.resume(listOf("mac", "desk")) }
                }
            }
            val macLinks = ArrayDeque(listOf(live, FakeConnection(), FakeConnection()))
            val dials = mutableListOf<String>()
            val dialer = LanLinkSession.Dialer { host, port ->
                dials += "$host:$port"
                when (dials.last()) {
                    mac -> macLinks.removeFirst()
                    desk, stranger -> FakeConnection()
                    else -> throw IOException("unreachable")
                }
            }
            val schedule = ManualSchedule()
            controller = LanLinkController(MemoryAddresses(known.toMutableMap()), dialer, PumpQueue(), schedule = schedule)
            controller.tryConnect("mac")
            choice(controller)
            return dials to schedule
        }

        assertEquals(listOf(mac, stranger), dialsAfter { assertTrue(it.pairAt(stranger)) }.first)
        assertEquals(listOf(mac, desk), dialsAfter { assertTrue(it.switchTo("desk")) }.first)

        // Nobody answered: the search that was turned away goes on.
        val (afterPairing, pairingRetry) = dialsAfter { assertFalse(it.pairAt("10.98.1.99:47476")) }
        pairingRetry.runNext()
        assertEquals(listOf(mac, "10.98.1.99:47476", mac), afterPairing)
        val (afterSwitch, switchRetry) = dialsAfter { assertFalse(it.switchTo("off")) }
        switchRetry.runNext()
        assertEquals(listOf(mac, "10.98.1.99:47475", "10.98.1.99:47475"), afterSwitch)
    }

    @Test
    fun `after a pairing that worked a redial is for the new desktop`() {
        val schedule = ManualSchedule()
        val pumps = PumpQueue()
        val dialer = FakeDialer(
            mapOf("10.98.1.21:47475" to FakeConnection(), "10.98.1.140:47476" to FakeConnection(), "10.98.1.140:47475" to FakeConnection()),
        )
        val known = MemoryAddresses(mutableMapOf("mac" to listOf("10.98.1.21:47475"), "new" to listOf("10.98.1.140:47475")))
        val controller = LanLinkController(known, dialer, pumps, schedule = schedule, runWrite = { it() })
        controller.tryConnect("mac")
        controller.pairAt("10.98.1.140:47476")
        controller.pairingDone("new")

        pumps.bodies.last()()
        schedule.runNext()

        assertEquals("10.98.1.140:47475", dialer.attempts.last())
    }

    @Test
    fun `while a Bluetooth pairing needs the line no known desktop is dialled, and afterwards it is`() {
        val mac = "10.98.1.21:47475"
        var mayDial = true
        var startsDuringDial = true
        val late = FakeConnection()
        val attempts = mutableListOf<String>()
        val dialer = LanLinkSession.Dialer { host, port ->
            attempts += "$host:$port"
            // The user starts the pairing while this dial is on its way.
            if (startsDuringDial) { startsDuringDial = false; mayDial = false; late } else FakeConnection()
        }
        val schedule = ManualSchedule()
        val controller = LanLinkController(
            MemoryAddresses(mutableMapOf("mac" to listOf(mac))), dialer, DeferredPump(), schedule = schedule, allowDial = { mayDial },
        )
        HelmLink.attach(RANK_BLE) {}

        assertFalse(controller.tryConnect("mac"))
        assertTrue("the late socket is not kept", late.closed)
        schedule.runNext()
        controller.resume(listOf("mac"))
        assertEquals(1, attempts.size)
        assertEquals("the line stays with Bluetooth", RANK_BLE, HelmLink.holderRank)

        mayDial = true
        controller.resume(listOf("mac"))
        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `pairing by an unreachable address fails without scheduling a redial`() {
        val schedule = ManualSchedule()
        val controller = LanLinkController(MemoryAddresses(mutableMapOf()), FakeDialer(emptyMap()), DeferredPump(), schedule = schedule)

        assertFalse(controller.pairAt("10.98.1.140:47476"))

        assertTrue(schedule.delays.isEmpty())
    }

    @Test
    fun `does not dial when no address has ever been pushed`() {
        val dialer = FakeDialer(emptyMap())
        LanLinkController(MemoryAddresses(mutableMapOf()), dialer, DeferredPump(), schedule = never).tryConnect("desk")

        assertTrue(dialer.attempts.isEmpty())
    }

    @Test
    fun `does not dial when the desktop said to stop`() {
        // An empty pushed list is the desktop turning LAN off.
        val dialer = FakeDialer(emptyMap())
        val store = MemoryAddresses(mutableMapOf("desk" to emptyList()))

        LanLinkController(store, dialer, DeferredPump(), schedule = never).tryConnect("desk")

        assertTrue(dialer.attempts.isEmpty())
    }

    @Test
    fun `a LAN link takes the link from Bluetooth once it is open`() {
        val ble = mutableListOf<ByteArray>()
        HelmLink.attach(RANK_BLE) { ble += it }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))

        LanLinkController(store, dialer, DeferredPump(), schedule = never).tryConnect("desk")

        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `an unreachable desktop leaves Bluetooth holding the link`() {
        // The ordinary case away from home. It must cost the existing link
        // nothing at all.
        HelmLink.attach(RANK_BLE) { }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))

        LanLinkController(store, FakeDialer(emptyMap()), DeferredPump()).tryConnect("desk")

        assertEquals(RANK_BLE, HelmLink.holderRank)
    }

    @Test
    fun `Bluetooth gets the link back when the LAN link ends`() {
        HelmLink.attach(RANK_BLE) { }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val connection = FakeConnection()
        val pump = DeferredPump()
        LanLinkController(store, FakeDialer(mapOf("192.168.1.20:47475" to connection)), pump, schedule = never)
            .tryConnect("desk")
        assertEquals(RANK_LAN, HelmLink.holderRank)

        // The stream ends, exactly as a dropped wifi connection would end it.
        pump.run()

        assertEquals(RANK_BLE, HelmLink.holderRank)
        assertTrue(connection.closed)
    }

    @Test
    fun `does not dial again while a LAN link is already up`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = never)

        controller.tryConnect("desk")
        controller.tryConnect("desk")

        assertEquals(1, dialer.attempts.size)
    }

    @Test
    fun `a trigger arriving while a dial is in flight makes no second attempt`() {
        // The address push and the link-up collector can both fire while the
        // first dial is still blocking. On hardware that second socket raced
        // the first for the rank, and the loser's teardown killed the winner.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        lateinit var controller: LanLinkController
        val dialer = object : LanLinkSession.Dialer {
            val attempts = mutableListOf<String>()
            var reentered = false
            override fun dial(host: String, port: Int): LanLinkSession.Connection {
                attempts += "$host:$port"
                if (!reentered) {
                    reentered = true
                    controller.tryConnect("desk")
                }
                return FakeConnection()
            }
        }
        controller = LanLinkController(store, dialer, PumpQueue(), schedule = never)

        controller.tryConnect("desk")

        assertEquals(1, dialer.attempts.size)
    }

    @Test
    fun `a dead session unwinding late does not release a fresher link's rank`() {
        // The socket dies, the next Bluetooth link-up dials again, and only
        // THEN does the old pump's teardown run. Releasing the rank then would
        // detach the fresh link, whose next write fails — the flap seen on hw.
        HelmLink.attach(RANK_BLE) { }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        lateinit var controller: LanLinkController
        var firstClose = true
        val first = object : FakeConnection() {
            override fun close() {
                super.close()
                if (firstClose) {
                    firstClose = false
                    // Fires inside pump(), after the connection is dead but
                    // before the controller's teardown has run.
                    controller.tryConnect("desk")
                }
            }
        }
        val attempts = mutableListOf<String>()
        val dialer = LanLinkSession.Dialer { host, port ->
            attempts += "$host:$port"
            if (attempts.size == 1) first else FakeConnection()
        }
        val pump = PumpQueue()
        controller = LanLinkController(store, dialer, pump, schedule = never)
        controller.tryConnect("desk")
        assertEquals(RANK_LAN, HelmLink.holderRank)

        // The old link's pump unwinds — AFTER the fresh dial already took over.
        pump.bodies[0]()

        assertEquals(2, attempts.size)
        assertEquals(RANK_LAN, HelmLink.holderRank)

        // The fresh link still tears down cleanly when its own turn comes.
        pump.bodies[1]()
        assertEquals(RANK_BLE, HelmLink.holderRank)
    }

    @Test
    fun `stopping drops the LAN link and hands back to Bluetooth`() {
        HelmLink.attach(RANK_BLE) { }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val connection = FakeConnection()
        val controller =
            LanLinkController(store, FakeDialer(mapOf("192.168.1.20:47475" to connection)), DeferredPump(), schedule = never)
        controller.tryConnect("desk")

        controller.stop()

        assertFalse(controller.connected)
        assertEquals(RANK_BLE, HelmLink.holderRank)
        assertTrue(connection.closed)
    }

    @Test
    fun `a LAN write is carried off the caller's thread`() {
        // Found on hardware: Android forbids network I/O on the main thread,
        // and the app's first call (session_list, right after Linked) arrives
        // there. The BLE transport absorbs any caller by queueing; LAN must do
        // the same or every upgrade dies with NetworkOnMainThreadException.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val connection = FakeConnection()
        val pump = DeferredPump()
        val writes = DeferredPump()
        val controller = LanLinkController(
            store,
            FakeDialer(mapOf("192.168.1.20:47475" to connection)),
            pump,
            runWrite = writes,
            schedule = never,
        )
        controller.tryConnect("desk")

        assertTrue(HelmLink.send(byteArrayOf(11)))
        assertTrue(
            "the socket must not be touched on the caller's thread",
            (connection.output as ByteArrayOutputStream).size() == 0,
        )

        writes.run()

        assertEquals(1, (connection.output as ByteArrayOutputStream).size())
    }

    @Test
    fun `a dropped LAN link with no other transport is redialled on a backoff`() {
        // The VPN case: the socket was the ONLY path, so nothing else will ever
        // re-trigger the dial. The controller must come back on its own.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val reachable = mutableMapOf("192.168.1.20:47475" to FakeConnection())
        val dialer = FakeDialer(reachable)
        val pump = DeferredPump()
        val schedule = ManualSchedule()
        LanLinkController(store, dialer, pump, schedule = schedule).tryConnect("desk")
        assertEquals(1, dialer.attempts.size)

        // The VPN path dies; the desktop is now unreachable.
        pump.run()
        reachable.clear()

        assertEquals(listOf(15_000L), schedule.delays)
        schedule.runNext()
        assertEquals(2, dialer.attempts.size)

        schedule.runNext()
        assertEquals(3, dialer.attempts.size)
        // 15s, 30s, then capped at 60s.
        assertEquals(listOf(15_000L, 30_000L, 60_000L), schedule.delays)
    }

    @Test
    fun `a failed first dial is retried when there are addresses to dial`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()

        LanLinkController(store, dialer, DeferredPump(), schedule = schedule).tryConnect("desk")

        assertEquals(listOf(15_000L), schedule.delays)
    }

    @Test
    fun `the redial loop dials while Bluetooth carries the link`() {
        // Found on hardware: the one Bluetooth-triggered dial often ran before
        // wifi was up, and a loop that postponed while Bluetooth held the link
        // left the phone on Bluetooth for hours at home.
        HelmLink.attach(RANK_BLE) { }
        HelmLink.publishState(RANK_BLE, com.potatomotato.helm.ble.LinkState.Linked)
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()
        val logs = mutableListOf<String>()
        LanLinkController(store, dialer, DeferredPump(), schedule = schedule, log = { logs += it })
            .tryConnect("desk")
        assertEquals(1, dialer.attempts.size)

        schedule.runNext()

        assertEquals(2, dialer.attempts.size)
        assertTrue(logs.any { it.contains("retry: dialing while BLE-owned") })
    }

    @Test
    fun `the redial loop does not dial while LAN owns the link`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val reachable = mutableMapOf<String, FakeConnection>()
        val dialer = FakeDialer(reachable)
        val schedule = ManualSchedule()
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = schedule)
        controller.tryConnect("desk")
        // Something else (a network change, an address push) got LAN up first.
        reachable["192.168.1.20:47475"] = FakeConnection()
        controller.tryConnect("desk")
        assertEquals(RANK_LAN, HelmLink.holderRank)
        val before = dialer.attempts.size

        schedule.runNext()

        assertEquals(before, dialer.attempts.size)
    }

    @Test
    fun `no redial is scheduled when the phone is not searching`() {
        // Linked over Bluetooth, or given up: the timer that used to dial a
        // minute apart forever, into a network that was not there, stays quiet.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()

        LanLinkController(store, dialer, DeferredPump(), schedule = schedule, allowRetry = { false })
            .tryConnect("desk")

        // The dial that was ASKED for still ran; only the loop is gated.
        assertEquals(1, dialer.attempts.size)
        assertTrue(schedule.delays.isEmpty())
    }

    @Test
    fun `a redial queued during a search does not fire once the search has ended`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()
        var searching = true
        LanLinkController(store, dialer, DeferredPump(), schedule = schedule, allowRetry = { searching })
            .tryConnect("desk")
        assertEquals(listOf(15_000L), schedule.delays)

        searching = false
        schedule.runNext()

        assertEquals(1, dialer.attempts.size)
        // And the loop is over: nothing re-queued itself.
        assertEquals(listOf(15_000L), schedule.delays)
    }

    @Test
    fun `a network change still dials when the redial loop is not allowed`() {
        // Home on Bluetooth, Wi-Fi comes up: the event is what moves the phone
        // to LAN now that the timer no longer does.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()
        val network = FakeNetworkWatcher()
        LanLinkController(store, dialer, DeferredPump(), schedule = schedule, allowRetry = { false }, network = network)
            .tryConnect("desk")
        val before = dialer.attempts.size

        network.fire()
        schedule.runNext()

        assertEquals(before + 1, dialer.attempts.size)
    }

    /** Hands the controller's network callback to the test. */
    private class FakeNetworkWatcher : NetworkWatcher {
        var onChange: (() -> Unit)? = null
        var stopped = false
        override fun start(onChange: () -> Unit, onAppeared: () -> Unit) { this.onChange = onChange }
        override fun stop() { stopped = true }
        fun fire() = onChange!!.invoke()
    }

    @Test
    fun `a network becoming available triggers one dial`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val reachable = mutableMapOf<String, FakeConnection>()
        val dialer = FakeDialer(reachable)
        val schedule = ManualSchedule()
        val network = FakeNetworkWatcher()
        val logs = mutableListOf<String>()
        val controller = LanLinkController(
            store, dialer, DeferredPump(), schedule = schedule, network = network, log = { logs += it },
        )
        controller.tryConnect("desk") // fails: wifi is not up yet; arms the retry
        val retries = schedule.actions.size
        reachable["192.168.1.20:47475"] = FakeConnection()

        network.fire()
        assertEquals(retries + 1, schedule.actions.size)
        schedule.actions.removeAt(retries)()

        assertEquals(2, dialer.attempts.size)
        assertEquals(RANK_LAN, HelmLink.holderRank)
        assertTrue(logs.any { it.contains("network change") })
    }

    @Test
    fun `a burst of network events makes one dial`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val schedule = ManualSchedule()
        val network = FakeNetworkWatcher()
        var allowed = false
        // Remembers the desktop without dialling, so only the burst dials.
        LanLinkController(
            store, dialer, DeferredPump(), schedule = schedule, network = network, allowDial = { allowed },
        ).tryConnect("desk")
        allowed = true

        repeat(5) { network.fire() }
        assertEquals(1, schedule.actions.size)
        schedule.runNext()
        // A second burst after the link is up dials nothing.
        repeat(3) { network.fire() }
        schedule.actions.toList().forEach { it() }

        assertEquals(1, dialer.attempts.size)
    }

    @Test
    fun `stop unregisters the network watcher`() {
        val network = FakeNetworkWatcher()
        val controller = LanLinkController(
            MemoryAddresses(mutableMapOf()), FakeDialer(emptyMap()), DeferredPump(), schedule = never, network = network,
        )
        assertTrue(network.onChange != null)

        controller.stop()

        assertTrue(network.stopped)
    }

    @Test
    fun `resume links the first reachable desktop and redials that one after a drop`() {
        val store = MemoryAddresses(mutableMapOf(
            "A" to listOf("192.168.1.20:47475"),
            "B" to listOf("192.168.1.30:47475"),
        ))
        val reachable = mutableMapOf(
            "192.168.1.20:47475" to FakeConnection(),
            "192.168.1.30:47475" to FakeConnection(),
        )
        val dialer = FakeDialer(reachable)
        val pump = DeferredPump()
        val schedule = ManualSchedule()
        val controller = LanLinkController(store, dialer, pump, schedule = schedule)

        controller.resume(listOf("A", "B"))
        assertEquals(listOf("192.168.1.20:47475"), dialer.attempts)

        reachable["192.168.1.20:47475"] = FakeConnection()
        pump.run()
        schedule.runNext()

        assertEquals(listOf("192.168.1.20:47475", "192.168.1.20:47475"), dialer.attempts)
    }

    @Test
    fun `switching desktops drops the live LAN link, dials the chosen one, and redials it after a drop`() {
        val store = MemoryAddresses(mutableMapOf(
            "A" to listOf("192.168.1.20:47475"),
            "B" to listOf("192.168.1.30:47475"),
        ))
        val toA = FakeConnection()
        val reachable = mutableMapOf("192.168.1.20:47475" to toA, "192.168.1.30:47475" to FakeConnection())
        val dialer = FakeDialer(reachable)
        val pumps = PumpQueue()
        val schedule = ManualSchedule()
        val controller = LanLinkController(store, dialer, pumps, schedule = schedule)
        controller.resume(listOf("A", "B"))

        controller.switchTo("B")

        assertTrue(toA.closed)
        assertEquals(listOf("192.168.1.20:47475", "192.168.1.30:47475"), dialer.attempts)

        // A's pump unwinds late; B's link then drops and the redial is for B.
        pumps.bodies[0]()
        reachable["192.168.1.30:47475"] = FakeConnection()
        pumps.bodies[1]()
        schedule.runNext()

        assertEquals("192.168.1.30:47475", dialer.attempts.last())
    }

    @Test
    fun `resume falls through an unreachable desktop and retries target the one that linked`() {
        val store = MemoryAddresses(mutableMapOf(
            "A" to listOf("192.168.1.20:47475"),
            "B" to listOf("192.168.1.30:47475"),
        ))
        val reachable = mutableMapOf("192.168.1.30:47475" to FakeConnection())
        val dialer = FakeDialer(reachable)
        val pump = DeferredPump()
        val schedule = ManualSchedule()
        val controller = LanLinkController(store, dialer, pump, schedule = schedule)

        controller.resume(listOf("A", "B"))
        assertEquals(listOf("192.168.1.20:47475", "192.168.1.30:47475"), dialer.attempts)
        assertEquals(RANK_LAN, HelmLink.holderRank)

        reachable["192.168.1.30:47475"] = FakeConnection()
        pump.run()
        schedule.actions.toList().forEach { it() }

        assertEquals("192.168.1.30:47475", dialer.attempts.last())
        assertEquals(1, dialer.attempts.count { it == "192.168.1.20:47475" })
    }

    @Test
    fun `tryConnect after stop does not dial`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = never)
        controller.stop()

        controller.tryConnect("desk")

        assertTrue(dialer.attempts.isEmpty())
    }

    @Test
    fun `service start with Bluetooth switched off dials LAN`() {
        // Found on hardware: with Bluetooth off by preference, a restart of
        // the link service made zero LAN attempts for six hours. Nothing about
        // Bluetooth — not attached, not linked — may gate the dial.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = never)

        controller.resume(listOf("desk"))

        assertEquals(1, dialer.attempts.size)
        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `service start re-dials a LAN socket the old service orphaned`() {
        // The service's teardown clears every rank while the socket lives on;
        // the controller then believed it was connected forever and never
        // dialled again.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val first = FakeConnection()
        val connections = ArrayDeque(listOf(first, FakeConnection()))
        val attempts = mutableListOf<String>()
        val dialer = LanLinkSession.Dialer { host, port -> attempts += "$host:$port"; connections.removeFirst() }
        val controller = LanLinkController(store, dialer, PumpQueue(), schedule = never)
        controller.tryConnect("desk")
        HelmLink.detach()

        controller.resume(listOf("desk"))

        assertTrue(first.closed)
        assertEquals(2, attempts.size)
        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `stop ends the redial loop`() {
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(emptyMap())
        val schedule = ManualSchedule()
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = schedule)
        controller.tryConnect("desk")
        assertEquals(listOf(15_000L), schedule.delays)

        controller.stop()
        schedule.runNext()

        assertEquals(1, dialer.attempts.size)
    }

    /**
     * The Bluetooth-only setting. The rule that matters is that a forced choice
     * is HONOURED: a preference the code quietly works around is worse than no
     * preference, because the badge would then name a pipe the user switched off.
     */
    @Test
    fun `does not dial while the network is switched off by preference`() {
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))

        LanLinkController(store, dialer, DeferredPump(), schedule = never, allowDial = { false })
            .tryConnect("desk")

        assertTrue(dialer.attempts.isEmpty())
    }

    @Test
    fun `switching the network off drops a live LAN link back to Bluetooth`() {
        HelmLink.attach(RANK_BLE) { }
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val connection = FakeConnection()
        var allowed = true
        val controller = LanLinkController(
            store,
            FakeDialer(mapOf("192.168.1.20:47475" to connection)),
            DeferredPump(),
            schedule = never,
            allowDial = { allowed },
        )
        controller.tryConnect("desk")
        assertEquals(RANK_LAN, HelmLink.holderRank)

        allowed = false
        controller.applyPreference(allowed = false)

        // Dropped now, not when the socket happens to fail on its own.
        assertTrue(connection.closed)
        assertFalse(controller.connected)
        assertEquals(RANK_BLE, HelmLink.holderRank)
    }

    @Test
    fun `switching the network back on redials without waiting for bluetooth`() {
        // Otherwise the only way back is a Bluetooth reconnect, which for a
        // phone whose Bluetooth is out of range never comes.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        var allowed = false
        val controller = LanLinkController(
            store, dialer, DeferredPump(), schedule = never, allowDial = { allowed },
        )
        controller.tryConnect("desk")
        assertTrue(dialer.attempts.isEmpty())

        allowed = true
        controller.applyPreference(allowed = true)

        assertEquals(listOf("192.168.1.20:47475"), dialer.attempts)
        assertEquals(RANK_LAN, HelmLink.holderRank)
    }

    @Test
    fun `a preference change after teardown dials nothing`() {
        // stop() is the end of the controller's life; the setting must not
        // resurrect a socket the app is shutting down.
        val store = MemoryAddresses(mutableMapOf("desk" to listOf("192.168.1.20:47475")))
        val dialer = FakeDialer(mapOf("192.168.1.20:47475" to FakeConnection()))
        val controller = LanLinkController(store, dialer, DeferredPump(), schedule = never)

        controller.stop()
        controller.applyPreference(allowed = true)

        assertTrue(dialer.attempts.isEmpty())
    }
}
