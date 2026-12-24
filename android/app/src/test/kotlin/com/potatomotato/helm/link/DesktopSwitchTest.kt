package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.TestScheduler
import com.potatomotato.helm.data.PlanDetail
import com.potatomotato.helm.data.PlanList
import com.potatomotato.helm.data.ProjectList
import com.potatomotato.helm.wire.MobileRecord
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the phone still holds after a link to the same computer, and after one to another. */
class DesktopSwitchTest {
    private val sent = mutableListOf<JSONObject>()
    private var desktop = "desk"
    private val client = HelmClient(
        send = { sent.add(JSONObject(String(it, Charsets.UTF_8))) },
        scheduler = TestScheduler(),
        broadcastQueue = { it.run() },
        broadcastDisk = { it.run() },
    ).also { it.linkedDesktop = { desktop } }

    private fun answer(method: String, result: String) {
        val id = sent.last { it.getString("method") == method }.getString("id")
        client.onInbound("""{"v":1,"id":"$id","t":"result","result":$result}""".toByteArray(Charsets.UTF_8))
    }

    private fun link(to: String) {
        client.onLinkLost()
        desktop = to
        client.onLinkUp()
    }

    private fun fill() {
        client.sessions.refreshSessions()
        answer("session_list", """{"seq":5,"epoch":"e","full":true,"sessions":[{"id":"s1","name":"work"}],"removed":[]}""")
        client.sessions.refreshFactories()
        answer("factory_summary", """[{"factoryId":"f1"}]""")
        client.plans.refreshPlans("/dir")
        answer("plan_summary", """[{"id":"p1","title":"T","status":"ready"}]""")
        client.plans.readPlan("p1")
        answer("plan_get", """{"id":"p1","title":"T","status":"ready"}""")
        client.workspace.refreshProjects()
        answer("project_list", """[{"id":"x","name":"X"}]""")
        client.broadcast.edit("notice for desk")
        client.sessions.chats.receive("desk", MobileRecord.Chat(sessionId = "s1", sessionName = "work", text = "hello", at = 1, seq = 1))
    }

    @Test
    fun `the same computer finds everything as it was`() {
        link("desk")
        fill()

        link("desk")

        assertEquals("s1", client.sessions.state.sessions.value.single().id)
        assertEquals("f1", client.sessions.factories.factories.value.single().factoryId)
        assertEquals("p1", client.plans.state.cachedPlans("/dir").single().id)
        assertEquals("notice for desk", client.broadcast.state.state.value.text)
    }

    @Test
    fun `another computer finds nothing of the last one, whose chats, unread counts and text stay`() {
        link("desk")
        fill()

        link("other")

        assertOnlyChatsAreLeft()

        link("desk")
        assertEquals("notice for desk", client.broadcast.state.state.value.text)
    }

    private fun assertOnlyChatsAreLeft() {
        assertTrue(client.sessions.state.sessions.value.isEmpty())
        assertEquals("the old list's cursor means nothing here", null, client.sessions.state.cursor)
        assertTrue(client.sessions.factories.factories.value.isEmpty())
        assertEquals(PlanList.Idle, client.plans.state.list.value)
        assertEquals(PlanDetail.Idle, client.plans.state.detail.value)
        assertTrue(client.plans.state.cachedPlans("/dir").isEmpty())
        assertEquals(ProjectList.Idle, client.workspace.projects.projects.value)
        assertEquals("", client.broadcast.state.state.value.text)
        assertEquals("hello", client.sessions.chats.thread("s1").single().text)
        assertEquals(1, client.sessions.chats.unreadCounts.value["s1"])
    }

    @Test
    fun `unpairing the computer whose data is held empties it, linked or not, and unpairing another does not`() {
        for (linked in listOf(true, false)) {
            link("desk")
            fill()
            if (!linked) client.onLinkLost()

            client.forgetDesktop("other")
            assertEquals("s1", client.sessions.state.sessions.value.single().id)
            assertEquals("notice for desk", client.broadcast.state.state.value.text)

            client.forgetDesktop("desk")
            assertOnlyChatsAreLeft()
        }

        link("desk")
        assertEquals("its unsent notice went with the pairing", "", client.broadcast.state.state.value.text)
    }

    @Test
    fun `the plan that was on screen is not asked of another computer`() {
        link("desk")
        client.planChat.show("p1", PlanChatClient.Surface.Chat)
        val reads = { sent.count { it.getString("method") == "__plan_chat_read__" } }
        link("desk")
        assertEquals("the same computer is asked again", 2, reads())

        link("other")
        client.onInbound("""{"v":1,"t":"changes","kind":"planChat","seq":1}""".toByteArray(Charsets.UTF_8))
        assertEquals(2, reads())
    }

    @Test
    fun `a held list proves a session gone only while it is up to date`() {
        link("desk")
        fill()
        val current = { client.sessions.state.current.value }
        assertTrue(current())

        // The app is away, so the notice is not followed by a fetch: a new session is not in the list yet.
        client.onInbound("""{"v":1,"t":"changes","kind":"sessions","seq":6}""".toByteArray(Charsets.UTF_8))
        assertFalse(current())
        client.sessions.refreshSessions()
        assertFalse("asked is not answered", current())
        answer("session_list", """{"seq":6,"epoch":"e","full":false,"sessions":[{"id":"s2","name":"new"}],"removed":[]}""")
        assertTrue(current())

        client.onLinkLost()
        assertFalse(current())
    }
}
