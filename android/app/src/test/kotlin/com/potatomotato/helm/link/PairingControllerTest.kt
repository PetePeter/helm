package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.HelmInitiator
import com.potatomotato.helm.crypto.PipePair
import com.potatomotato.helm.crypto.ProtocolRange
import com.potatomotato.helm.crypto.ProtocolVersion
import com.potatomotato.helm.crypto.TestScheduler
import com.potatomotato.helm.data.ActionOutcome
import com.potatomotato.helm.data.Delivery
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanSend
import com.potatomotato.helm.data.PlanWrite
import com.potatomotato.helm.data.PskStore
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The three decisions the controller owns: which PSK to offer, what the screen
 * shows, and whether anything is written to disk.
 *
 * Driven against a REAL [com.potatomotato.helm.crypto.SecureChannel] and a real
 * initiator, because "reject persists nothing" is only worth asserting if the
 * handshake that preceded it actually happened.
 */
class PairingControllerTest {
    private val store = InMemoryPskStore()
    private val inbound = mutableListOf<ByteArray>()

    /** The wire of the newest [connect]. */
    private lateinit var pipes: PipePair

    private fun connect(
        controller: PairingController,
        range: ProtocolRange = ProtocolVersion.LOCAL_RANGE,
        machineId: String = "desktop-test",
        psk: ByteArray? = store.load(machineId),
        pairAfresh: Boolean = false,
    ): HelmInitiator {
        pipes = PipePair()
        controller.attach(pipes.phone, pairAfresh)
        return HelmInitiator(pipes.helm, machineId = machineId, psk = psk, range = range).also { it.start() }
    }

    /** A complete first pairing. The desktop's ping is its proof that its user confirmed too. */
    private fun pair(controller: PairingController, machineId: String = "desktop-test"): HelmInitiator =
        connect(controller, machineId = machineId).also {
            controller.confirm(true)
            it.sendPing()
        }

    private var clock = 0L
    private val handTimer = TestScheduler()
    private var searches = 0
    private val hand = HandPairing(handTimer, now = { clock }, onEnded = { searches++ })

    /** The computer calls over Bluetooth, where only [hand] can say that this is to be a pairing. */
    private fun call(controller: PairingController, machineId: String = "desktop-test", psk: ByteArray? = null): HelmInitiator {
        pipes = PipePair()
        controller.attach(pipes.phone, overBluetooth = true)
        return HelmInitiator(pipes.helm, machineId = machineId, psk = psk, range = ProtocolVersion.LOCAL_RANGE).also { it.start() }
    }

    private fun controller(onLinked: () -> Unit = {}) = PairingController(
        store = store,
        machineId = "phone-test",
        scheduler = TestScheduler(),
        onInbound = { inbound.add(it) },
        onLinked = onLinked,
        hand = hand,
    )

    @Test
    fun `a pairing started by hand reaches the digits with a computer that lost its key, and replaces the old one`() {
        val controller = controller()
        pair(controller)
        val oldPsk = store.load("desktop-test")

        hand.start()
        val desktop = call(controller)
        assertEquals(PairingState.Comparing("desktop-test", desktop.sas), controller.state.value)
        controller.confirm(true)
        assertArrayEquals("only one side confirmed", oldPsk, store.load("desktop-test"))
        desktop.sendPing()

        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertFalse(oldPsk.contentEquals(store.load("desktop-test")))
        assertFalse("the next link is an ordinary one", hand.open.value)
        assertEquals("a pairing that worked has nothing to search for", 0, searches)
        call(controller, psk = store.load("desktop-test"))
        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
    }

    @Test
    fun `no number of failed proofs starts a pairing`() {
        val controller = controller()
        pair(controller)
        val psk = store.load("desktop-test")

        repeat(7) {
            call(controller)
            assertFalse("no digits after failure $it", controller.state.value is PairingState.Comparing)
            assertFalse(hand.open.value)
        }

        controller.dismissFailure()
        call(controller, psk = psk)
        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertArrayEquals(psk, store.load("desktop-test"))
    }

