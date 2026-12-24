package com.potatomotato.helm.ui.pairing

import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import com.potatomotato.helm.link.PairingState

/**
 * The home screen, or the pairing step that interrupts it.
 *
 * EVERY reconnect passes through [PairingState.Handshaking], so the home screen
 * leaves and returns whenever the link blinks. Its saveable state is held here
 * meanwhile, or the user would lose the open chat and the list's place with it.
 *
 * Idle and Linked both show the home screen: it carries the link state itself,
 * so "no desktop yet" is a state of the real screen, not a separate placeholder.
 */
@Composable
internal fun PairingGate(
    state: PairingState,
    home: @Composable () -> Unit,
    interruption: @Composable (PairingState) -> Unit,
) {
    val holder = rememberSaveableStateHolder()
    when (state) {
        PairingState.Idle, is PairingState.Linked -> holder.SaveableStateProvider("home", home)
        else -> interruption(state)
    }
}
