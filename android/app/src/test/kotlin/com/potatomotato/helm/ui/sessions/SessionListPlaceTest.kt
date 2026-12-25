package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.ui.sessions.SessionListPlace.Spot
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
    fun `a place keeps its row with and without an item over the rows`() {
        val place = Spot(12, 30)
        assertEquals(Spot(13, 30), SessionListPlace.inList(place, above = 1))
        assertEquals(place, SessionListPlace.inRows(Spot(13, 30), above = 1))
        assertEquals(place, SessionListPlace.inRows(SessionListPlace.inList(place, above = 0), above = 0))
    }

    @Test
    fun `at the top the item over the rows shows, and scrolling inside it hides no row`() {
        assertEquals(Spot(0, 0), SessionListPlace.inList(Spot(0, 0), above = 1))
        assertEquals(Spot(0, 0), SessionListPlace.inRows(Spot(0, 300), above = 1))
    }

    @Test
    fun `a list left at the top stays at the top when a group arrives above`() {
        val top = listOf(VisibleRow(0, "a"), VisibleRow(1, "b"))

        assertEquals(0, SessionListPlace.correction(top, 0, listOf("x", "y", "a", "b")))
    }
}