    @Test
    fun `a pairing by hand that comes to nothing keeps the old key, ends, and lets the phone search again`() {
        val controller = controller()
        pair(controller)
        val oldPsk = store.load("desktop-test")
        val endings = listOf<Pair<String, () -> Unit>>(
            "refused" to { controller.confirm(false) },
            "cancelled" to { controller.cancel() },
            "cancelled after the confirm here" to { controller.confirm(true); controller.cancel() },
            "link lost" to { pipes.helm.close() },
            "link lost after the confirm here" to { controller.confirm(true); pipes.helm.close() },
            "nobody ever answered" to { handTimer.fire() },
        )

        endings.forEachIndexed { index, (how, end) ->
            hand.start()
            call(controller)
            assertTrue(how, controller.state.value is PairingState.Comparing)
            assertTrue(how, hand.holdsLine())

            end()

            assertTrue(how, pipes.phone.closed || pipes.helm.closed)
            assertFalse(how, hand.holdsLine())
            assertEquals("$how: searched exactly once", index + 1, searches)
            assertArrayEquals(how, oldPsk, store.load("desktop-test"))
            controller.dismissFailure()
            call(controller)
            assertEquals("$how: one look at digits per tap", PairingState.Idle, controller.state.value)
            call(controller, psk = oldPsk)
            assertEquals(how, PairingState.Linked("desktop-test"), controller.state.value)
        }
    }

    @Test
    fun `another known computer that calls first fails quietly and leaves the pairing open`() {
        val controller = controller()
        pair(controller, "desktop-office")
        val officePsk = store.load("desktop-office")
        val seen = mutableSetOf<PairingState>()

        hand.start()
        repeat(6) {
            call(controller, "desktop-office", psk = officePsk)
            seen += controller.state.value
        }
        assertEquals("no failure page for a key that was never offered", setOf<PairingState>(PairingState.Idle), seen)

        val desktop = call(controller, "desktop-new")
        assertEquals(PairingState.Comparing("desktop-new", desktop.sas), controller.state.value)
        controller.confirm(true)
        desktop.sendPing()
        assertEquals(PairingState.Linked("desktop-new"), controller.state.value)
        assertArrayEquals(officePsk, store.load("desktop-office"))
    }

    @Test
    fun `starting or ending a pairing during a handshake changes nothing for that link`() {
        fun halfway(change: () -> Unit): PairingState {
            val controller = controller()
            pipes = PipePair()
            controller.attach(pipes.phone, overBluetooth = true)
            change()
            HelmInitiator(pipes.helm, machineId = "desktop-test", psk = null, range = ProtocolVersion.LOCAL_RANGE).start()
            return controller.state.value
        }
        pair(controller())

        assertEquals("started too late for this link", PairingState.Idle, halfway { hand.start() })
        assertTrue("left while it was already coming", halfway { hand.leave() } is PairingState.Comparing)
    }

    @Test
    fun `a pairing by hand is over when the user leaves or the time is up, even if the timer slept`() {
        val controller = controller()
        pair(controller)

        hand.start()
        hand.leave()
        assertEquals(1, searches)
        call(controller)
        assertEquals(PairingState.Idle, controller.state.value)

        hand.start()
        handTimer.fire()
        assertEquals(2, searches)
        assertFalse(hand.holdsLine())

        hand.start()
        clock += HandPairing.LIMIT_MS
        call(controller)
        assertEquals("a link after the time is an ordinary one", PairingState.Idle, controller.state.value)
        assertFalse(hand.holdsLine())
        assertEquals(3, searches)
        hand.end()
        assertEquals("ending twice searches once", 3, searches)
    }

    @Test
    fun `a link that works ends a pairing by hand, whatever carries it`() {
        val controller = controller()
        pair(controller)
        hand.start()

        connect(controller)

        assertEquals("Wi-Fi still uses the stored key", PairingState.Linked("desktop-test"), controller.state.value)
        assertFalse(hand.holdsLine())
    }

    @Test
    fun `a first pairing asks the user to compare the desktop's own digits`() {
        val controller = controller()
        val desktop = connect(controller)

        val state = controller.state.value as PairingState.Comparing
        assertEquals("desktop-test", state.desktopId)
        assertEquals(desktop.sas, state.sas)
        assertTrue("nothing may be stored before the verdict", store.isEmpty)
    }

