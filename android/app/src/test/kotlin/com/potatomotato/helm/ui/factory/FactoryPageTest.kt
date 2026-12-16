package com.potatomotato.helm.ui.factory

import com.potatomotato.helm.data.FactoryAsk
import com.potatomotato.helm.data.FactoryRole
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

    @Test fun `progress is done over total, clamped, and zero when nothing is planned`() {
        assertEquals(2f / 3f, FactoryPage.progress(factory("a", 2, 3)), 0.0001f)
        assertEquals(0f, FactoryPage.progress(factory("a", 0, 0)), 0f)
        assertEquals(1f, FactoryPage.progress(factory("a", 5, 3)), 0f)
    }
}
