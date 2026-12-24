package com.potatomotato.helm.link

import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.MemoryPlanChatStore
import com.potatomotato.helm.data.PlanAnswered
import com.potatomotato.helm.data.PlanChatEntry
import com.potatomotato.helm.data.PlanChatRepository
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.data.PlanSend
import com.potatomotato.helm.data.Snapshot
import com.potatomotato.helm.data.minutesLeft
import com.potatomotato.helm.link.PlanChatClient.Surface
import com.potatomotato.helm.ui.Destination
import com.potatomotato.helm.ui.HelmHomeState
import com.potatomotato.helm.ui.plans.chat.PlanTab
import com.potatomotato.helm.ui.watchedTerminal
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The real client and repository over a fake wire: what Helm receives, and what the screen would draw. */
class PlanChatClientTest {
    private val sent = mutableListOf<JSONObject>()
    private var linked = true
    private val store = MemoryPlanChatStore()
    private var client = newClient()

    private fun newClient() = HelmClient(
        send = { bytes -> linked.also { if (it) sent += JSONObject(String(bytes, Charsets.UTF_8)) } },
        now = { 1_700_000_000_000L },
        scheduler = object : ChannelScheduler {
            override fun schedule(delayMs: Long, action: () -> Unit) = Cancellable { }
        },
        planChats = PlanChatRepository(store),
    )

    private val held: PlanConversation get() = client.planChat.state.of(PLAN)

    @Test
    fun `a badge stays after sending and goes back to Everyone when its session leaves`() {
        client.planChat.show(PLAN, Surface.Chat)
        answer(view(members = listOf("a", "b")))
        client.planChat.state.pick(PLAN, PlanChatTarget.Session("b"))

        client.planChat.send(PLAN, held.target, "b", "Look at the log")
        assertEquals(mapOf("kind" to "session", "sessionId" to "b"), params().getJSONObject("target").toMap())
        answer("""{"entryId":"x"}""")
        answer(view(members = listOf("a", "b")))
        assertEquals(PlanChatTarget.Session("b"), held.target)

        // Remembered per plan, also by the next start of the app.
        client = newClient()
        assertEquals(PlanChatTarget.Session("b"), held.target)
        assertEquals(PlanChatTarget.Everyone, client.planChat.state.of("other").target)

        client.planChat.show(PLAN, Surface.Chat)
        val calls = sent.size
        answer(view(members = listOf("a")))
        assertEquals(PlanChatTarget.Everyone, held.target)
        assertEquals("nothing is sent by itself", calls, sent.size)
        client.planChat.refresh(PLAN, Surface.Chat)
        answer(view(members = listOf("a", "b")))
        assertEquals("coming back does not pick it again", PlanChatTarget.Everyone, held.target)
    }

    @Test
    fun `words meant for a session that leaves while they are spoken go to nobody`() {
        client.planChat.show(PLAN, Surface.Chat)
        answer(view(members = listOf("a", "b")))
        client.planChat.state.pick(PLAN, PlanChatTarget.Session("b"))
        val pressed = held.target

        client.planChat.refresh(PLAN, Surface.Chat)
        answer(view(members = listOf("a")))
        val calls = sent.size
        assertFalse(client.planChat.sendAsPicked(PLAN, pressed, "b", "Between us"))
        assertEquals(calls, sent.size)
        assertTrue(held.sends.isEmpty())

        assertTrue(client.planChat.sendAsPicked(PLAN, held.target, null, "For all"))
        assertEquals("everyone", params().getJSONObject("target").getString("kind"))
    }

    @Test
    fun `a message whose answer was lost is sent again under its id and shown once`() {
        client.planChat.send(PLAN, PlanChatTarget.Everyone, null, "Stop")
        val id = params().getString("requestId")
        client.onLinkLost()
        assertFalse((held.sends.single().state as PlanSend.State.Failed).refused)

        // Also after the app was killed.
        client = newClient()
        assertTrue(client.planChat.retry(PLAN, id))
        assertEquals(id, params().getString("requestId"))
        assertFalse("already under way", client.planChat.retry(PLAN, id))
        answer("""{"entryId":"$id"}""")
        assertEquals("shown until the conversation has it", PlanSend.State.Accepted, held.sends.single().state)

        answer(view(entries = listOf(id)))
        assertTrue(held.sends.isEmpty())
        assertEquals(listOf(id), ids())
    }

