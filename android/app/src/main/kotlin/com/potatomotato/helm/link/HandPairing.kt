package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * HandPairing — a Bluetooth pairing the user started by hand on this phone.
 *
 * Over Bluetooth the computer calls the phone, so nothing on the wire says whether a caller wants to
 * pair or to link again. The user's tap says it: while this is open, a Bluetooth link gets no stored
 * key and can only end in the six digits. Nothing but [start] opens it, least of all a failed key
 * proof, or anyone nearby could lead the user from a broken link into a new pairing.
 *
 * It also keeps the phone from dialling its known computers: Wi-Fi outranks Bluetooth, so such a link
 * would take the line in the middle of a pairing. That is why every way out ends in [onEnded].
 */
class HandPairing(
    private val scheduler: ChannelScheduler,
    /** Must go on while the phone sleeps, which the scheduler may not. */
    private val now: () -> Long,
    /**
     * The pairing came to nothing: hang up and search again. The caller cannot see that it is over and
     * would hold the Bluetooth line for minutes.
     */
    private val onEnded: () -> Unit = {},
) {
    private val lock = Any()
    private val _open = MutableStateFlow(false)
    val open: StateFlow<Boolean> = _open.asStateFlow()

    private var deadline = 0L
    private var timer: Cancellable? = null
    private var link: Link? = null

    /** No further link: the digits were shown once, the user left, or the time is up. */
    private var closing = false

    /** One Bluetooth link that arrived while the pairing was open. */
    inner class Link internal constructor(private val close: () -> Unit) {
        internal var digits = false
            private set

        /** One look at digits per tap, so nobody can keep offering new ones. */
        fun digitsShown() = synchronized(lock) {
            if (link !== this) return
            digits = true
            closing = true
            // The user gets the full time to compare, but nobody can hold the line for ever.
            arm()
        }

        fun ended() {
            synchronized(lock) {
                if (link !== this) return
                link = null
                // Without digits it was not the computer the user means, so the next one may try.
                if (!closing) return
            }
            end()
        }

        internal fun overdue() = close()
    }

    /** The user asked for it. A second tap starts the time again. */
    fun start() = synchronized(lock) {
        link = null
        closing = false
        arm()
        _open.value = true
    }

    /** Null when no pairing is open: that link uses the stored key, whatever is started later. */
    fun takeLink(close: () -> Unit): Link? = synchronized(lock) {
        if (!_open.value || closing || now() >= deadline) return null
        Link(close).also { link = it }
    }

    /** Whether automatic dials must wait. */
    fun holdsLine(): Boolean {
        val overdue = synchronized(lock) { _open.value && link == null && now() >= deadline }
        if (overdue) end()
        return _open.value
    }

    /** The user went elsewhere. A link already being made may finish; no other one starts. */
    fun leave() {
        val idle = synchronized(lock) {
            closing = true
            link == null
        }
        if (idle) end()
    }

    /** Over, now. Nothing when none is open. */
    fun end() {
        if (close()) onEnded()
    }

    /** Over because something better took its place, so there is nothing to search for. */
    fun settle() {
        close()
    }

    private fun close(): Boolean = synchronized(lock) {
        if (!_open.value) return false
        timer?.cancel()
        timer = null
        _open.value = false
        link = null
        true
    }

    /** Caller holds [lock]. */
    private fun arm() {
        timer?.cancel()
        deadline = now() + LIMIT_MS
        timer = scheduler.schedule(LIMIT_MS, ::timeUp)
    }

    private fun timeUp() {
        val overdue = synchronized(lock) { link?.takeIf { it.digits } }
        // Closing the link ends the pairing; a handshake without digits has a limit of its own.
        if (overdue != null) overdue.overdue() else leave()
    }

    companion object {
        /** As long as the desktop's own (`PAIRING_TTL_MS`). */
        const val LIMIT_MS = 5 * 60_000L
    }
}