    @Test
    fun `the phone confirming first stores nothing until the desktop confirmed too`() {
        var links = 0
        val controller = controller(onLinked = { links++ })
        val desktop = connect(controller)

        controller.confirm(true)

        // The desktop's channel has answered this phone's ping by itself; that is no proof of its user.
        assertEquals("the desktop learns of the confirm here at once", 1, desktop.pings)
        assertEquals(PairingState.Comparing("desktop-test", desktop.sas, confirmed = true), controller.state.value)
        assertTrue(store.isEmpty)
        assertFalse(controller.send("too early".toByteArray()))

        desktop.sendPing()

        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertEquals(setOf("desktop-test"), store.pairedMachineIds())
        assertEquals(1, links)
    }

    @Test
    fun `the desktop confirming first stores nothing until this phone's user confirmed`() {
        val controller = controller()
        val desktop = connect(controller)

        desktop.sendPing()

        assertEquals(PairingState.Comparing("desktop-test", desktop.sas), controller.state.value)
        assertTrue(store.isEmpty)

        controller.confirm(true)

        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertEquals(setOf("desktop-test"), store.pairedMachineIds())
        assertEquals("and the desktop can store its half", 1, desktop.pings)
    }

    @Test
    fun `a link lost while waiting for the desktop leaves nothing behind and the next try pairs`() {
        val controller = controller()
        pair(controller, "desktop-office")
        val officePsk = store.load("desktop-office")
        connect(controller)
        controller.confirm(true)

        pipes.helm.close()

        assertEquals(PairingState.NotConfirmed("desktop-test"), controller.state.value)
        assertEquals(setOf("desktop-office"), store.pairedMachineIds())

        pair(controller)

        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertEquals(setOf("desktop-office", "desktop-test"), store.pairedMachineIds())
        assertArrayEquals("the other computer's key is untouched", officePsk, store.load("desktop-office"))
    }

    @Test
    fun `a confirm the desktop never hears of stores nothing, though the desktop had confirmed`() {
        val controller = controller()
        connect(controller).sendPing()
        pipes.phone.writeFails = true

        controller.confirm(true)

        assertTrue(store.isEmpty)
        assertEquals(PairingState.NotConfirmed("desktop-test"), controller.state.value)
    }

    @Test
    fun `cancelling while the desktop has yet to confirm is not reported as a failure`() {
        val controller = controller()
        connect(controller)
        controller.confirm(true)

        controller.cancel()

        assertEquals(PairingState.Idle, controller.state.value)
        assertTrue(store.isEmpty)
    }

    @Test
    fun `pairing a known desktop afresh asks for the digits and keeps the old key until both confirmed`() {
        val controller = controller()
        pair(controller)
        val oldPsk = store.load("desktop-test")

        connect(controller, psk = null, pairAfresh = true)
        assertTrue(controller.state.value is PairingState.Comparing)
        controller.confirm(true)
        pipes.helm.close()
        assertArrayEquals("a failed try costs nothing", oldPsk, store.load("desktop-test"))

        connect(controller, psk = null, pairAfresh = true).also { controller.confirm(true) }.sendPing()
        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
        assertFalse("the new key replaced the old one", oldPsk.contentEquals(store.load("desktop-test")))
    }

    @Test
    fun `a desktop that keeps failing its key proof ends on one failure page and keeps its key`() {
        val controller = controller()
        pair(controller)
        val goodPsk = store.load("desktop-test")
        val failProof = { connect(controller, psk = null); Unit }

        repeat(4) { failProof() }
        assertEquals("a few failures are retried quietly", PairingState.Idle, controller.state.value)
        connect(controller)
        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)

        repeat(4) { failProof() }
        assertEquals("a link that worked starts the count again", PairingState.Idle, controller.state.value)
        failProof()
        assertEquals(PairingState.KeyMismatch("desktop-test"), controller.state.value)
        failProof()
        assertEquals("the next retry does not wipe the page", PairingState.KeyMismatch("desktop-test"), controller.state.value)

