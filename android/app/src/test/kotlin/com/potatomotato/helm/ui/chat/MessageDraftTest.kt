package com.potatomotato.helm.ui.chat

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import com.potatomotato.helm.data.Draft
import com.potatomotato.helm.data.MemoryDraftStore
import com.potatomotato.helm.data.attachToDraft
import org.junit.Assert.assertEquals
import org.junit.Test

/** The open chat's box while other screens write to the same stored draft. */
class MessageDraftTest {
    private val store = MemoryDraftStore()
    private val box = MessageDraft("s1", store, mutableStateOf(TextFieldValue()))

    private fun type(text: String) { box.value = TextFieldValue(text, TextRange(text.length)) }
    private fun shareFile() = store.save("s1", attachToDraft(store.load("s1"), "C:/inbox/a.txt"))

    @Test
    fun `a file shared into the open chat shows in its empty box`() {
        shareFile()
        box.takeInStored()

        assertEquals("[file] C:/inbox/a.txt ", box.value.text)
    }

    @Test
    fun `a file shared under half-typed text joins it, and the next key keeps both`() {
        type("look at ")
        shareFile()
        box.takeInStored()
        type(box.value.text + "x")

        assertEquals("look at [file] C:/inbox/a.txt x", store.load("s1")?.text)
    }

    @Test
    fun `half-typed text is all there after leaving and coming back`() {
        type("half a thou")
        type("half a thought")
        box.value = box.value.copy(selection = TextRange(4))
        box.takeInStored()

        assertEquals(TextFieldValue("half a thought", TextRange(4)), box.value)
        assertEquals(Draft("half a thought", 4), store.load("s1"))
    }

    @Test
    fun `words the store does not have are kept beside what it has`() {
        val shown = MessageDraft("s1", store, mutableStateOf(TextFieldValue("typed")))
        store.save("s1", Draft("[file] a.txt", 12))
        shown.takeInStored()

        assertEquals("typed\n[file] a.txt", shown.value.text)
    }

    @Test
    fun `an empty store does not empty the box`() {
        val shown = MessageDraft("s1", store, mutableStateOf(TextFieldValue("typed")))
        shown.takeInStored()

        assertEquals("typed", shown.value.text)
    }
}
