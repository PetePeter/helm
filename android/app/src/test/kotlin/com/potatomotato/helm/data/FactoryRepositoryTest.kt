package com.potatomotato.helm.data

import com.potatomotato.helm.ui.components.SessionState
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

/** `factory_summary`: one row per factory, read tolerantly so an older or newer desktop still lands. */
class FactoryRepositoryTest {

    private val repo = FactoryRepository()

    @Test
    fun `a summary lands with progress and its open asks`() {
        assertTrue(repo.arrived(JSONArray("""[
            {"factoryId":"f1","name":"Toycalc","fmSessionId":"fm","sequencesDone":2,"sequencesTotal":3,"futureField":true,
             "asks":[{"askId":"sm","fromSessionId":"sm","fromRole":"sequence-manager","text":"negative b?","at":1700}]}
        ]""")))

        val factory = repo.factories.value.single()
        assertEquals("Toycalc", factory.name)
        assertEquals("fm", factory.fmSessionId)
        assertEquals(2, factory.sequencesDone)
        assertEquals(3, factory.sequencesTotal)
        assertEquals(FactoryAsk("sm", "sm", FactoryRole.SequenceManager, "negative b?", 1700L), factory.asks.single())
    }

    @Test
    fun `sequences and members land, with the ETA window only when both ends are sane`() {
        repo.arrived(JSONArray("""[{"factoryId":"f1",
            "sequences":[{"id":"s1","title":"Calc","done":1,"total":6},{"title":"no id"}],
            "members":[
              {"sessionId":"w","name":"worker-1","roleId":"worker","planId":"P-7","planTitle":"Add","activityLevel":"active","etaStartedAt":1000,"etaAt":2000},
              {"sessionId":"r","roleId":"reviewer","etaStartedAt":2000,"etaAt":1000,"lastActiveAt":500},
              {"name":"no id"}]}]"""))

        val factory = repo.factories.value.single()
        assertEquals(listOf(FactorySequence("s1", "Calc", 1, 6)), factory.sequences)
        assertEquals(
            FactoryMember("w", "worker-1", FactoryRole.Worker, "P-7", "Add", activity = SessionState.Active, etaStartedAtEpochMs = 1000L, etaAtEpochMs = 2000L),
            factory.members[0],
        )
        assertEquals(FactoryMember("r", "r", FactoryRole.Reviewer, lastActiveAtEpochMs = 500L), factory.members[1])
        assertEquals(2, factory.members.size)
    }

    @Test
    fun `missing fields fall back and unknown roles and broken asks do not drop the factory`() {
        repo.arrived(JSONArray("""[
            {"factoryId":"f1","asks":[{"fromSessionId":"x","fromRole":"brand-new","text":"q"},{"text":"no sender"}]},
            {"name":"no id"}
        ]"""))

        val factory = repo.factories.value.single()
        assertEquals("f1", factory.name)
        assertNull(factory.fmSessionId)
        assertEquals(0, factory.sequencesTotal)
        val ask = factory.asks.single()
        assertEquals("x", ask.askId)
        assertEquals(FactoryRole.Adhoc, ask.fromRole)
    }

    @Test
    fun `an undecodable answer keeps the last good list`() {
        repo.arrived(JSONArray("""[{"factoryId":"f1","name":"A"}]"""))

        assertFalse(repo.arrived(JSONObject("""{"oops":1}""")))
        assertEquals("A", repo.factories.value.single().name)
    }
}
