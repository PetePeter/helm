package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.data.FactoryMember
import com.potatomotato.helm.data.FactoryMembership
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.FactorySequence
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.SessionEta
import com.potatomotato.helm.ui.components.SessionState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The session-row bar: FM by sequences, SM by its sequence's plans, everyone else by ETA. */
class SessionProgressTest {
    private val min = 60_000L
    private val factory = FactorySummary(
        "f", "F", "fm", sequencesDone = 1, sequencesTotal = 3, asks = emptyList(),
        sequences = listOf(FactorySequence("s1", "Calc", 2, 6)),
        members = listOf(FactoryMember("sm", "SM", FactoryRole.SequenceManager, sequenceId = "s1")),
    )

    private fun session(id: String, role: FactoryRole?, eta: SessionEta? = null) = HelmSession(
        id = id, name = id, projectPath = "/p", cliType = "c", cliTypeName = "c", activity = SessionState.Idle, eta = eta,
        factory = role?.let { FactoryMembership("f", "F", it, null, roleEnforcement = null, surfaced = false) },
    )

    @Test fun `FM shows sequences, SM its sequence's plans`() {
        assertEquals(SessionProgress.Sequences(1, 3), SessionProgress.of(session("fm", FactoryRole.FactoryManager), listOf(factory), 0))
        assertEquals(SessionProgress.Plans(2, 6), SessionProgress.of(session("sm", FactoryRole.SequenceManager), listOf(factory), 0))
    }

    @Test fun `an SM whose sequence is unknown, or a factory the phone has no summary for, gets no bar`() {
        assertNull(SessionProgress.of(session("sm2", FactoryRole.SequenceManager), listOf(factory), 0))
        assertNull(SessionProgress.of(session("fm", FactoryRole.FactoryManager), emptyList(), 0))
    }

    @Test fun `workers and normal sessions run on their ETA window, none without one`() {
        val eta = SessionEta(atEpochMs = 10 * min, startedAtEpochMs = 0)
        assertEquals(SessionProgress.EtaLeft(0.3f, 7), SessionProgress.of(session("w", FactoryRole.Worker, eta), listOf(factory), 3 * min))
        assertEquals(SessionProgress.EtaOver(4), SessionProgress.of(session("n", null, eta), emptyList(), 14 * min))
        assertNull(SessionProgress.of(session("n", null, SessionEta(10 * min)), emptyList(), 0))
        assertNull(SessionProgress.of(session("n", null), emptyList(), 0))
    }
}
