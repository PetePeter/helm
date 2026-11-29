package com.potatomotato.helm.ui.terminal

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalKeyboardTest {
    private val sent = mutableListOf<String>()
    private val keyboard = TerminalKeyboard { sent += it }

    @Test
    fun `key row taps become sequence tokens`() {
        listOf(TerminalKey.Up, TerminalKey.Enter, TerminalKey.Backspace, TerminalKey.ShiftTab, TerminalKey.CtrlC)
            .forEach(keyboard::press)

        assertEquals(listOf("{Up}", "{Enter}", "{Backspace}", "{Shift+Tab}", "{Ctrl+C}"), sent)
    }

    @Test
    fun `ctrl latches for exactly one typed letter`() {
        keyboard.toggleCtrl()
        assertTrue(keyboard.ctrl)

        assertTrue(keyboard.typed("c"))
        assertFalse(keyboard.ctrl)
        assertFalse(keyboard.typed("c"))

        assertEquals(listOf("{Ctrl+C}"), sent)
    }

    @Test
    fun `ctrl then a key row arrow sends the chord and releases`() {
        keyboard.toggleCtrl()
        keyboard.press(TerminalKey.Up)
        keyboard.press(TerminalKey.Up)

        assertEquals(listOf("{Ctrl+Up}", "{Up}"), sent)
    }

    @Test
    fun `tapping ctrl twice disarms it`() {
        keyboard.toggleCtrl()
        keyboard.toggleCtrl()

        assertFalse(keyboard.typed("c"))
        assertTrue(sent.isEmpty())
    }

    @Test
    fun `sent text is literal with braces escaped, then submitted`() {
        keyboard.send("fix {Enter} it}")

        assertEquals(listOf("fix {{Enter}} it}}{Enter}"), sent)
    }

    @Test
    fun `sending an empty draft presses enter`() {
        keyboard.send("")

        assertEquals(listOf("{Enter}"), sent)
    }
}