    @Test
    fun `a message Helm took without the phone hearing of it is not shown twice`() {
        client.planChat.send(PLAN, PlanChatTarget.Everyone, null, "Stop")
        val id = params().getString("requestId")
        client.onLinkLost()

        client.planChat.show(PLAN, Surface.Chat)
        answer(view(entries = listOf(id)))

        assertTrue(held.sends.isEmpty())
        assertEquals(listOf(id), ids())
    }

    @Test
    fun `a message Helm took long ago turns up on an older page and is not shown twice`() {
        client.planChat.send(PLAN, PlanChatTarget.Everyone, null, "Stop")
        val id = params().getString("requestId")
        client.onLinkLost()
        client.planChat.show(PLAN, Surface.Chat)
        answer(view(entries = listOf("y", "z"), more = true))
        assertEquals("the newest page does not have it", 1, held.sends.size)

        client.planChat.readOlder(PLAN)
        answer(view(entries = listOf("x", id)))

        assertEquals(listOf("x", id, "y", "z"), ids())
        assertTrue(held.sends.isEmpty())
    }

    @Test
    fun `a refused message keeps its text and says why`() {
        var told = 0
        client.planChat.send(PLAN, PlanChatTarget.Session("b"), "b", "Look") { told++ }
        refuse("Worker 2 is no longer on this plan")

        val kept = held.sends.single()
        assertEquals("Look", kept.text)
        assertEquals(PlanSend.State.Failed("Worker 2 is no longer on this plan", refused = true), kept.state)
        assertEquals(1, told)
        assertTrue(client.planChat.state.maySend.value)

        client.planChat.retry(PLAN, kept.requestId)
        refuse(HelmClient.MOBILE_DENY_MESSAGE)
        assertFalse("no grant: the box is hidden", client.planChat.state.maySend.value)
        assertEquals("Look", held.sends.single().text)
    }

    @Test
    fun `newer reads replace entries, older pages join above, and a gap starts over`() {
        client.planChat.show(PLAN, Surface.Chat)
        answer(view(entries = listOf("c", "d"), more = true))
        client.planChat.readOlder(PLAN)
        assertEquals("c", params().getString("before"))
        answer(view(entries = listOf("a", "b"), more = false))
        assertEquals(listOf("a", "b", "c", "d"), ids())

        client.planChat.refresh(PLAN, Surface.Chat)
        answer(view(entries = listOf("c", "d", "e"), more = true, seen = 2))
        assertEquals(listOf("a", "b", "c", "d", "e"), ids())
        assertEquals(2, (held.view!!.entries[2] as PlanChatEntry.User).seen)
        assertFalse("the oldest one is already here", held.view!!.more)

        client.planChat.refresh(PLAN, Surface.Chat)
        answer(view(entries = listOf("x", "y"), more = true))
        assertEquals(listOf("x", "y"), ids())
        assertTrue(held.view!!.more)
    }

    @Test
    fun `an older Helm refuses the read, and the next link asks again`() {
        client.planChat.show(PLAN, Surface.Chat)
        refuse(HelmClient.MOBILE_DENY_MESSAGE)
        assertEquals(false, client.planChat.state.supported.value)

        client.onLinkLost()
        assertNull(client.planChat.state.supported.value)
        client.planChat.show(PLAN, Surface.Chat)
        answer(view())
        assertEquals(true, client.planChat.state.supported.value)
        client.onLinkLost()
        assertEquals("a held conversation stays readable", true, client.planChat.state.supported.value)
    }

    @Test
    fun `a burst of notices is one more read, and none without a plan on screen`() {
        notice()
        assertTrue(sent.isEmpty())

        client.planChat.show(PLAN, Surface.Notebook)
        repeat(5) { notice() }
        assertEquals(1, sent.size)
        answer("""{"plan":$PLAN_JSON,"open":[],"facts":[],"deadEnds":[],"other":[]}""")
        assertEquals(2, sent.size)
        assertEquals("__plan_notebook__", sent.last().getString("method"))
        answer("""{"plan":$PLAN_JSON,"open":[],"facts":[],"deadEnds":[],"other":[]}""")
        assertEquals(2, sent.size)

        client.planChat.hide()
        notice()
        assertEquals(2, sent.size)
    }

