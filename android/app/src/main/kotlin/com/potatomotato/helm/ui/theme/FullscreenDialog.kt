package com.potatomotato.helm.ui.theme

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

/**
 * A dialog over the whole screen. A dialog is its own window, so [HelmTheme]'s
 * root padding never reaches it: the insets are consumed here, in the theme
 * package that owns them, or edge controls land under the system bars.
 */
@Composable
fun FullscreenDialog(dismiss: () -> Unit, content: @Composable BoxScope.() -> Unit) {
    Dialog(dismiss, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize().background(HelmColors.Bg).safeDrawingPadding(), content = content)
    }
}
