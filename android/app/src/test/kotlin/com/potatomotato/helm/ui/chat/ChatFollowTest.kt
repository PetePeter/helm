package com.potatomotato.helm.ui.chat

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatFollowTest {

    @Test
    fun `the keyboard leaves a scrolled-up thread where it is`() {
        val follow = ChatFollow(startsAtEnd = true, tailKey = "a")
        follow.settled(atEnd = false)

        assertFalse(follow.onHeight(before = 1000, now = 600))
    }

    @Test
    fun `the keyboard keeps the newest message in view at the bottom`() {
        val follow = ChatFollow(startsAtEnd = true, tailKey = "a")

        assertTrue(follow.onHeight(before = 1000, now = 600))
        assertFalse(follow.onHeight(before = 600, now = 1000))
    }

    @Test
    fun `scrolled up only an own new message goes to the end`() {
        val follow = ChatFollow(startsAtEnd = false, tailKey = "a")

        assertFalse(follow.onTail("reply", fromPhone = false))
        assertTrue(follow.onTail("mine", fromPhone = true))
    }

    @Test
    fun `reopening scrolled up stays put when the last message is an own one`() {
        val follow = ChatFollow(startsAtEnd = false, tailKey = "mine")

        assertFalse(follow.onTail("mine", fromPhone = true))
    }
}