    @Test
    fun `workers Helm named after the plan are told apart by what follows its title`() {
        client.planChat.show(PLAN, Surface.Chat)
        val names = listOf("P-7 T", "P-7 T (huddle 2)", "P-7 Other work", "Bo T")
        val people = names.mapIndexed { i, name -> """{"sessionId":"s$i","name":"$name","colour":1,"lead":false,"activity":"idle"}""" }
        answer("""{"plan":$PLAN_JSON,"more":false,"members":[${people.joinToString(",")}],"entries":[]}""")

        assertEquals(listOf("P-7", "P-7 (huddle 2)", "P-7 Other work", "Bo T"), held.view!!.members.map { it.person.name })
    }

    @Test
    fun `a full answer is read, and what this build does not know is skipped`() {
        client.planChat.show(PLAN, Surface.Chat)
        val bo = """{"sessionId":"b","name":"Bo","colour":2}"""
        answer(
            """{"plan":$PLAN_JSON,"more":false,"members":[{"sessionId":"b","name":"Bo","colour":2,"lead":true,
              "activity":"inactive","frozen":true,"taken":{"noteId":"n","kind":"guess","text":"Why","at":5,"releasesAt":720000}}],
              "entries":[
              {"id":"1","at":1,"from":"user","text":"q","target":{"kind":"question"},"seen":{"count":1,"of":1},"answered":true,"takenBy":$bo},
              {"id":"2","at":2,"from":"hologram","text":"?"},
              {"id":"3","at":3,"from":"session","text":"a","author":$bo,"lead":true,"replyTo":"1","replyToKind":"question","factsAdded":2},
              {"id":"4","at":4,"from":"fact","text":"f","author":$bo,"noteId":"n"},
              {"id":"5","at":5,"from":"helm","text":"h"},
              {"id":"6","at":6,"from":"session","text":"b","author":$bo,"replyTo":"0","replyToKind":"session"},
              {"id":"7","at":7,"from":"session","text":"c","author":$bo,"replyTo":"0","replyToKind":"everyone"}]}""",
        )

        assertEquals(listOf("1", "3", "4", "5", "6", "7"), ids())
        val member = held.view!!.members.single()
        assertTrue(member.lead && member.frozen)
        assertEquals("guess", member.taken?.kind)
        assertEquals(720_000L, member.taken?.releasesAt)
        val reply = held.view!!.entries[1] as PlanChatEntry.Session
        assertEquals(
            "the same author, to the user's question, to it alone and to all",
            listOf(PlanAnswered.Question, PlanAnswered.Session, PlanAnswered.Everyone),
            held.view!!.entries.filterIsInstance<PlanChatEntry.Session>().map { it.answers },
        )
        assertEquals(2, reply.factsAdded)
        assertEquals(2, reply.author.colour)
    }

    @Test
    fun `only the picked session's terminal is read, and only while its tab shows`() {
        val home = HelmHomeState().apply { openPlan(PLAN) }
        fun watched() = watchedTerminal(home, client.planChat.state.plans.value, client.planChat.state.supported.value)
        client.planChat.show(PLAN, Surface.Chat)
        answer(view(members = listOf("a", "b")))
        client.planChat.state.pick(PLAN, PlanChatTarget.Session("b"))
        assertNull("Chat is showing", watched())

        home.planTab = PlanTab.Terminal
        assertEquals("b", watched())
        client.planChat.state.pick(PLAN, PlanChatTarget.Session("a"))
        assertEquals("a", watched())
        client.planChat.state.pick(PLAN, PlanChatTarget.Question)
        assertNull("nobody is picked", watched())

        client.planChat.state.pick(PLAN, PlanChatTarget.Session("a"))
        home.toThread()
        assertNull("the plan is closed", watched())
        home.navigateTo(Destination.PlanDetail)
        client.planChat.refresh(PLAN, Surface.Chat)
        answer(view(members = listOf("b")))
        assertNull("the picked session left; no other one takes its place", watched())

        client.planChat.state.pick(PLAN, PlanChatTarget.Session("b"))
        assertEquals("b", watched())
        client.planChat.refresh(PLAN, Surface.Chat)
        refuse(HelmClient.MOBILE_DENY_MESSAGE)
        assertNull("only the detail is on screen", watched())
    }

