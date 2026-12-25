package com.potatomotato.helm.voice

import com.potatomotato.helm.notify.mintTicket
import java.security.SecureRandom

/**
 * The talk key's press, waiting for Helm to come on screen: only an app on
 * screen may start the microphone, and Android may refuse to bring Helm forward.
 *
 * It must not wait for long. A press Android blocked used to stay parked for
 * good, and the call then started whenever Helm was next opened.
 *
 * A ticket does not prove that the press opened Helm: a start Android blocks still
 * hands its intent to a living MainActivity, which gets it at the next opening,
 * whatever caused that. So once the start counts as blocked, [renew] gives the
 * press a new ticket for [com.potatomotato.helm.notify.PttPrompt] alone. Only a tap
 * there gets the long window; any other opening may be about something else.
 */
class ParkedPress(
    private val myKey: MyKeyPairDecoder = MyKeyPairDecoder(),
    private val random: SecureRandom = SecureRandom(),
) {
    /**
     * What the press asked for. [targetId] null: only to open Helm. [held]: the key is
     * still down, so the call may open the mic; from the row only when that is sure.
     */
    data class Taken(val targetId: String?, val overLockScreen: Boolean, val held: Boolean)

    /** [row]: its ticket is the notification's, no longer the start's. */
    private class Press(val ticket: String, val at: Long, val taken: Taken, val row: Boolean = false)

    private var press: Press? = null

    /** Park a new press, replacing any earlier one. Returns its one-shot ticket. */
    @Synchronized
    fun park(targetId: String?, overLockScreen: Boolean, now: Long): String {
        val ticket = mintTicket(random)
        press = Press(ticket, now, Taken(targetId, overLockScreen, held = true))
        return ticket
    }

    /** The key was let go while the press waits: its call opens muted. */
    @Synchronized
    fun release() {
        press = press?.let { Press(it.ticket, it.at, it.taken.copy(held = false), it.row) }
    }

    /**
     * Helm was opened: the press, once, or null when it is too old. A wrong
     * [ticket] is a blocked start's, or not ours (MainActivity is exported),
     * and changes nothing.
     *
     * The row is tapped seconds after the press, so its call opens muted unless the
     * key is surely down: a mic that is on with the key up is worse than a second press.
     */
    @Synchronized
    fun take(ticket: String?, now: Long): Taken? {
        val parked = press ?: return null
        if (ticket != null && ticket != parked.ticket) return null
        press = null
        val window = if (ticket == null) OPEN_WINDOW_MS else TICKET_WINDOW_MS
        if (now - parked.at > window) return null
        val tapped = parked.row && ticket != null
        if (!tapped || !myKey.heldUnsurely) return parked.taken
        myKey.openedMuted()
        return parked.taken.copy(held = false)
    }

    /**
     * The start that carried [ticket] was blocked: the same press under a new
     * ticket, and the old one is dead. Null when that press no longer waits.
     */
    @Synchronized
    fun renew(ticket: String): String? {
        val blocked = press?.takeIf { it.ticket == ticket } ?: return null
        val renewed = mintTicket(random)
        press = Press(renewed, blocked.at, blocked.taken, row = true)
        return renewed
    }

    @Synchronized
    fun clear() {
        press = null
    }

    companion object {
        /** Helm opened some other way: long enough for a press and an icon tap that belong together. */
        const val OPEN_WINDOW_MS = 3_000L

        /** A tap on the press's notification, which leaves the shade with it. */
        const val TICKET_WINDOW_MS = 15_000L
    }
}
