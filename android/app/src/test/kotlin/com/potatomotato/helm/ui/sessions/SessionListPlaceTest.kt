package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.ui.sessions.SessionListPlace.VisibleRow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionListPlaceTest {

    /** Rows a..h, left with d, e and f on screen. */
    private val visible = listOf(VisibleRow(3, "d"), VisibleRow(4, "e"), VisibleRow(5, "f"))

    private fun correction(order: String, offset: Int = 10) =
        SessionListPlace.correction(visible, offset, order.map { it.toString() })

    @Test
    fun `the first visible row moving to the top does not take the list along`() {
        assertEquals(3, correction("dabcefgh"))
    }

    @Test
    fun `with two rows on screen the one that moved does not win`() {
        val two = visible.take(2)

        assertEquals(3, SessionListPlace.correction(two, 10, "dabcefgh".map { it.toString() }))
    }

    @Test
    fun `rows added above need no correction because the list follows its first row`() {
        assertNull(correction("xyabcdefgh"))
    }

    @Test
    fun `the first visible row closing leaves the others in place`() {
        assertEquals(2, correction("abcefgh"))
    }

    @Test
    fun `a list left at the top stays at the top when a group arrives above`() {
        val top = listOf(VisibleRow(0, "a"), VisibleRow(1, "b"))

        assertEquals(0, SessionListPlace.correction(top, 0, listOf("x", "y", "a", "b")))
    }
}