    @Test
    fun `a session's screen is never shown as another one's, and keys go to the one named`() {
        fun shown(id: String) = client.workspace.control.terminal.value.of(id)
        client.sessions.watchTerminal("a")
        val late = sent.last().getString("id")
        answer("""{"screen":["of a"]}""")
        assertEquals(listOf("of a"), (shown("a") as Snapshot.Lines).lines)
        assertEquals("b is picked, but not read yet", Snapshot.Idle, shown("b"))

        client.sessions.watchTerminal("b")
        client.sessions.sendTerminal("b", "{Up}")
        assertEquals("b", params().getString("sessionId"))
        client.onInbound("""{"v":1,"t":"result","id":"$late","result":{"screen":["late a"]}}""".toByteArray())
        assertFalse(shown("b") is Snapshot.Lines)
        assertEquals(Snapshot.Idle, shown("a"))
    }

    @Test
    fun `a dead end says where it holds, and a huddle how many work in it`() {
        client.planChat.show(PLAN, Surface.Notebook)
        answer(
            """{"plan":{"id":"p1","title":"T","status":"coding","open":true,"huddle":3},"open":[],"facts":[],"other":[],
              "deadEnds":[{"id":"1","kind":"deadend","text":"a","at":1,"scope":"tried 30 s on Wi-Fi"},{"id":"2","kind":"deadend","text":"b","at":1}]}""",
        )
        assertEquals(listOf("tried 30 s on Wi-Fi", null), held.notebook!!.deadEnds.map { it.scope })
        assertEquals(3, held.notebook!!.plan.huddle)

        client.planChat.show(PLAN, Surface.Chat)
        answer(view(members = listOf("a", "b")))
        assertEquals("an older Helm says nothing, so it is no huddle", 0, held.view!!.plan.huddle)
    }

    @Test
    fun `a notebook says whose time runs out when, what is stuck, and what is next`() {
        client.planChat.show(PLAN, Surface.Notebook)
        val bo = """"sessionId":"b","name":"Bo","colour":2,"at":5"""
        answer(
            """{"plan":$PLAN_JSON,"open":[
              {"id":"1","kind":"question","text":"a","at":1,"taken":{$bo,"releasesAt":720000}},
              {"id":"2","kind":"question","text":"b","at":1,"taken":{$bo}},
              {"id":"3","kind":"guess","text":"c","at":1,"stuck":true,"tries":3},
              {"id":"4","kind":"guess","text":"d","at":1}],"facts":[],"deadEnds":[],"other":[]}""",
        )

        val notebook = held.notebook!!
        assertEquals("an older Helm names no limit", listOf(720_000L, null, null, null), notebook.open.map { it.releasesAt })
        assertEquals(listOf("3"), notebook.open.filter { it.stuck }.map { it.id })
        assertEquals("4", notebook.next?.id)
        assertEquals(listOf(12, 12, 11, 1, 0, 0), listOf(0L, 59_999L, 60_000L, 719_999L, 720_000L, 900_000L).map { minutesLeft(720_000L, it) })
    }

    private fun ids() = held.view!!.entries.map { it.id }
    private fun params() = sent.last().getJSONObject("params")
    private fun notice() = client.onInbound("""{"v":1,"t":"changes","kind":"planChat","seq":1}""".toByteArray())
    private fun answer(result: String) =
        client.onInbound("""{"v":1,"t":"result","id":"${sent.last().getString("id")}","result":$result}""".toByteArray())
    private fun refuse(message: String) = client.onInbound(
        """{"v":1,"t":"error","id":"${sent.last().getString("id")}","error":{"code":-32000,"message":"$message"}}""".toByteArray(),
    )

    private fun view(
        members: List<String> = emptyList(),
        entries: List<String> = emptyList(),
        more: Boolean = false,
        seen: Int = 0,
    ): String {
        val people = members.joinToString(",") { """{"sessionId":"$it","name":"$it","colour":1,"lead":false,"activity":"idle"}""" }
        val rows = entries.joinToString(",") {
            """{"id":"$it","at":1,"from":"user","text":"t","target":{"kind":"everyone"},"seen":{"count":$seen,"of":3},"answered":false}"""
        }
        return """{"plan":$PLAN_JSON,"members":[$people],"entries":[$rows],"more":$more}"""
    }

    private companion object {
        const val PLAN = "p1"
        const val PLAN_JSON = """{"id":"p1","title":"T","status":"coding","open":true}"""
    }
}
