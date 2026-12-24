package com.potatomotato.helm.ui.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import com.potatomotato.helm.R
import com.potatomotato.helm.data.Draft
import com.potatomotato.helm.data.Snapshot
import com.potatomotato.helm.data.attachToDraft
import androidx.compose.ui.text.TextRange
import com.potatomotato.helm.ui.chat.Composer
import com.potatomotato.helm.ui.chat.ComposerSwap
import com.potatomotato.helm.ui.components.HelmIcons
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.control.Placeholder
import com.potatomotato.helm.ui.control.Tail
import com.potatomotato.helm.ui.control.followedRows
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSpacing
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight

/**
 * The session's terminal as a place: the live-read screen, a row of the keys
 * a phone keyboard lacks, and the Chat composer kept to one row.
 *
 * The screen is xterm's render, re-read by HelmHomeEffects while this tab
 * shows — never a stream, so the link pays only while someone is looking.
 * Input goes out as sequence syntax through [onInput].
 */
@Composable
internal fun TerminalScreen(
    snapshot: Snapshot,
    onInput: (String) -> Unit,
    onChat: () -> Unit,
    onAttach: ((insert: (path: String) -> Unit) -> Unit)?,
    placeholder: String = stringResource(R.string.terminal_placeholder),
) {
    // The actions are rebuilt on every recomposition — each poll is one — so
    // the keyboard must outlive them or an armed Ctrl would silently reset.
    val latestInput by rememberUpdatedState(onInput)
    val keyboard = remember { TerminalKeyboard { latestInput(it) } }
    var ctrl by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf(TextFieldValue()) }

    Column(modifier = Modifier.fillMaxSize().background(HelmColors.Bg)) {
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when (snapshot) {
                is Snapshot.Lines -> Tail(followedRows(snapshot.lines, snapshot.cursorRow), follow = true)
                is Snapshot.Failed -> Placeholder(snapshot.message, HelmColors.Danger)
                is Snapshot.Loading -> Placeholder(stringResource(R.string.snapshot_loading, snapshot.lines))
                Snapshot.Idle -> Unit
            }
        }
        if (snapshot is Snapshot.Lines && snapshot.stale) {
            Text(
                text = stringResource(R.string.terminal_stale),
                color = HelmColors.Danger,
                style = MaterialTheme.typography.labelMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().background(HelmColors.Surface).padding(HelmSpacing.Xs),
            )
        }
        Hairline()
        KeyRows(
            ctrl = ctrl,
            onCtrl = { keyboard.toggleCtrl(); ctrl = keyboard.ctrl },
            onKey = { keyboard.press(it); ctrl = keyboard.ctrl },
        )
        Composer(
            draft = draft,
            onDraft = { next ->
                // An armed Ctrl takes the next typed letter as its chord.
                val grewByOne = next.text.length == draft.text.length + 1 && next.selection.start > 0
                val typed = if (grewByOne) next.text.substring(next.selection.start - 1, next.selection.start) else ""
                if (grewByOne && keyboard.typed(typed)) ctrl = keyboard.ctrl else draft = next
            },
            swap = ComposerSwap(HelmIcons.Chat, R.string.session_tab_chat, onChat),
            onCall = null,
            voice = false,
            // The uploaded file's path lands at the caret, as it does in Chat.
            onAttach = onAttach?.let { attach ->
                {
                    attach { path ->
                        val next = attachToDraft(Draft(draft.text, draft.selection.min), path)
                        draft = TextFieldValue(next.text, TextRange(next.caret))
                    }
                }
            },
            onSend = { text ->
                keyboard.send(text)
                draft = TextFieldValue()
            },
            allowEmpty = true,
            placeholder = placeholder,
        )
    }
}

/** Pills shorter than a touch target: the screen above is what the tab is for. */
private val KEY_HEIGHT = 34.dp
private val KEY_BORDER = 1.5.dp
// Single glyphs (arrows, ⌫, ⏎) render thin at text size; they get a larger size to read at a glance.
private val KEY_TEXT_SIZE = 15.sp
private val KEY_GLYPH_SIZE = 20.sp

/** Two rows of pills in the composer's accent. An armed Ctrl fills. */
@Composable
private fun KeyRows(ctrl: Boolean, onCtrl: () -> Unit, onKey: (TerminalKey) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(HelmColors.Surface)
            .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            listOf(TerminalKey.Esc, TerminalKey.Tab, TerminalKey.Up, TerminalKey.Backspace).forEach { key ->
                KeyPill(key.label, on = false, modifier = Modifier.weight(1f)) { onKey(key) }
            }
            KeyPill(stringResource(R.string.terminal_ctrl), on = ctrl, modifier = Modifier.weight(1f), onClick = onCtrl)
            KeyPill(TerminalKey.Enter.label, on = false, modifier = Modifier.weight(1f)) { onKey(TerminalKey.Enter) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            listOf(TerminalKey.ShiftTab, TerminalKey.Left, TerminalKey.Down, TerminalKey.Right, TerminalKey.CtrlC, TerminalKey.Delete)
                .forEach { key -> KeyPill(key.label, on = false, modifier = Modifier.weight(1f)) { onKey(key) } }
        }
    }
}

@Composable
private fun KeyPill(label: String, on: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(HelmRadius.Pill)
    // Filled while the finger is down; the key acts on release, so sliding off cancels.
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val filled = on || pressed
    Box(
        modifier = modifier
            .heightIn(min = KEY_HEIGHT)
            .clip(shape)
            .background(if (filled) HelmColors.Accent else HelmColors.Bg)
            .border(KEY_BORDER, HelmColors.Accent, shape)
            .clickable(interactionSource = interaction, indication = null, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (filled) HelmColors.OnAccent else HelmColors.Accent,
            fontSize = if (label.length == 1 && !label[0].isLetterOrDigit()) KEY_GLYPH_SIZE else KEY_TEXT_SIZE,
            fontWeight = FontWeight.Bold,
        )
    }
}
