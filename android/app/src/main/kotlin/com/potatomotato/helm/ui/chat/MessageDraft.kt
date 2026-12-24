package com.potatomotato.helm.ui.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.potatomotato.helm.data.Draft
import com.potatomotato.helm.data.DraftStore
import com.potatomotato.helm.data.PrefsDraftStore

/**
 * One message box's text. Every change is stored as it is made: a draft only earns its keep if the
 * app dying mid-sentence costs nothing, and it leaves no typed text that only the screen knows.
 */
internal class MessageDraft(private val key: String, private val store: DraftStore, private val state: MutableState<TextFieldValue>) {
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

    /**
     * Takes in what was stored from outside this box: a file shared from another app joins the stored
     * draft while the chat may be open underneath. Unread, the next key would write over it.
     * Should the stored text lack the words on screen, both are kept.
     */
    fun takeInStored() {
        val stored = store.load(key) ?: return
        if (stored.text == value.text) return
        if (value.text.trimEnd() in stored.text) value = stored.toField() else giveBack(stored.text)
    }
}

private fun Draft.toField() = TextFieldValue(text, TextRange(caret))

/** [key] is a session id, or a plan's box ("plan:…"): the drafts share one store. */
@Composable
internal fun rememberMessageDraft(key: String): MessageDraft {
    val context = LocalContext.current
    val store = remember { PrefsDraftStore(context) }
    val field = rememberSaveable(key, stateSaver = TextFieldValue.Saver) {
        mutableStateOf(store.load(key)?.toField() ?: TextFieldValue())
    }
    val draft = remember(key, field) { MessageDraft(key, store, field) }
    LifecycleResumeEffect(draft) {
        draft.takeInStored()
        onPauseOrDispose { }
    }
    return draft
}
