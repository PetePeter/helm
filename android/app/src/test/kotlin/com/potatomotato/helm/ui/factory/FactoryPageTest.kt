package com.potatomotato.helm.ui.factory

import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.FactoryAsk
import com.potatomotato.helm.data.FactoryMember
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.FactorySequence
import com.potatomotato.helm.data.FactorySummary
import org.junit.Assert.assertEquals
import org.junit.Test

class FactoryPageTest {
    private fun ask(from: String) = FactoryAsk(from, from, FactoryRole.of("sm"), "q?", 0L)
    private fun factory(name: String, done: Int = 0, total: Int = 0, asks: Int = 0) =
        FactorySummary(name, name, null, done, total, List(asks) { ask("$name-$it") })

    @Test fun `badge counts every open ask across factories`() {
        assertEquals(3, FactoryPage.openAsks(listOf(factory("a", asks = 1), factory("b"), factory("c", asks = 2))))
    }

    @Test fun `factories with asks lead, then by name case-insensitively`() {
        val ordered = FactoryPage.ordered(listOf(factory("site"), factory("Helm"), factory("toy", asks = 1), factory("alpha")))
        assertEquals(listOf("toy", "alpha", "Helm", "site"), ordered.map { it.name })
    }

    @Test fun `sequence progress is done over total, clamped, and zero when nothing is planned`() {
        assertEquals(2f / 3f, FactoryPage.progress(FactorySequence("s", "S", 2, 3)), 0.0001f)
        assertEquals(0f, FactoryPage.progress(FactorySequence("s", "S", 0, 0)), 0f)
        assertEquals(1f, FactoryPage.progress(FactorySequence("s", "S", 5, 3)), 0f)
    }

    @Test fun `the switch offers the other state, and nothing when the desktop is too old or the list lacks the tool`() {
        val allowed = Capabilities.Known(setOf("factory_set_paused"))
        val running = factory("a").copy(paused = false)
        assertEquals(FactoryPage.Switch.Pause, FactoryPage.switch(running, allowed))
        assertEquals(FactoryPage.Switch.Resume, FactoryPage.switch(running.copy(paused = true), allowed))
        assertEquals(null, FactoryPage.switch(running.copy(paused = null), allowed))
        assertEquals(null, FactoryPage.switch(running, Capabilities.Known(setOf("factory_summary"))))
        // Not known yet: offered, and a refusal is then said in words.
        assertEquals(FactoryPage.Switch.Pause, FactoryPage.switch(running, Capabilities.Unknown))
    }

    private fun member(id: String, role: FactoryRole, plan: String? = null, start: Long? = null, end: Long? = null, last: Long? = null) =
        FactoryMember(id, id, role, planId = plan, lastActiveAtEpochMs = last, etaStartedAtEpochMs = start, etaAtEpochMs = end)

    @Test fun `managers lead FM first, workers group by plan`() {
        val f = factory("a").copy(members = listOf(
            member("w2", FactoryRole.Worker, "P-2"), member("sm", FactoryRole.SequenceManager), member("r1", FactoryRole.Reviewer, "P-1"),
            member("fm", FactoryRole.FactoryManager), member("w1", FactoryRole.Worker, "P-1"),
        ))
        assertEquals(listOf("fm", "sm"), FactoryPage.managers(f).map { it.sessionId })
        assertEquals(listOf("P-1", "P-1", "P-2"), FactoryPage.workers(f).map { it.planId })
    }

    @Test fun `eta reads minutes left, minutes over, or idle time without an estimate`() {
        val min = 60_000L
        val left = FactoryPage.eta(member("w", FactoryRole.Worker, start = 0, end = 10 * min), 3 * min + 1)
        assertEquals(7L, (left as FactoryPage.Eta.Left).minutes)
        assertEquals(0.3f, left.fraction, 0.001f)
        assertEquals(FactoryPage.Eta.Over(4), FactoryPage.eta(member("w", FactoryRole.Worker, start = 0, end = 10 * min), 14 * min))
        assertEquals(FactoryPage.Eta.Over(1), FactoryPage.eta(member("w", FactoryRole.Worker, start = 0, end = 10 * min), 10 * min))
        assertEquals(FactoryPage.Eta.None(5), FactoryPage.eta(member("w", FactoryRole.Worker, last = min), 6 * min))
        assertEquals(FactoryPage.Eta.None(null), FactoryPage.eta(member("w", FactoryRole.Worker), 6 * min))
    }
}
