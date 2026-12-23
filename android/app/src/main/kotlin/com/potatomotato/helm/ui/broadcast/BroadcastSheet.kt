package com.potatomotato.helm.ui.broadcast

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.BroadcastPhase
import com.potatomotato.helm.data.BroadcastPreview
import com.potatomotato.helm.data.BroadcastResult
import com.potatomotato.helm.data.BroadcastSkip
import com.potatomotato.helm.data.BroadcastState
import com.potatomotato.helm.ui.chat.ComposerMic
import com.potatomotato.helm.ui.chat.rememberDictation
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.HelmIcons
import com.potatomotato.helm.ui.components.keepsTapsFromScrim
import com.potatomotato.helm.ui.components.PrimaryButton
import com.potatomotato.helm.ui.components.SCRIM_ALPHA
import com.potatomotato.helm.ui.keyboard.LocalKeyboardFocusState
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

internal data class BroadcastActions(
    val onText: (String) -> Unit,
    /** Sends, or repeats a notice whose answer is missing. */
    val onSend: () -> Unit,
    /** Count the recipients again after that failed. */
    val onRefresh: () -> Unit,
    /** Put the sheet away and keep the notice. */
    val onHide: () -> Unit,
    /** Put the sheet away and forget the notice. */
    val onDrop: () -> Unit,
)

/** The header's way in. */
@Composable
internal fun BroadcastButton(onClick: () -> Unit, compact: Boolean) {
    val shape = RoundedCornerShape(HelmRadius.Sm)
    val description = stringResource(R.string.broadcast_title)
    Box(
        modifier = Modifier
            .size(if (compact) COMPACT_BUTTON else BUTTON)
            .clip(shape)
            .background(HelmColors.AccentTint)
            .border(HelmSize.Hairline, HelmColors.Accent, shape)
            .clickable(onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Icon(HelmIcons.Megaphone, contentDescription = null, tint = HelmColors.Accent, modifier = Modifier.size(HelmSize.Icon))
    }
}

/** Write one notice and send it to every root session: a bottom sheet on a phone, [centred] on a tablet. */
@Composable
internal fun BroadcastSheet(state: BroadcastState, actions: BroadcastActions, centred: Boolean) {
    val keyboardFocus = LocalKeyboardFocusState.current
    DisposableEffect(keyboardFocus) {
        keyboardFocus?.registerInWindowModal()
        onDispose { keyboardFocus?.unregisterInWindowModal() }
    }
    BackHandler(onBack = actions.onHide)

    val shape = if (centred) RoundedCornerShape(HelmRadius.Md)
    else RoundedCornerShape(topStart = HelmRadius.Sheet, topEnd = HelmRadius.Sheet)
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(HelmColors.Bg.copy(alpha = SCRIM_ALPHA))
            .clickable(onClick = actions.onHide),
        contentAlignment = if (centred) Alignment.Center else Alignment.BottomCenter,
    ) {
        Column(
            modifier = Modifier
                .then(if (centred) Modifier.padding(HelmSpacing.Gutter).widthIn(max = DIALOG_WIDTH) else Modifier)
                .fillMaxWidth()
                .clip(shape)
                .background(HelmColors.Surface2)
                .border(HelmSize.Hairline, HelmColors.Line, shape)
                .keepsTapsFromScrim()
                .padding(HelmSpacing.Lg),
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Lg),
        ) {
            BroadcastBody(state, actions)
        }
    }
}

@Composable
private fun androidx.compose.foundation.layout.ColumnScope.BroadcastBody(state: BroadcastState, actions: BroadcastActions) {
    val editable = state.phase == BroadcastPhase.Edit
    var draft by remember { mutableStateOf(TextFieldValue(state.text, TextRange(state.text.length))) }
    val onDraft: (TextFieldValue) -> Unit = {
        draft = it
        actions.onText(it.text)
    }
    val dictation = rememberDictation(
        draft = draft,
        onDraft = onDraft,
        // Unlike a chat turn, letting go of the mic only fills the box: this goes to everyone.
        onSubmit = { onDraft(TextFieldValue(it, TextRange(it.length))) },
    )

    // Only this part scrolls, so the buttons stay above an open keyboard.
    Column(
        modifier = Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Md),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs)) {
            Line(stringResource(R.string.broadcast_title), HelmColors.Txt, MaterialTheme.typography.titleLarge)
            Line(stringResource(R.string.broadcast_subtitle), HelmColors.Dim)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(HelmRadius.Sm))
                .background(HelmColors.Surface)
                .border(HelmSize.Hairline, if (editable) HelmColors.Accent else HelmColors.Line, RoundedCornerShape(HelmRadius.Sm))
                .padding(HelmSpacing.Md),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
        ) {
            val label = stringResource(R.string.broadcast_title)
            BasicTextField(
                value = draft,
                onValueChange = onDraft,
                enabled = editable,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = if (editable) HelmColors.Txt else HelmColors.Dim),
                cursorBrush = SolidColor(HelmColors.Accent),
                modifier = Modifier.weight(1f).heightIn(min = TEXT_MIN_HEIGHT).semantics { contentDescription = label },
            )
            if (editable) ComposerMic(dictation, onSlideUp = null)
        }
        if (editable) dictation.message?.let { Line(stringResource(it), HelmColors.Danger) }

        if (editable) Recipients(state.preview, state.previewError)
        if (state.phase == BroadcastPhase.Sending) Line(stringResource(R.string.chat_sending), HelmColors.Txt)
        state.result?.let { ResultLines(it) }
        state.error?.let { Line(it, HelmColors.Danger) }
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm, Alignment.End),
    ) {
        val fitted = Modifier.width(IntrinsicSize.Max)
        when (state.phase) {
            BroadcastPhase.Edit -> {
                GhostButton(stringResource(R.string.broadcast_cancel), actions.onDrop, fitted, contentColor = HelmColors.Txt)
                if (state.preview == null && state.previewError != null) {
                    PrimaryButton(stringResource(R.string.broadcast_try_again), actions.onRefresh, fitted)
                } else {
                    PrimaryButton(
                        text = stringResource(R.string.broadcast_send, state.preview?.recipients?.size ?: 0),
                        onClick = actions.onSend,
                        modifier = fitted,
                        // A dictation still running would lose its last words.
                        enabled = state.canSend && !dictation.listening,
                    )
                }
            }
            // It is out: the sheet can be put away, the notice cannot be called back.
            BroadcastPhase.Sending ->
                GhostButton(stringResource(R.string.broadcast_close), actions.onHide, fitted, contentColor = HelmColors.Txt)
            BroadcastPhase.Unanswered -> {
                GhostButton(stringResource(R.string.broadcast_cancel), actions.onDrop, fitted, contentColor = HelmColors.Txt)
                PrimaryButton(stringResource(R.string.broadcast_try_again), actions.onSend, fitted)
            }
            BroadcastPhase.Finished -> PrimaryButton(stringResource(R.string.broadcast_close), actions.onDrop, fitted)
        }
    }
}

