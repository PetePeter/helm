package com.potatomotato.helm.ui.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * Whether a thread keeps its newest line in view. Following only happens from
 * the bottom: someone who scrolled up is READING, and nothing but their own new
 * message or the jump button may take their place away.
 */
internal class ChatFollow(
    startsAtEnd: Boolean,
    /** The newest row when the thread opened: already there, so not a new send. */
    private var tailKey: String?,
) {
    var following by mutableStateOf(startsAtEnd)
        private set

    /** A scroll came to rest, or a jump landed. */
    fun settled(atEnd: Boolean) {
        following = atEnd
    }

    /** The newest row is new or grew. True = go to the end. */
    fun onTail(key: String, fromPhone: Boolean): Boolean {
        val ownSend = fromPhone && key != tailKey
        tailKey = key
        return following || ownSend
    }

    /** The thread got a new height. Only a shrink hides the newest lines. True = go to the end. */
    fun onHeight(before: Int, now: Int): Boolean = following && now < before
}
