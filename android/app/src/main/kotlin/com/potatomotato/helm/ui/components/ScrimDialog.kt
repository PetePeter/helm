package com.potatomotato.helm.ui.components

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.key.onPreviewKeyEvent
import com.potatomotato.helm.ui.keyboard.LocalKeyboardFocusState
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/** How dark the app goes behind anything asking a question. One value, app-wide. */
const val SCRIM_ALPHA = 0.72f

/**
 * A question asked over the screen it interrupts.
 *
 * The chrome — scrim, dismiss-on-scrim-tap, the card that swallows its own taps
 * — is the same every time and is exactly the part that is dangerous to get
 * subtly wrong: a card that lets a tap fall through to the scrim cancels the
 * dialog under the user's finger. So it is written once here and the callers
 * supply only the question and its answers.
 *
 * Deliberately NOT a Material Dialog: this app draws its own surfaces from
 * [HelmColors], and a platform dialog arrives with its own fill and elevation
 * that no token here can reach.
 */
@Composable
fun ScrimDialog(
    title: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    /** Said quietly under the title, when the choice needs a consequence spelled out. */
    body: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val keyboardFocus = LocalKeyboardFocusState.current
    DisposableEffect(keyboardFocus) {
        keyboardFocus?.registerInWindowModal()
        onDispose { keyboardFocus?.unregisterInWindowModal() }
    }
    // Back answers the question; without this it moves the screen behind and what was typed here is lost.
    BackHandler(onBack = onDismiss)

    Box(
        modifier = modifier
            .fillMaxSize()
            .backKeySkipsFocus()
            .background(HelmColors.Bg.copy(alpha = SCRIM_ALPHA))
            // Tapping the darkness around the card is the cancel.
            .clickable(onClick = onDismiss),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(HelmSpacing.Gutter)
                .clip(RoundedCornerShape(HelmRadius.Md))
                .background(HelmColors.Surface)
                .border(HelmSize.Hairline, HelmColors.Line, RoundedCornerShape(HelmRadius.Md))
                .keepsTapsFromScrim()
                // A phone on its side, with or without the keyboard, is lower than most forms.
                .verticalScroll(rememberScrollState())
                .padding(HelmSpacing.Lg),
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Md),
        ) {
            Text(text = title, color = HelmColors.Txt, style = MaterialTheme.typography.titleMedium)
            if (body != null) {
                Text(text = body, color = HelmColors.Dim, style = MaterialTheme.typography.bodyMedium)
            }
            content()
        }
    }
}

/**
 * Compose spends a Back key on moving the focus from a text field to the scrim around it, which
 * looks like nothing happened. Here the key goes straight to the back dispatcher, as the gesture
 * does, so the topmost handler answers it: not always this dialog, and not always by closing.
 * The keyboard still comes first; it takes the key before the app sees it.
 */
private fun Modifier.backKeySkipsFocus(): Modifier = composed {
    val dispatcher = LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
    val press = remember { BackPress() }
    onPreviewKeyEvent { event ->
        val key = event.nativeKeyEvent
        if (dispatcher == null || key.keyCode != KeyEvent.KEYCODE_BACK) return@onPreviewKeyEvent false
        if (key.action == KeyEvent.ACTION_DOWN) {
            press.down = true
        } else if (key.action == KeyEvent.ACTION_UP && press.down) {
            // An up without its down belongs to whatever took the down, such as a dialog just closed.
            press.down = false
            if (!key.isCanceled) dispatcher.onBackPressed()
        }
        true
    }
}

private class BackPress(var down: Boolean = false)

/**
 * A full-width text answer inside a [ScrimDialog].
 *
 * [enabled] draws the label back to [HelmColors.Faint] rather than removing it:
 * an answer that vanishes when it is not available leaves the user wondering
 * what they did, and one that stays bright trains tapping through it.
 */
@Composable
fun DialogAction(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    /** Accent for the answer the user came to give; Dim for the ordinary ones. */
    emphasised: Boolean = true,
) {
    Text(
        text = text,
        color = when {
            !enabled -> HelmColors.Faint
            emphasised -> HelmColors.Accent
            else -> HelmColors.Dim
        },
        style = MaterialTheme.typography.labelLarge,
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(HelmRadius.Md))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(vertical = HelmSpacing.Md),
    )
}