@Composable
private fun Recipients(preview: BroadcastPreview?, error: String?) {
    var namesShown by rememberSaveable { mutableStateOf(false) }
    if (preview == null) {
        if (error == null) Line(stringResource(R.string.broadcast_checking), HelmColors.Dim) else Line(error, HelmColors.Danger)
        return
    }
    val count = preview.recipients.size
    Row(verticalAlignment = Alignment.CenterVertically) {
        Line(
            text = if (count == 0) stringResource(R.string.broadcast_nobody)
            else pluralStringResource(R.plurals.broadcast_goes_to, count, count),
            color = HelmColors.Txt,
            modifier = Modifier.weight(1f),
        )
        if (count > 0) {
            Line(
                text = stringResource(if (namesShown) R.string.broadcast_hide_names else R.string.broadcast_show_names),
                color = HelmColors.Accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(HelmRadius.Sm))
                    .clickable { namesShown = !namesShown }
                    .padding(vertical = HelmSpacing.Sm),
            )
        }
    }
    if (namesShown && count > 0) {
        val shape = RoundedCornerShape(HelmRadius.Sm)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(HelmColors.Surface, shape)
                .border(HelmSize.Hairline, HelmColors.Separator, shape)
                .padding(HelmSpacing.Md),
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Md),
        ) {
            for (recipient in preview.recipients) {
                Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                    Line(recipient.name, HelmColors.Txt, modifier = Modifier.weight(1f), maxLines = 1)
                    Line(
                        stringResource(if (recipient.factoryManager) R.string.broadcast_factory_manager else R.string.broadcast_session),
                        HelmColors.Dim,
                    )
                }
            }
        }
    }
    if (preview.skipped.isNotEmpty()) {
        val reasons = preview.skipped.map { (skip, skippedCount) -> stringResource(skip.labelRes, skippedCount) }
        Line(stringResource(R.string.broadcast_skipped, reasons.joinToString(", ")), HelmColors.Dim)
    }
}

@Composable
private fun ResultLines(result: BroadcastResult) {
    Column(verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs)) {
        val sent = result.sent.size
        if (sent > 0) Line(pluralStringResource(R.plurals.broadcast_sent, sent, sent), HelmColors.Txt)
        if (result.busy > 0) Line(stringResource(R.string.broadcast_busy, result.busy), HelmColors.Txt)
        if (result.unconfirmed > 0) Line(stringResource(R.string.broadcast_unconfirmed, result.unconfirmed), HelmColors.Txt)
        if (result.stillSending > 0) Line(stringResource(R.string.broadcast_still_sending, result.stillSending), HelmColors.Txt)
        if (result.nobodyLeft) Line(stringResource(R.string.broadcast_nobody_left), HelmColors.Txt)
        if (result.failed.isNotEmpty()) {
            Line(stringResource(R.string.broadcast_failed, result.failed.size), HelmColors.Danger)
            for (failure in result.failed) Line("${failure.name}: ${failure.error}", HelmColors.Dim)
        }
    }
}

@Composable
private fun Line(
    text: String,
    color: Color,
    style: TextStyle = MaterialTheme.typography.bodyMedium,
    modifier: Modifier = Modifier,
    maxLines: Int = Int.MAX_VALUE,
) {
    Text(text = text, color = color, style = style, modifier = modifier, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

private val BroadcastSkip.labelRes: Int
    get() = when (this) {
        BroadcastSkip.Frozen -> R.string.broadcast_skip_frozen
        BroadcastSkip.AtPrompt -> R.string.broadcast_skip_at_prompt
        BroadcastSkip.NotAiChat -> R.string.broadcast_skip_shell
        BroadcastSkip.FactoryMember -> R.string.broadcast_skip_factory
        BroadcastSkip.ChildSession -> R.string.broadcast_skip_child
        BroadcastSkip.Helper -> R.string.broadcast_skip_helper
        BroadcastSkip.Operator -> R.string.broadcast_skip_operator
        BroadcastSkip.RemotePeer -> R.string.broadcast_skip_remote
        BroadcastSkip.NotRunning -> R.string.broadcast_skip_not_running
        BroadcastSkip.CliExited -> R.string.broadcast_skip_exited
        BroadcastSkip.NotReady -> R.string.broadcast_skip_not_ready
        BroadcastSkip.Other -> R.string.broadcast_skip_other
    }

private val BUTTON = 36.dp
private val COMPACT_BUTTON = 32.dp
private val DIALOG_WIDTH = 520.dp
private val TEXT_MIN_HEIGHT = 68.dp
