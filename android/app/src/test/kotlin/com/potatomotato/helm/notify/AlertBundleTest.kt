package com.potatomotato.helm.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertBundleTest {

    private fun row(session: String, at: Long, artifacts: Boolean = false) =
        AlertBundle.Row(at.toInt(), AlertBundle.GROUP, isSummary = false, postedAtMs = at, sessionId = session, artifacts = artifacts)

    /** Newer than every chat row on purpose: neither may ever be taken for a chat. */
    private val linked = AlertBundle.Row(1, null, isSummary = false, postedAtMs = 900, sessionId = null)
    private val summary = AlertBundle.Row(2, AlertBundle.GROUP, isSummary = true, postedAtMs = 901, sessionId = null)

    @Test
    fun `a tap on the bundle opens the newest chat, whatever order the system lists the rows in`() {
        val alpha = row("alpha", 100)
        val bravo = row("bravo", 200)

        assertEquals("bravo", AlertBundle.open(listOf(linked, alpha, summary, bravo))?.target?.sessionId)
        assertEquals("bravo", AlertBundle.open(listOf(bravo, summary, alpha, linked))?.target?.sessionId)
    }

    @Test
    fun `the target follows a row that is replaced, and falls back when the newest is read`() {
        val bravo = row("bravo", 200)
        val alphaAgain = row("alpha", 300)

        assertEquals("alpha", AlertBundle.open(listOf(summary, bravo, alphaAgain))?.target?.sessionId)
        assertEquals("bravo", AlertBundle.open(listOf(summary, bravo))?.target?.sessionId)
    }

    @Test
    fun `a newest artifact row opens that session's artifacts`() {
        assertEquals(
            PendingOpen.Target("bravo", artifacts = true),
            AlertBundle.open(listOf(row("alpha", 100), summary, row("bravo", 200, artifacts = true)))?.target,
        )
    }

    @Test
    fun `a newest plan answer opens that plan`() {
        assertEquals(
            PendingOpen.Target("bravo", artifacts = false, planId = "p1"),
            AlertBundle.open(listOf(row("alpha", 100), summary, row("bravo", 200).copy(planId = "p1")))?.target,
        )
    }

    @Test
    fun `without a chat row there is no target and the summary has to go`() {
        assertNull(AlertBundle.open(listOf(linked, summary)))
        assertTrue(AlertBundle.isAbandoned(listOf(linked, summary)))
        // Cancelling a summary takes its rows with it, so one unread row must keep it.
        assertFalse(AlertBundle.isAbandoned(listOf(linked, summary, row("alpha", 100))))
    }

    /** After a restart nobody else takes the opened row down, and it would stay "the newest" for ever. */
    @Test
    fun `opening the newest takes only its own row, and the summary only with the last one`() {
        val alpha = row("alpha", 100)
        val bravo = row("bravo", 200)

        val first = AlertBundle.open(listOf(linked, summary, alpha, bravo))
        assertEquals(bravo.id, first?.rowId)
        assertEquals(false, first?.dropSummary)

        val last = AlertBundle.open(listOf(linked, summary, alpha))
        assertEquals(alpha.id, last?.rowId)
        assertEquals(true, last?.dropSummary)
    }
}
