package com.potatomotato.helm.ui.components

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput

/**
 * For a card on a scrim that closes when tapped: a tap on the card itself stays with the card.
 *
 * An empty `pointerInput` block does not do this. It consumes nothing, so the scrim behind it still
 * takes every touch the card's own controls left alone. An empty `clickable` would stop the tap, but
 * it adds an unlabeled no-op node to the accessibility tree.
 */
internal fun Modifier.keepsTapsFromScrim(): Modifier = pointerInput(Unit) { detectTapGestures {} }
