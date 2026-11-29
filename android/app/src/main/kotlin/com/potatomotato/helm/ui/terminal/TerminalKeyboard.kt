package com.potatomotato.helm.ui.terminal

/**
 * The Terminal tab's extra keys, as the sequence tokens the desktop's parser
 * already knows. [label] is what the pill shows.
 */
enum class TerminalKey(val label: String, internal val token: String) {
    Esc("Esc", "Esc"),
    Tab("Tab", "Tab"),
    Up("↑", "Up"),
    Backspace("⌫", "Backspace"),
    Enter("⏎", "Enter"),
    ShiftTab("⇧Tab", "Shift+Tab"),
    Left("←", "Left"),
    Down("↓", "Down"),
    Right("→", "Right"),
    Delete("Del", "Delete"),
    CtrlC("^C", "Ctrl+C"),
}

/**
 * Turns Terminal tab input into sequence syntax and hands it to [emit].
 *
 * Ctrl is a latch, not a held key — a phone has no second finger free for a
 * chord. Armed, it combines with exactly the next key or typed letter, then
 * releases. Typed text is literal: braces are doubled so a draft containing
 * `{Enter}` types those characters rather than pressing the key.
 */
class TerminalKeyboard(private val emit: (String) -> Unit) {
    var ctrl: Boolean = false
        private set

    fun toggleCtrl() {
        ctrl = !ctrl
    }

    fun press(key: TerminalKey) {
        val chord = ctrl && '+' !in key.token
        ctrl = false
        emit(if (chord) "{Ctrl+${key.token}}" else "{${key.token}}")
    }

    /**
     * A character just typed into the draft. True when the armed Ctrl consumed
     * it as a chord — the caller then drops it from the draft.
     */
    fun typed(text: String): Boolean {
        val char = text.singleOrNull()?.takeIf { ctrl && it.isLetterOrDigit() } ?: return false
        ctrl = false
        emit("{Ctrl+${char.uppercaseChar()}}")
        return true
    }

    /** Send submits, like a chat send: the literal text, then Enter. Empty is a bare Enter. */
    fun send(text: String) {
        emit(text.replace("{", "{{").replace("}", "}}") + "{Enter}")
    }
}
