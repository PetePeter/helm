package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.BytePipe
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.crypto.RefusalCode
import com.potatomotato.helm.crypto.SecureChannel
import com.potatomotato.helm.crypto.SecureChannelListener
import com.potatomotato.helm.data.PskStore
import com.potatomotato.helm.log.HelmLog
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.ConcurrentHashMap

/** What the pairing screen is showing. */
sealed interface PairingState {
    /** No desktop on the line. */
    data object Idle : PairingState

    /**
     * A handshake is in flight. [newPairing] is false while this phone may already hold the
     * computer's key: that link comes back by itself, so nothing needs to interrupt the user.
     */
    data class Handshaking(val newPairing: Boolean) : PairingState

    /**
     * Screen 5: the user compares [sas] with the six digits on the desktop.
     * [confirmed] once they said yes here and the desktop's user has not yet.
     */
    data class Comparing(val desktopId: String, val sas: String, val confirmed: Boolean = false) : PairingState

    /** Authenticated and usable. */
    data class Linked(val desktopId: String) : PairingState

    /** Something the user can act on: a failure page, until it is dismissed or a link works. */
    sealed interface Failure : PairingState

    /** The two ends cannot talk, as a version mismatch. [message] is ready to show. */
    data class Failed(val message: String) : Failure

    /** Confirmed here, but the link ended before the desktop's user confirmed too. Nothing was stored. */
    data class NotConfirmed(val desktopId: String) : Failure

    /** [desktopId] keeps failing to prove that it holds the key this phone has stored for it. */
    data class KeyMismatch(val desktopId: String) : Failure
}

/**
 * PairingController — the phone's link lifecycle above the crypto.
 *
 * It owns exactly three decisions: which PSK to offer, what the screen shows,
 * and whether a completed handshake is written to disk. Everything else belongs
 * either below it (in [SecureChannel]) or above it (in the UI), and keeping it
 * free of Android types is what lets all three be tested on the JVM.
 *
 * A key is stored only when BOTH users confirmed the digits, in either order: a
 * key only one end has makes every later handshake fail. Anything else persists
 * NOTHING. That is the whole reason the store is touched here, after both
 * verdicts, and never inside the channel.
 */
