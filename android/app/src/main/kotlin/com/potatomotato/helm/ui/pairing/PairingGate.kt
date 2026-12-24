package com.potatomotato.helm.ui.pairing

import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.link.PairingState

/**
 * The home screen, or the pairing step that interrupts it.
 *
 * A computer this phone knows links again without leaving the home screen, so everything on it stays:
 * open sheets, typed text, the keyboard. The home screen carries the link state itself, which is also
 * why Idle has no page of its own.
 *
 * A new pairing, the six digits and a failure REMOVE the home screen instead of covering it. An open
 * dialog is a window of its own and would lie on top of the digits.
 *
 * [paired] are the computers this phone has a key for. The home screen of one that was unpaired is over.
 */
@Composable
internal fun PairingGate(
    state: PairingState,
    paired: Set<String>,
    home: @Composable () -> Unit,
    interruption: @Composable (PairingState) -> Unit,
) {
    val holder = rememberSaveableStateHolder()
    val owner = rememberSaveable(saver = HomeOwner.Saver) { HomeOwner() }
    owner.follow(state, paired)?.let(holder::removeState)
    val interrupts = when (state) {
        PairingState.Idle, is PairingState.Linked -> false
        is PairingState.Handshaking -> state.newPairing
        is PairingState.Comparing, is PairingState.Failure -> true
    }
    if (interrupts) interruption(state) else holder.SaveableStateProvider(owner.key, home)
}

/**
 * Whose home screen it is. Another computer gets a fresh one, and so does every new pairing
 * and every unpairing.
 *
 * Not snapshot state: it is derived from the pairing state while composing, and must be right in
 * that same composition.
 */
private class HomeOwner(private var desktopId: String? = null, private var generation: Int = 0) {
    private var comparing = false

    val key: String get() = "home-$generation"

    /** Takes the newest state; returns the key of a home screen that is over, if it ended one. */
    fun follow(state: PairingState, paired: Set<String>): String? {
        val confirmed = comparing && state is PairingState.Linked
        comparing = state is PairingState.Comparing
        if (state !is PairingState.Linked) {
            // Checked without a link only: a new pairing is Linked a moment before the list has it.
            if (desktopId == null || desktopId in paired) return null
            desktopId = null
            return key.also { generation++ }
        }
        // No owner yet: a cold start, whose home screen may already hold a tapped notification.
        val other = desktopId != null && desktopId != state.desktopId
        desktopId = state.desktopId
        if (!confirmed && !other) return null
        return key.also { generation++ }
    }

    companion object {
        val Saver = listSaver<HomeOwner, String>(
            save = { listOf(it.desktopId.orEmpty(), it.generation.toString()) },
            restore = { HomeOwner(it[0].ifEmpty { null }, it[1].toInt()) },
        )
    }
}

/**
 * The link as the home screen may show it. The transport says Linked before the computer has proven
 * who it is, and until then nothing can be sent.
 */
internal fun provenLink(transport: LinkState, pairing: PairingState): LinkState =
    if (transport == LinkState.Linked && pairing !is PairingState.Linked) LinkState.Connecting else transport