        controller.dismissFailure()
        repeat(6) { failProof() }
        assertEquals("a page the user has read stays away", PairingState.Idle, controller.state.value)
        assertArrayEquals(goodPsk, store.load("desktop-test"))
        connect(controller)
        assertEquals(PairingState.Linked("desktop-test"), controller.state.value)
    }

    @Test
    fun `rejecting persists nothing and drops the link`() {
        val controller = controller()
        connect(controller)

        controller.confirm(false)

        assertTrue(store.isEmpty)
        assertEquals(PairingState.Idle, controller.state.value)
        assertFalse(controller.send("anything".toByteArray()))
    }

    @Test
    fun `cancelling persists nothing and returns to idle`() {
        val controller = controller()
        connect(controller)

        controller.cancel()

        assertTrue(store.isEmpty)
        assertEquals(PairingState.Idle, controller.state.value)
    }

    @Test
    fun `a paired desktop reconnects straight to linked, with no second SAS prompt`() {        val first = controller()
        pair(first)
        val storedPsk = store.load("desktop-test")

        val second = controller()
        val desktop = connect(second)

        assertEquals(PairingState.Linked("desktop-test"), second.state.value)
        assertTrue(second.send("hello again".toByteArray()))
        assertEquals("hello again", String(desktop.received.single()))
        assertArrayEquals("the PSK survives the reconnect", storedPsk, store.load("desktop-test"))
    }

    @Test
    fun `the link announces itself upward on both roads to Linked`() {
        // First pairing: Linked only after the SAS verdict.
        val confirmCalls = mutableListOf<Int>()
        val first = controller(onLinked = { confirmCalls.add(1) })
        val desktop = connect(first)
        assertTrue(first.state.value is PairingState.Comparing)
        assertEquals("a handshake alone is not a usable link", 0, confirmCalls.size)

        first.confirm(true)
        desktop.sendPing()
        assertEquals(1, confirmCalls.size)

        // Reconnect: Linked the moment the stored PSK authenticates, no SAS.
        val reconnectCalls = mutableListOf<Int>()
        val second = controller(onLinked = { reconnectCalls.add(1) })
        connect(second)
        assertEquals(1, reconnectCalls.size)
    }

    @Test
    fun `the link-up work after a pairing may lose the link again without a deadlock`() {
        var ended = false
        lateinit var controller: PairingController
        controller = controller(onLinked = {
            // Its first send fails on another thread, which closes the channel there.
            pipes.phone.writeFails = true
            thread { controller.send("hello".toByteArray()) }.join(5_000)
            ended = controller.state.value == PairingState.Idle
        })
        connect(controller).sendPing()

        controller.confirm(true)

        assertTrue("the close had to wait for the link-up work", ended)
    }

    @Test
    fun `only a desktop without a stored key makes the handshake a new pairing`() {
        fun handshakes(desktopId: String): Set<PairingState> {
            val seen = mutableSetOf<PairingState>()
            lateinit var controller: PairingController
            val watched = object : PskStore by store {
                override fun load(machineId: String) = store.load(machineId).also { seen += controller.state.value }
            }
            controller = PairingController(watched, "phone-test", TestScheduler())
            val pipes = PipePair()
            controller.attach(pipes.phone)
            seen += controller.state.value
            // The desktop names itself and then falls silent.
            pipes.phone.swallowNext = true
            HelmInitiator(pipes.helm, machineId = desktopId, psk = null, range = ProtocolVersion.LOCAL_RANGE).start()
            return seen + controller.state.value
        }

        assertEquals(setOf(PairingState.Handshaking(newPairing = true)), handshakes("desktop-test"))
        pair(controller())
        assertEquals(setOf(PairingState.Handshaking(newPairing = false)), handshakes("desktop-test"))
        assertEquals(
            setOf(PairingState.Handshaking(newPairing = false), PairingState.Handshaking(newPairing = true)),
            handshakes("desktop-unknown"),
        )
    }

    @Test
    fun `nothing written on the kept screen leaves the phone until the stored desktop has proven itself`() {
        pair(controller())
        val relinking = controller()
        val pipes = PipePair()
        val client = HelmClient(send = relinking::send, scheduler = TestScheduler())
        relinking.attach(pipes.phone)

        client.sessions.sendChat("s1", "a chat")
        client.sessions.sendTerminal("s1", "ls{Enter}")
        client.plans.deletePlan("/dir", "p1")
        client.planChat.send("p1", PlanChatTarget.Everyone, null, "to the plan")

        assertTrue("no byte before the desktop speaks", pipes.phone.written.isEmpty())
        assertEquals(Delivery.Failed, client.sessions.chats.thread("s1").single().delivery)
        assertTrue(client.workspace.control.notice.value?.outcome is ActionOutcome.Failed)
        assertTrue(client.plans.writes.state.value is PlanWrite.Failed)
        assertTrue(client.planChat.state.of("p1").sends.single().state is PlanSend.State.Failed)

        val desktop = HelmInitiator(
            pipes.helm, machineId = "desktop-test", psk = store.load("desktop-test"), range = ProtocolVersion.LOCAL_RANGE,
        )
        desktop.start()
        assertEquals(PairingState.Linked("desktop-test"), relinking.state.value)
        assertTrue("and nothing is sent late by itself", desktop.received.isEmpty())
    }

    @Test
    fun `forgetting a desktop sends the next connection back to the SAS screen`() {
        val first = controller()
        pair(first)
        first.forget("desktop-test")

        assertTrue(store.isEmpty)
        val second = controller()
        connect(second)
        assertTrue(second.state.value is PairingState.Comparing)
    }

    @Test
    fun `pairing a second desktop keeps the first one paired`() {
        pair(controller(), "desktop-office")
        val officePsk = store.load("desktop-office")

        pair(controller(), "desktop-home")

        assertEquals(setOf("desktop-office", "desktop-home"), store.pairedMachineIds())
        assertArrayEquals("the first desktop's key is untouched", officePsk, store.load("desktop-office"))
    }

    @Test
    fun `forgetting a desktop other than the linked one leaves the live link alone`() {
        pair(controller(), "desktop-office")

        val live = controller()
        val desktop = pair(live, "desktop-home")
        live.forget("desktop-office")

        assertEquals(PairingState.Linked("desktop-home"), live.state.value)
        assertTrue("the surviving link still carries traffic", live.send("still here".toByteArray()))
        assertEquals("still here", String(desktop.received.single()))
        assertEquals(setOf("desktop-home"), store.pairedMachineIds())
    }

    @Test
    fun `a desktop forgotten while it proves itself does not end up linked`() {
        pair(controller())
        val relinking = controller()
        val pipes = PipePair()
        relinking.attach(pipes.phone)
        // The phone's answer gets lost, so the handshake stands still once the desktop has named itself.
        pipes.phone.swallowNext = true
        HelmInitiator(pipes.helm, machineId = "desktop-test", psk = store.load("desktop-test"), range = ProtocolVersion.LOCAL_RANGE).start()
        assertEquals(PairingState.Handshaking(newPairing = false), relinking.state.value)

        relinking.forget("desktop-test")

        assertEquals(PairingState.Idle, relinking.state.value)
        assertTrue(pipes.phone.closed)
    }

    @Test
    fun `messages only reach the app once the user has confirmed`() {
        val controller = controller()
        val desktop = connect(controller)

        desktop.send("early".toByteArray())
        assertTrue(inbound.isEmpty())

        controller.confirm(true)
        assertEquals("early", String(inbound.single()))
    }

    @Test
    fun `an incompatible desktop leaves an actionable message on screen`() {
        val controller = controller()
        connect(controller, range = ProtocolRange(4000, 4000))

        val failure = controller.state.value as PairingState.Failed
        assertTrue(failure.message, failure.message.contains("Update the phone app"))
        assertTrue(store.isEmpty)
    }

    @Test
    fun `a failure can be dismissed back to idle so the screen is not a dead end`() {
        val controller = controller()
        connect(controller, range = ProtocolRange(4000, 4000))
        assertTrue(controller.state.value is PairingState.Failed)

        controller.dismissFailure()

        assertEquals(PairingState.Idle, controller.state.value)
        assertTrue(store.isEmpty)
    }

    @Test
    fun `dismissing is only ever a no-op on a state the user is not stuck on`() {
        // It must never be able to wipe a live SAS prompt or a working link.
        val controller = controller()
        connect(controller)
        val comparing = controller.state.value

        controller.dismissFailure()

        assertEquals(comparing, controller.state.value)
    }
}

/** A [PskStore] with no device and no filesystem behind it. */
class InMemoryPskStore : PskStore {
    private val entries = mutableMapOf<String, ByteArray>()
    private val labels = mutableMapOf<String, String>()

    val isEmpty: Boolean get() = entries.isEmpty()

    override fun save(machineId: String, psk: ByteArray) {
        entries[machineId] = psk
    }

    override fun load(machineId: String): ByteArray? = entries[machineId]

    override fun forget(machineId: String) {
        entries.remove(machineId)
        labels.remove(machineId)
    }

    override fun pairedMachineIds(): Set<String> = entries.keys.toSet()

    override fun label(machineId: String): String? = labels[machineId]

    override fun setLabel(machineId: String, label: String) {
        labels[machineId] = label
    }
}
