package com.potatomotato.helm.ui.control

import org.junit.Assert.assertEquals
import org.junit.Test

/** Which rows the live Terminal tab follows, so its text stays in sight above the keyboard. */
class FollowedRowsTest {
    @Test
    fun `the view ends at the last text or at a lower cursor, and a full screen is left whole`() {
        val short = listOf("$ ls", "", "a.txt", "", "  ", "")
        assertEquals(listOf("$ ls", "", "a.txt"), followedRows(short, cursorRow = 2))
        // An older desktop does not say where the cursor is.
        assertEquals(listOf("$ ls", "", "a.txt"), followedRows(short, cursorRow = null))
        assertEquals(short.take(5), followedRows(short, cursorRow = 4))

        // A full-screen CLI: the cursor in its box, the status row below it.
        val full = listOf("title", "", "> box", "status")
        assertEquals(full, followedRows(full, cursorRow = 2))

        assertEquals(listOf("", ""), followedRows(listOf("", "", ""), cursorRow = 1))
        assertEquals(emptyList<String>(), followedRows(listOf("", ""), cursorRow = null))
    }
}
