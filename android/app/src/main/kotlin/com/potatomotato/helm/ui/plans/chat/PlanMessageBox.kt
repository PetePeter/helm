package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import com.potatomotato.helm.R
import com.potatomotato.helm.data.Draft
import com.potatomotato.helm.data.DraftStore
import com.potatomotato.helm.data.PlanChatWire
import com.potatomotato.helm.data.PrefsDraftStore
import com.potatomotato.helm.ui.chat.Composer
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing

/** One plan message box's text. Written through as it is typed, like the chat's own drafts. */
internal class PlanDraft(private val key: String, private val store: DraftStore, private val state: MutableState<TextFieldValue>) {
    var value: TextFieldValue
        get() = state.value
        set(next) {
            state.value = next
            store.save(key, Draft(next.text, next.selection.min))
        }

    /** Puts [text] back without losing what is being typed. */
    fun giveBack(text: String) {
        val next = listOf(value.text.trimEnd(), text).filter(String::isNotEmpty).joinToString("\n")
        value = TextFieldValue(next, TextRange(next.length))
    }
}

/** [key] is a plan's box, never a session id: the drafts share one store. */
@Composable
internal fun rememberPlanDraft(key: String): PlanDraft {
    val context = LocalContext.current
    val store = remember { PrefsDraftStore(context) }
    val field = rememberSaveable(key, stateSaver = TextFieldValue.Saver) {
        mutableStateOf(store.load(key)?.let { TextFieldValue(it.text, TextRange(it.caret)) } ?: TextFieldValue())
    }
    return remember(key, field) { PlanDraft(key, store, field) }
}

/**
 * [placeholder] says who gets the text, also while it is being typed.
 * [onSend] says whether the message was taken over; if not, the text stays in the box.
 */
@Composable
internal fun PlanMessageBox(draft: PlanDraft, placeholder: String, onSend: (String) -> Boolean) {
    val length = draft.value.text.trim().length
    // The empty box says it itself.
    if (draft.value.text.isNotEmpty()) BoxLine(placeholder, HelmColors.Dim)
    if (length > PlanChatWire.TEXT_MAX) {
        BoxLine(stringResource(R.string.plan_chat_too_long, length, PlanChatWire.TEXT_MAX), HelmColors.Danger)
    }
    // Another plan is another box: a held mic must not go on writing into it.
    key(draft) {
        Composer(
            draft = draft.value,
            onDraft = { draft.value = it },
            swap = null,
            onCall = null,
            onAttach = null,
            callable = false,
            placeholder = placeholder,
            submitAsPressed = true,
            onSend = { submitted ->
                val text = submitted.trim()
                if (text.isNotEmpty()) {
                    val taken = text.length <= PlanChatWire.TEXT_MAX && onSend(text)
                    // A dictated text may not be in the box yet, so a refusal puts it there.
                    draft.value = if (taken) TextFieldValue() else TextFieldValue(text, TextRange(text.length))
                }
            },
        )
    }
}

/** A line on top of the message box. */
@Composable
private fun BoxLine(text: String, color: Color) {
    Text(
        text = text,
        color = color,
        style = MaterialTheme.typography.labelMedium,
        modifier = Modifier
            .fillMaxWidth()
            .background(HelmColors.Surface)
            .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Xs),
    )
}

/** Where the message box would be, when the user cannot write here. */
@Composable
internal fun NoMessageBox(textRes: Int) {
    Text(
        text = stringResource(textRes),
        color = HelmColors.Dim,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier
            .fillMaxWidth()
            .background(HelmColors.Surface)
            .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Md),
    )
}
