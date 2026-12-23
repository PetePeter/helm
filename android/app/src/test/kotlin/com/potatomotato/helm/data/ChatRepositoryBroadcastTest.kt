package com.potatomotato.helm.data

import com.potatomotato.helm.notify.AlertRouter
import com.potatomotato.helm.notify.FakeNotificationPort
import com.potatomotato.helm.wire.MobileEnvelope
import com.potatomotato.helm.wire.MobileRecord
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The user's broadcast as it comes back in each recipient's chat, from the desktop's real bytes. */
class ChatRepositoryBroadcastTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun repository() =
        ChatRepository().apply { useChatStore(FileChatStore(File(temp.root, "chats.json")) { it.run() }) }

    @Test
    fun `the marker reaches the thread as the user's own message and survives a restart`() {
        repository().receive("desk", record(""","broadcast":true"""))

        val row = repository().thread("s1").single()

        assertTrue(row.broadcast)
        assertTrue(row.fromPhone)
    }

    @Test
    fun `an older desktop without the marker, or a malformed one, is a normal message`() {
        assertFalse(record("").broadcast)
        assertFalse(record(""","broadcast":"true"""").broadcast)
    }

    @Test
    fun `the user's own notice neither counts as unread nor buzzes`() {
        val chats = repository()
        val port = FakeNotificationPort()
        val alerts = AlertRouter().also { it.port = port }
        val notice = record(""","broadcast":true""")

        chats.receive("desk", notice)
        alerts.onMessage(notice)

        assertNull(chats.unreadCounts.value["s1"])
        assertTrue(port.calls.isEmpty())
    }

    private fun record(extra: String) = MobileEnvelope.decode(
        """{"v":1,"t":"chat","sessionId":"s1","sessionName":"work","text":"notice","at":5,"seq":1,"originId":"broadcast:abcdefgh"$extra}"""
            .toByteArray(Charsets.UTF_8),
    ) as MobileRecord.Chat
}
