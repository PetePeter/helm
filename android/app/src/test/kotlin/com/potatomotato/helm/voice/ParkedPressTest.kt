package com.potatomotato.helm.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** A talk-key press waiting for Helm to come on screen. */
class ParkedPressTest {
    private val parked = ParkedPress()

    private fun park(target: String? = "s1", now: Long = 0, overLockScreen: Boolean = false) =
        parked.park(target, overLockScreen, now)

    @Test
    fun `opening Helm later starts no call`() {
        // The reported bug: Android blocked the press, the user opened Helm 7 s later and a call began.
        park()
        assertNull(parked.take(ticket = null, now = 7_000))
        // And that opening used the press up: its notification cannot start the call any more.
        val ticket = park(now = 10_000)
        assertNull(parked.take(ticket = null, now = 17_000))
        assertNull(parked.take(ticket, now = 17_001))
    }

    @Test
    fun `opening Helm right after the press starts the call once`() {
        park()
        assertEquals("s1", parked.take(ticket = null, now = 1_000)?.targetId)
        assertNull(parked.take(ticket = null, now = 1_001))
    }

    @Test
    fun `a blocked start that arrives with a later opening starts no call`() {
        // Android refuses to show Helm but still queues the start's intent for a living
        // MainActivity: opening Helm from the icon then delivered it, ticket and all.
        val start = park()
        parked.renew(start)
        assertNull(parked.take(start, now = 12_000))
        assertNull(parked.take(ticket = null, now = 12_001))
    }

    @Test
    fun `a blocked start's ticket does not stand in the way of an opening right after the press`() {
        val start = park()
        parked.renew(start)
        assertNull(parked.take(start, now = 2_000))
        assertEquals("s1", parked.take(ticket = null, now = 2_001)?.targetId)
    }

    @Test
    fun `a tap on the row starts the call, also when the blocked start arrives with it`() {
        val start = park(overLockScreen = true)
        val row = parked.renew(start)
        assertNotNull(row)
        parked.release()
        assertNull(parked.take(start, now = 12_000))
        assertEquals(
            ParkedPress.Taken("s1", overLockScreen = true, held = false),
            parked.take(row, now = 12_001),
        )
    }

    @Test
    fun `a ticket works once and not after its time`() {
        val used = park()
        parked.take(used, now = 1_000)
        assertNull(parked.take(used, now = 1_001))
        assertNull(parked.take(park(now = 20_000), now = 36_000))
    }

    @Test
    fun `a wrong ticket gets nothing and leaves the press to its owner`() {
        val ticket = park()
        assertNull(parked.take("forged", now = 100))
        assertEquals("s1", parked.take(ticket, now = 200)?.targetId)
    }

    @Test
    fun `a second press replaces the first`() {
        val first = park("s1")
        val second = park("s2", now = 1_000)
        // The first press's check comes after the second press: it must not post a row for it.
        assertNull(parked.renew(first))
        assertNull(parked.take(first, now = 1_100))
        assertEquals("s2", parked.take(second, now = 1_200)?.targetId)
        assertNull(parked.take(ticket = null, now = 1_300))
    }

    @Test
    fun `a key let go while the press waits opens the call muted`() {
        val ticket = park()
        parked.release()
        assertEquals(false, parked.take(ticket, now = 5_000)?.held)
        assertEquals(true, parked.take(park(now = 20_000), now = 20_500)?.held)
    }

    @Test
    fun `the lock screen pass goes with its press`() {
        assertEquals(true, parked.take(park(overLockScreen = true), now = 500)?.overLockScreen)
        park(overLockScreen = true, now = 10_000)
        assertNull(parked.take(ticket = null, now = 20_000))
        assertEquals(false, parked.take(park(now = 21_000), now = 21_100)?.overLockScreen)
    }
}
