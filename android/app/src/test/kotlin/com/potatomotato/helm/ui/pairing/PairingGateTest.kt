package com.potatomotato.helm.ui.pairing

import androidx.compose.runtime.AbstractApplier
import androidx.compose.runtime.BroadcastFrameClock
import androidx.compose.runtime.Composition
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import com.potatomotato.helm.link.PairingState
import com.potatomotato.helm.ui.HelmHomeState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Runs the real gate in a bare composition: no screen is drawn, only its state matters. */
class PairingGateTest {

    @Test
    fun `a reconnect keeps the open chat and the place in the session list`() = runBlocking(Dispatchers.Unconfined) {
        var link by mutableStateOf<PairingState>(PairingState.Linked("desk"))
        var shown: HelmHomeState? = null
        val clock = BroadcastFrameClock()
        val recomposer = Recomposer(coroutineContext + clock)
        val running = launch(clock, CoroutineStart.UNDISPATCHED) { recomposer.runRecomposeAndApplyChanges() }
        val composition = Composition(NoNodes(), recomposer)
        composition.setContent {
            PairingGate(
                state = link,
                home = { shown = rememberSaveable(saver = HelmHomeState.Saver) { HelmHomeState() } },
                interruption = { shown = null },
            )
        }
        suspend fun goTo(state: PairingState) {
            link = state
            Snapshot.sendApplyNotifications()
            repeat(3) { yield(); clock.sendFrame(0L) }
        }

        shown!!.selectSession("chat")
        shown!!.sessionListState.requestScrollToItem(7, 40)
        goTo(PairingState.Handshaking)
        assertNull("the interruption is on screen", shown)
        goTo(PairingState.Linked("desk"))

        assertEquals("chat", shown?.selectedSessionId)
        assertEquals(7, shown?.sessionListState?.firstVisibleItemIndex)
        assertEquals(40, shown?.sessionListState?.firstVisibleItemScrollOffset)

        composition.dispose()
        recomposer.cancel()
        running.cancel()
    }

    private class NoNodes : AbstractApplier<Unit>(Unit) {
        override fun insertTopDown(index: Int, instance: Unit) = Unit
        override fun insertBottomUp(index: Int, instance: Unit) = Unit
        override fun remove(index: Int, count: Int) = Unit
        override fun move(from: Int, to: Int, count: Int) = Unit
        override fun onClear() = Unit
    }
}
