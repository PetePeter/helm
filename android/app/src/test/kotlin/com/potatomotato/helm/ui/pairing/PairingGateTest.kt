package com.potatomotato.helm.ui.pairing

import androidx.compose.runtime.AbstractApplier
import androidx.compose.runtime.BroadcastFrameClock
import androidx.compose.runtime.Composition
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import com.potatomotato.helm.link.PairingState
import com.potatomotato.helm.ui.Destination
import com.potatomotato.helm.ui.HelmHomeState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs the real gate in a bare composition: no screen is drawn, only its state matters. */
class PairingGateTest {

    @Test
    fun `a computer that links again leaves everything on the home screen alone, saved or not`() = gate {
        home!!.state.openPlan("p1")
        home!!.typed = "half a sentence"

        goTo(PairingState.Idle)
        goTo(PairingState.Handshaking(newPairing = false))
        goTo(PairingState.Linked("desk"))

        assertEquals("p1", home?.state?.openPlanId)
        assertEquals("half a sentence", home?.typed)
    }

    @Test
    fun `the digits, a new pairing and a failure take the home screen away, open dialogs included`() = gate {
        for (step in listOf(PairingState.Comparing("other", "123456"), PairingState.Handshaking(newPairing = true), PairingState.Failed("no"))) {
            goTo(PairingState.Linked("desk"))
            assertTrue(dialogOpen)
            goTo(step)
            assertEquals(step, interruption)
            assertNull(home)
            // A dialog is a window of its own: covering the home screen would leave it above the digits.
            assertFalse(dialogOpen)
        }
    }

    @Test
    fun `digits that were turned down bring the known computer's place back`() = gate {
        home!!.state.selectSession("chat")
        home!!.state.sessionListState.requestScrollToItem(7, 40)

        goTo(PairingState.Comparing("stranger", "123456"))
        goTo(PairingState.Idle)
        goTo(PairingState.Linked("desk"))

        assertEquals("chat", home?.state?.selectedSessionId)
        assertEquals(7, home?.state?.sessionListState?.firstVisibleItemIndex)
        assertEquals(40, home?.state?.sessionListState?.firstVisibleItemScrollOffset)
    }

    @Test
    fun `another computer starts fresh, and so does the first one when it is back`() = gate {
        home!!.state.openPlan("p1")
        home!!.typed = "for the old computer"

        for (computer in listOf("other", "desk")) {
            goTo(PairingState.Handshaking(newPairing = false))
            goTo(PairingState.Linked(computer))
            assertEquals(Destination.Thread, home?.state?.destination)
            assertNull(home?.state?.openPlanId)
            assertEquals("", home?.typed)
            home!!.state.openPlan("p2")
            home!!.typed = "more"
        }
    }

    @Test
    fun `a confirmed pairing starts fresh, a cold start keeps the notification that was tapped`() = gate(PairingState.Idle) {
        home!!.state.openNotification("s1", artifacts = false)
        goTo(PairingState.Linked("desk"))
        assertEquals("s1", home?.state?.selectedSessionId)

        goTo(PairingState.Comparing("desk", "123456"))
        goTo(PairingState.Linked("desk"))
        assertNull(home?.state?.selectedSessionId)
    }

    @Test
    fun `unpairing the computer on screen starts fresh, unpairing another changes nothing`() = gate {
        home!!.state.openPlan("p1")
        home!!.typed = "half a sentence"

        unpair("other")
        goTo(PairingState.Idle)
        assertEquals("p1", home?.state?.openPlanId)
        assertEquals("half a sentence", home?.typed)

        // Not linked at that moment: the pairing state does not change at all.
        unpair("desk")
        assertEquals(Destination.Thread, home?.state?.destination)
        assertNull(home?.state?.openPlanId)
        assertEquals("", home?.typed)
    }

    @Test
    fun `after the app was killed, only the home screen of a computer that is still paired comes back`() {
        // Saved anew for each start: the restored map is used up by the screen that takes it.
        val saved = { compose { home!!.state.openPlan("p1") } }

        compose(PairingState.Idle, saved()) { assertEquals("p1", home?.state?.openPlanId) }
        compose(PairingState.Idle, saved(), paired = setOf("other")) { assertNull(home!!.state.openPlanId) }
    }

    /** What is on the home screen: [state] is saveable, [typed] is only remembered. */
    private class Home(val state: HelmHomeState) {
        var typed = ""
    }

    private class Shown(first: PairingState, computers: Set<String>, private val frame: suspend () -> Unit) {
        var link by mutableStateOf(first)
        var paired by mutableStateOf(computers)
        var home: Home? = null
        var dialogOpen = false
        var interruption: PairingState? = null

        suspend fun goTo(state: PairingState) {
            link = state
            settle()
        }

        suspend fun unpair(computer: String) {
            paired = paired - computer
            settle()
        }

        private suspend fun settle() {
            Snapshot.sendApplyNotifications()
            repeat(3) { frame() }
        }
    }

    private fun gate(first: PairingState = PairingState.Linked("desk"), check: suspend Shown.() -> Unit) {
        compose(first, check = check)
    }

    /** Returns what Android would keep of the screen if the app were killed after [check]. */
    private fun compose(
        first: PairingState = PairingState.Linked("desk"),
        restored: Map<String, List<Any?>>? = null,
        paired: Set<String> = setOf("desk", "other"),
        check: suspend Shown.() -> Unit,
    ): Map<String, List<Any?>> =
        runBlocking(Dispatchers.Unconfined) {
            val clock = BroadcastFrameClock()
            val recomposer = Recomposer(coroutineContext + clock)
            val running = launch(clock, CoroutineStart.UNDISPATCHED) { recomposer.runRecomposeAndApplyChanges() }
            val composition = Composition(NoNodes(), recomposer)
            val shown = Shown(first, paired) { yield(); clock.sendFrame(0L) }
            val registry = SaveableStateRegistry(restored) { true }
            composition.setContent {
                CompositionLocalProvider(LocalSaveableStateRegistry provides registry) {
                    PairingGate(
                        state = shown.link,
                        paired = shown.paired,
                        home = {
                            val state = rememberSaveable(saver = HelmHomeState.Saver) { HelmHomeState() }
                            val home = remember { Home(state) }
                            DisposableEffect(home) {
                                shown.home = home
                                shown.dialogOpen = true
                                onDispose {
                                    if (shown.home === home) shown.home = null
                                    shown.dialogOpen = shown.home != null
                                }
                            }
                        },
                        interruption = { shown.interruption = it },
                    )
                }
            }
            shown.check()
            val saved = registry.performSave()
            composition.dispose()
            recomposer.cancel()
            running.cancel()
            saved
        }

    private class NoNodes : AbstractApplier<Unit>(Unit) {
        override fun insertTopDown(index: Int, instance: Unit) = Unit
        override fun insertBottomUp(index: Int, instance: Unit) = Unit
        override fun remove(index: Int, count: Int) = Unit
        override fun move(from: Int, to: Int, count: Int) = Unit
        override fun onClear() = Unit
    }
}