class PairingController(
    private val store: PskStore,
    private val machineId: String,
    private val scheduler: ChannelScheduler,
    private val onInbound: (ByteArray) -> Unit = {},
    /**
     * The link just became usable (handshake done AND SAS confirmed). Fired on
     * BOTH paths to [PairingState.Linked] — a first pairing and every reconnect
     * — because the client's link-up work must run whichever way the link
     * arrived. Empty by default so existing wiring and tests compile untouched.
     */
    private val onLinked: () -> Unit = {},
    private val hand: HandPairing = HandPairing(scheduler, now = { 0L }),
    private val openChannel: (
        pipe: BytePipe,
        listener: SecureChannelListener,
        pskFor: (String) -> ByteArray?,
    ) -> SecureChannel = { pipe, listener, pskFor ->
        SecureChannel(
            pipe = pipe,
            machineId = machineId,
            listener = listener,
            scheduler = scheduler,
            pskFor = pskFor,
        )
    },
) : SecureChannelListener {
    private val _state = MutableStateFlow<PairingState>(PairingState.Idle)
    val state: StateFlow<PairingState> = _state.asStateFlow()

    /** The user confirms on the main thread while the desktop's proof arrives on the pipe's. */
    private val lock = Any()

    @Volatile private var channel: SecureChannel? = null

    /** Set while the link belongs to a pairing the user started over Bluetooth. */
    @Volatile private var handLink: HandPairing.Link? = null

    /** The key of the pairing this phone's user confirmed, until the desktop's user did too. */
    private var unstored: Unstored? = null

    private class Unstored(val desktopId: String, val psk: ByteArray) {
        /** The desktop was told of the confirm here. Before that it cannot store its half. */
        var announced = false
    }

    /** Failed key proofs in a row, per desktop. Several, because the desktop may try another phone's key first. */
    private val failedProofs = ConcurrentHashMap<String, Int>()

    /**
     * The wire protocol the live link negotiated — 0 with no link. The upload
     * surface greys from THIS (a protocol-3 desktop links fine and simply has no
     * upload half), so it must be readable without asking the channel.
     */
    val protocolVersion: Int
        get() = channel?.negotiatedVersion ?: 0

    /**
     * Run a handshake over a freshly linked pipe. Replaces any previous one.
     *
     * [pairAfresh] only when the user asked to pair on this very link: a stored key is then not
     * offered, so a computer that lost its half can be paired again. The stored key stays until
     * the new one replaces it.
     *
     * A link [overBluetooth] was opened by the computer, so there it depends on [HandPairing]. It is
     * decided here, once: a pairing started or ended during the handshake changes nothing for this link.
     */
    fun attach(pipe: BytePipe, pairAfresh: Boolean = false, overBluetooth: Boolean = false) {
        HelmLog.i(HelmLog.CHANNEL, "handshake beginning on a fresh link")
        channel?.close("replaced by a new link")
        lateinit var opened: SecureChannel
        val byHand = if (overBluetooth) hand.takeLink { opened.close("the pairing took too long") } else null
        handLink = byHand
        val passOver = pairAfresh || byHand != null
        // Who is calling is known only once the computer has said so; with no key at all it can only be new.
        // A known one may call during a pairing by hand and fail; that must not take the page away.
        val newPairing = pairAfresh || store.pairedMachineIds().isEmpty()
        // A link that comes back by itself must not wipe a failure nobody has read yet.
        if (newPairing || _state.value !is PairingState.Failure) {
            _state.value = PairingState.Handshaking(newPairing)
        }
        opened = openChannel(pipe, this) { desktopId -> storedKey(desktopId).takeUnless { passOver } }
        channel = opened
        opened.start()
    }

    /** The channel asks this as soon as the computer has named itself, before any proof. */
    private fun storedKey(desktopId: String): ByteArray? {
        val key = store.load(desktopId)
        if (key == null) _state.value = PairingState.Handshaking(newPairing = true)
        return key
    }

    /**
     * The user's verdict on the six digits. `true` stores the PSK once the
     * desktop's user has confirmed too, and is the ONLY way to a stored one;
     * `false` closes the link and leaves the store untouched.
     */
    fun confirm(matches: Boolean) {
        val live = channel ?: return
        if (!matches) {
            live.confirmSas(false)
            return
        }
        val mine = synchronized(lock) {
            val asked = _state.value as? PairingState.Comparing ?: return
            if (channel !== live || asked.confirmed) return
            // Taken now: a channel that closes drops its keys.
            val psk = runCatching { live.pairingPsk }.getOrNull() ?: return
            _state.value = asked.copy(confirmed = true)
            Unstored(asked.desktopId, psk).also { unstored = it }
        }
        HelmLog.i(HelmLog.CHANNEL, "SAS confirmed here for ${mine.desktopId}")
        try {
            live.confirmSas(true)
            // The desktop's proof that this user confirmed; see SecureChannel.peerAccepted.
            live.sendPing()
        } catch (e: IllegalStateException) {
            HelmLog.w(HelmLog.CHANNEL, "the channel closed during SAS confirmation; nothing was persisted")
            return
        }
        storeIfBothConfirmed { mine.announced = true }
    }

    /** Both ends reach this in either order; only the later one stores. */
    private fun storeIfBothConfirmed(first: () -> Unit = {}) {
        synchronized(lock) {
            first()
            val live = channel ?: return
            val both = unstored?.takeIf { it.announced && live.peerAccepted } ?: return
            store.save(both.desktopId, both.psk)
            unstored = null
            HelmLog.i(HelmLog.CHANNEL, "both ends confirmed; the pairing with ${both.desktopId} is now stored")
            showLinked(both.desktopId)
        }
        // Outside the lock: this may send, and a send that fails closes the channel, which needs the lock.
        onLinked()
    }

    private fun showLinked(desktopId: String) {
        hand.settle()
        failedProofs.remove(desktopId)
        _state.value = PairingState.Linked(desktopId)
    }

    /** Abort the in-flight handshake without changing the stored pairings. */
    fun cancel() {
        // Their own choice, so it is not reported back to them as a failure.
        synchronized(lock) { unstored = null }
        hand.end()
        channel?.close("pairing cancelled by the user")
    }

    /**
     * Clear a failure the user has read, so the screen is not a dead end.
     *
     * Deliberately narrow: only a [PairingState.Failure] is cleared, because a
     * dismiss that could also wipe a live SAS prompt or a working link would be
     * a way to lose state the user never asked to lose.
     */
    fun dismissFailure() {
        if (_state.value is PairingState.Failure) _state.value = PairingState.Idle
    }

    /** Send one application message. False when there is no usable link. */
    fun send(message: ByteArray): Boolean {
        val live = channel ?: return false
        if (_state.value !is PairingState.Linked) return false
        return try {
            live.send(message)
            true
        } catch (e: Exception) {
            HelmLog.w(HelmLog.CHANNEL, "the channel refused a send: ${e.javaClass.simpleName}")
            false
        }
    }

    /** Drop a pairing. The next connection from that desktop asks for the SAS again. */
    fun forget(desktopId: String) {
        store.forget(desktopId)
        failedProofs.remove(desktopId)
        val live = channel ?: return
        // Also one that is still proving itself: it would end up linked with a key this phone just dropped.
        if (live.peerMachine == desktopId && _state.value !is PairingState.Comparing) live.close("pairing revoked")
    }

    override fun onEstablished(channel: SecureChannel) {
        // The SAS DIGITS are never logged, only whether they are being asked for.
        HelmLog.i(
            HelmLog.CHANNEL,
            "channel established with ${channel.peerMachine}; " +
                "SAS confirmation required: ${channel.sasConfirmationRequired}",
        )
        if (channel.sasConfirmationRequired) {
            handLink?.digitsShown()
            _state.value = PairingState.Comparing(channel.peerMachine, channel.sas)
        } else {
            showLinked(channel.peerMachine)
            onLinked()
        }
    }

    override fun onPeerAccepted() = storeIfBothConfirmed()

    /**
     * One failure is retried quietly. After [PROOF_FAILURES_SHOWN] in a row the user has to act, and is
     * told once: a dismissed page stays away until this desktop has linked again. The key is never
     * dropped here, or anyone claiming that desktop's name could undo a pairing.
     */
    override fun onProofFailed(desktopId: String) {
        val inARow = (failedProofs[desktopId] ?: 0) + 1
        failedProofs[desktopId] = inARow
        HelmLog.w(HelmLog.CHANNEL, "$desktopId failed its key proof, $inARow in a row")
        if (inARow == PROOF_FAILURES_SHOWN) _state.value = PairingState.KeyMismatch(desktopId)
    }

    override fun onMessage(plaintext: ByteArray) {
        HelmLog.v(HelmLog.CHANNEL) { "decrypted an application message of ${plaintext.size} bytes" }
        onInbound(plaintext)
    }

    override fun onRefused(code: RefusalCode, message: String) {
        HelmLog.w(HelmLog.CHANNEL, "the handshake was refused: $code")
        // The message already names both sides and says which one to update;
        // rewriting it here would fork the wording from the desktop's.
        _state.value = PairingState.Failed(message)
    }

    override fun onClosed(reason: String) {
        HelmLog.i(HelmLog.CHANNEL, "the channel closed: $reason")
        synchronized(lock) {
            channel = null
            val lost = unstored
            unstored = null
            when {
                lost != null -> _state.value = PairingState.NotConfirmed(lost.desktopId)
                // The failure is already on screen; anything else is just a link that went away.
                _state.value !is PairingState.Failure -> _state.value = PairingState.Idle
            }
        }
        // Outside the lock: this may start the search for the old computers again.
        val byHand = handLink
        handLink = null
        byHand?.ended()
    }

    private companion object {
        const val PROOF_FAILURES_SHOWN = 5
    }
}
