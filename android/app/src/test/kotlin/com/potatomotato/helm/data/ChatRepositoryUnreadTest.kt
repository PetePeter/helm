package com.potatomotato.helm.data

import com.potatomotato.helm.wire.MobileRecord
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The unread counter — what counts, what never counts, and what clears it.
 * Real repository, real store, no fakes beyond the store being memory-only.
 */
class ChatRepositoryUnreadTest {

    @Test
    fun `an inbound message for a session nobody is reading counts as unread`() {
        val store = MemoryUnreadStore()
        val repository = ChatRepository(store)

        repository.receive(DESK, chat(text = "ping", sessionId = "s1"))

        assertEquals(1, repository.unreadCounts.value["s1"])
        // And it lands in the store, so a process death cannot lose the badge.
        assertEquals(mapOf("s1" to 1), store.counts())
    }

    @Test
    fun `a message landing in the thread the user is reading does not count`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.reading("s1")

        repository.receive(DESK, chat(text = "still here", sessionId = "s1"))

        assertTrue(repository.unreadCounts.value.isEmpty())
    }

    @Test
    fun `opening a thread clears the count it arrived with`() {
        val store = MemoryUnreadStore()
        val repository = ChatRepository(store)
        repository.receive(DESK, chat(text = "one", sessionId = "s1"))
        repository.receive(DESK, chat(text = "two", sessionId = "s1"))

        repository.reading("s1")

        assertTrue(repository.unreadCounts.value.isEmpty())
        assertTrue(store.counts().isEmpty())
    }

    @Test
    fun `leaving a thread does not resurrect a cleared count`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.receive(DESK, chat(text = "hello", sessionId = "s1"))
        repository.reading("s1")

        repository.reading(null)

        assertTrue(repository.unreadCounts.value.isEmpty())
    }

    @Test
    fun `two sessions count independently and markRead touches only the one it names`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.receive(DESK, chat(text = "alpha", sessionId = "s1"))
        repository.receive(DESK, chat(text = "beta", sessionId = "s2"))
        repository.receive(DESK, chat(text = "beta again", sessionId = "s2"))

        repository.markRead("s2")

        assertEquals(1, repository.unreadCounts.value["s1"])
        assertEquals(null, repository.unreadCounts.value["s2"])
    }

    @Test
    fun `an outgoing message never counts as unread`() {
        val repository = ChatRepository(MemoryUnreadStore())

        repository.sending("s1", "carry on", at = 10)

        assertTrue(repository.unreadCounts.value.isEmpty())
    }

    @Test
    fun `the user's own words from another device are in the thread but never unread`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.receive(DESK, chat(text = "from the desk").copy(seq = 1, originId = "desktop:t1"))
        repository.receive(DESK, chat(text = "from the tablet").copy(seq = 3, originId = "tablet:c1"))
        // A replayed gap below the cursor takes the other counting path.
        repository.receive(DESK, chat(text = "missed").copy(seq = 2, originId = "desktop:t2", replay = true))

        assertEquals(listOf("from the desk", "missed", "from the tablet"), repository.thread("s1").map { it.text })
        assertTrue(repository.unreadCounts.value.isEmpty())

        repository.receive(DESK, chat(text = "the reply").copy(seq = 4))
        assertEquals(1, repository.unreadCounts.value["s1"])
    }

    @Test
    fun `counts survive a restart by starting from what the store remembers`() {
        val store = MemoryUnreadStore()
        store.setCount("s1", 4)

        val repository = ChatRepository(store)

        assertEquals(4, repository.unreadCounts.value["s1"])
    }

    @Test
    fun `a store that remembers nothing starts every session at zero`() {
        val repository = ChatRepository(MemoryUnreadStore())

        assertTrue(repository.unreadCounts.value.isEmpty())
        assertEquals(0, repository.unreadCounts.value["never-seen"] ?: 0)
    }

    private fun chat(text: String, at: Long = 10, sessionId: String = "s1") =
        MobileRecord.Chat(sessionId = sessionId, sessionName = "work", text = text, at = at)

    private fun ChatRepository.hear(sessionId: String, planId: String? = null) =
        receive(DESK, chat(text = "said", sessionId = sessionId).copy(planId = planId))

    @Test
    fun `an answer in a plan counts once, and seeing the plan reads only its answers`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.hear("s1", planId = "p1")
        repository.hear("s1")
        repository.hear("s1", planId = "p2")
        repository.hear("s2", planId = "p1")
        assertEquals(mapOf("s1" to 3, "s2" to 1), repository.unreadCounts.value)

        repository.readingPlan("p1")
        repository.hear("s1", planId = "p1")

        assertEquals(mapOf("s1" to 2), repository.unreadCounts.value)
        repository.readingPlan(null)
        repository.hear("s1", planId = "p1")
        assertEquals(3, repository.unreadCounts.value["s1"])
    }

    @Test
    fun `a session's own chat reads its answers too, so the plan takes nothing off later messages`() {
        val repository = ChatRepository(MemoryUnreadStore())
        repository.hear("s1", planId = "p1")
        repository.reading("s1")
        repository.reading(null)
        repository.hear("s1")

        repository.readingPlan("p1")

        assertEquals(1, repository.unreadCounts.value["s1"])
    }

    @Test
    fun `counts of an app that knew no plan part stay complete, and the part survives a restart`() {
        val store = MemoryUnreadStore()
        store.setCount("s1", 4)
        val updated = ChatRepository()
        updated.useUnreadStore(store)
        updated.readingPlan("p1")
        updated.readingPlan(null)
        assertEquals(4, updated.unreadCounts.value["s1"])
        updated.hear("s1", planId = "p1")

        val restarted = ChatRepository()
        restarted.useUnreadStore(store)
        assertEquals(5, restarted.unreadCounts.value["s1"])
        restarted.readingPlan("p1")

        assertEquals(4, restarted.unreadCounts.value["s1"])
    }
}
