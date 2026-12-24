package com.potatomotato.helm.ui

import com.potatomotato.helm.crypto.TestScheduler
import com.potatomotato.helm.data.PauseCall
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.ui.components.HomeTab
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which pages keep the session pass running: it also asks again for lost factory answers. */
class SessionWatchTest {
    private val home = HelmHomeState()

    @Test
    fun `on the Factory page a pause whose answers are lost ends after a minute and the state is asked again`() {
        val sent = mutableListOf<JSONObject>()
        var now = 1_700_000_000_000L
        val client = HelmClient(
            send = { bytes -> sent.add(JSONObject(String(bytes, Charsets.UTF_8))) },
            now = { now },
            scheduler = TestScheduler(),
        )
        fun answer(method: String, result: String) {
            val id = sent.last { it.getString("method") == method }.getString("id")
            client.onInbound("""{"v":1,"id":"$id","t":"result","result":$result}""".toByteArray(Charsets.UTF_8))
        }
        val factory = { client.sessions.factories.factories.value.single() }

        home.selectHomeTab(HomeTab.Factory)
        client.sessions.watchSessions(watchesSessions(home, transferring = false))
        client.sessions.refreshFactories()
        answer("factory_summary", """[{"factoryId":"f1","paused":false}]""")
        client.sessions.setFactoryPaused("f1", true)
        now += 61_000
        client.sessions.refreshStaleSessions()

        assertEquals(PauseCall.Unknown(pausing = true), factory().pauseCall)
        client.sessions.refreshStaleSessions()
        answer("factory_summary", """[{"factoryId":"f1","paused":true}]""")
        assertEquals(true, factory().paused)
    }

    @Test
    fun `the other pages watch exactly as before`() {
        val watching = HomeTab.entries.filter { home.selectHomeTab(it); watchesSessions(home, transferring = false) }
        assertEquals(listOf(HomeTab.Sessions, HomeTab.Factory), watching)
    }

    @Test
    fun `an open session watches except during a transfer, and no page under a sheet or form does`() {
        home.selectSession("s1")
        assertTrue(watchesSessions(home, transferring = false))
        assertFalse(watchesSessions(home, transferring = true))

        home.selectedSessionId = null
        home.selectHomeTab(HomeTab.Factory)
        home.destination = Destination.Spawn
        assertFalse(watchesSessions(home, transferring = false))
    }

    @Test
    fun `a plan's page watches the sessions its chat shows, but never during a transfer`() {
        home.openPlan("p1")
        assertTrue(watchesSessions(home, transferring = false))
        assertFalse(watchesSessions(home, transferring = true))
    }
}
