package com.potatomotato.helm.ui.pairing

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalView

/**
 * The screen stays on while this is on screen. A pairing needs the user at the computer, and a screen
 * that goes dark counts as leaving the app, which ends the pairing (see HandPairing).
 */
@Composable
internal fun KeepScreenOn() {
    val view = LocalView.current
    DisposableEffect(view) {
        view.keepScreenOn = true
        onDispose { view.keepScreenOn = false }
    }
}
