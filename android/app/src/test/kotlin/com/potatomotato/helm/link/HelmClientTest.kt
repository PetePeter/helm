package com.potatomotato.helm.link

import com.potatomotato.helm.data.ActionNotice
import com.potatomotato.helm.wire.MobileRecord
import com.potatomotato.helm.data.ActionOutcome
import com.potatomotato.helm.data.ArtifactList
import com.potatomotato.helm.data.ArtifactRead
import com.potatomotato.helm.data.ArtifactIntent
import com.potatomotato.helm.data.ArtifactLanding
import com.potatomotato.helm.data.ArtifactSave
import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.Delivery
import com.potatomotato.helm.data.HelmCli
import com.potatomotato.helm.data.ATTACHMENT_SLICE_BYTES_BLE
import com.potatomotato.helm.data.HelmArtifactAttachment
import com.potatomotato.helm.data.HelmDirectory
import com.potatomotato.helm.data.PullState
import com.potatomotato.helm.data.artifactAttachmentKey
import com.potatomotato.helm.save.SavedFile
import com.potatomotato.helm.data.HelmProject
import com.potatomotato.helm.data.PlanDetail
import com.potatomotato.helm.data.PlanList
import com.potatomotato.helm.data.PlanStatus
import com.potatomotato.helm.data.ProjectList
import com.potatomotato.helm.data.Reach
import com.potatomotato.helm.data.SequenceDetail
import com.potatomotato.helm.data.SequenceList
import com.potatomotato.helm.data.SessionAction
import com.potatomotato.helm.data.Snapshot
import com.potatomotato.helm.data.SpawnMachine
import com.potatomotato.helm.data.SpawnProgress
import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.notify.AlertKind
import com.potatomotato.helm.notify.FakeNotificationPort
import com.potatomotato.helm.data.ArtifactRules
import com.potatomotato.helm.ui.components.SessionState
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Call correlation and the failure paths around it.
 *
 * The link is a real one in miniature: a lambda that either carries bytes or
 * does not, which is exactly what `HelmPairing.send` is. Nothing is mocked and
 * nothing is verified — every assertion is about state the app would render.
 */
class HelmClientTest {
    private val sent = mutableListOf<ByteArray>()
    private var linked = true
    private var clock = 1_700_000_000_000L
    private val scheduler = TestScheduler()
    private val client = HelmClient(
        send = { bytes -> if (linked) sent.add(bytes) else false },
        now = { clock },
        scheduler = scheduler,
    ).also { it.linkedDesktop = { desktop } }

    /** The machineId of the desktop the link is up with. */
    private var desktop = "desk-1"

    @Test
    fun `a session list result lands in the repository`() {
        client.sessions.refreshSessions()

        client.onInbound(resultFor(lastCallId(), """[{"id":"s1","name":"work","activityLevel":"active"}]"""))

        val session = client.sessions.state.sessions.value.single()
        assertEquals("work", session.name)
        assertEquals(SessionState.Active, session.activity)
    }

    @Test
    fun `an answer that comes before send returns is the call's answer`() {
        val outcomes = mutableListOf<HelmClient.Outcome>()
        lateinit var eager: HelmClient
        eager = HelmClient(
            send = { bytes ->
                eager.onInbound(resultFor(JSONObject(String(bytes, Charsets.UTF_8)).getString("id"), "[]"))
                true
            },
            now = { clock },
            scheduler = scheduler,
        )

        assertTrue(eager.call("anything", requestDeadlineMs = null) { outcomes.add(it) })
        assertTrue(eager.call("anything") { outcomes.add(it) })
        eager.onLinkLost()

        assertEquals(2, outcomes.size)
        assertTrue(outcomes.all { it is HelmClient.Outcome.Ok })
        assertEquals("a settled call gets no timer", 0, scheduler.waiting)
    }

    @Test
    fun `a link lost before send returns fails the call once, whatever send says`() {
        for (accepted in listOf(true, false)) {
            val outcomes = mutableListOf<HelmClient.Outcome>()
            lateinit var dying: HelmClient
            dying = HelmClient(send = { dying.onLinkLost(); accepted }, now = { clock }, scheduler = scheduler)

            assertEquals(accepted, dying.call("anything", requestDeadlineMs = null) { outcomes.add(it) })
            dying.onLinkLost()

            assertEquals(listOf<HelmClient.Outcome>(HelmClient.Outcome.Failed(HelmClient.LINK_LOST)), outcomes)
        }
        assertEquals(0, scheduler.waiting)
    }

    @Test
    fun `a chat cursor lost with the link while it was being sent is reported again`() {
        val methods = mutableListOf<String>()
        var dies = true
        lateinit var dying: HelmClient
        dying = HelmClient(
            send = { bytes ->
                methods.add(JSONObject(String(bytes, Charsets.UTF_8)).getString("method"))
                if (dies) dying.onLinkLost()
                dies = false
                true
            },
            now = { clock },
            scheduler = scheduler,
        )
        dying.sessions.refreshSessions()
        dying.sessions.refreshSessions()

        assertEquals(2, methods.count { it == "__chat_cursor__" })
    }

    @Test
    fun `a refresh that fails leaves the previous list standing`() {
        client.sessions.refreshSessions()
        client.onInbound(resultFor(lastCallId(), """[{"id":"s1","name":"work"}]"""))

        client.sessions.refreshSessions()
        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals(listOf("s1"), client.sessions.state.sessions.value.map { it.id })
    }

    @Test
    fun `session refreshes coalesce while a previous refresh is waiting`() {
        client.sessions.refreshSessions()
        val first = lastCallId()
        client.sessions.refreshSessions()
        client.sessions.refreshSessions()

        // Two records: the chat cursor this link had not heard, then the list.
        assertEquals(2, sent.size)

        client.onInbound(resultFor(first, "[]"))

        // The full list moved, so factory_summary rides along before the queued list.
        assertEquals(4, sent.size)
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `a queued refresh still runs after the first refresh fails`() {
        client.sessions.refreshSessions()
        val first = lastCallId()
        client.sessions.refreshSessions()

        client.onInbound(errorFor(first, "desktop busy"))

        // Third record: the reconciled list, after the cursor and the first try.
        assertEquals(3, sent.size)
    }

    @Test
    fun `a call whose answer is still streaming in is not timed out`() {
        val outcomes = mutableListOf<HelmClient.Outcome>()
        client.call("plan_summary") { outcomes += it }

        clock += HelmClient.REQUEST_DEADLINE_MS - 1_000
        client.onInboundProgress() // a chunk arrived just before the mark
        clock += 1_000
        scheduler.runNext()
        assertTrue("progress re-arms the deadline instead of failing", outcomes.isEmpty())

        clock += HelmClient.REQUEST_DEADLINE_MS
        scheduler.runNext()
        assertEquals(listOf<HelmClient.Outcome>(HelmClient.Outcome.Failed(HelmClient.REQUEST_TIMED_OUT)), outcomes)
    }

    @Test
    fun `every call asks for a compressed answer`() {
        client.call("plan_summary") {}
        assertTrue(JSONObject(String(sent.last(), Charsets.UTF_8)).getBoolean("compress"))
    }

    @Test
    fun `a call deadline settles it and a late answer cannot apply it`() {
        client.sessions.refreshSessions()
        // Answer the cursor the refresh carried; its deadline stub still sits in
        // the queue, so drain BOTH deadlines — the list call's settle is the one
        // under test, and the late answer must find nothing to apply to.
        client.onInbound(resultFor(firstCallId(), "null"))
        val id = lastCallId()

        scheduler.runNext()
        scheduler.runNext()
        client.onInbound(resultFor(id, """[{"id":"late","name":"late"}]"""))

        assertTrue(client.sessions.state.sessions.value.isEmpty())
        assertTrue(scheduler.cancelled > 0)
    }

    @Test
    fun `a successful close requests one immediate reconciled session list`() {
        client.sessions.closeSession("s1")
        client.onInbound(resultFor(lastCallId(), "null"))

        // Close, then the reconcile's cursor + list.
        assertEquals(3, sent.size)
        client.onInbound(resultFor(lastCallId(), "[]"))
        assertTrue(client.sessions.state.sessions.value.isEmpty())
    }

    @Test
    fun `enabling keep warm calls the desktop tool and refreshes session status`() {
        client.sessions.keepWarm("s1", true)

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_set_keep_warm", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))
        assertTrue(call.getJSONObject("params").getBoolean("on"))

        client.onInbound(resultFor(call.getString("id"), "{}"))

        assertEquals(SessionAction.KeepWarmOn, client.workspace.control.notice.value?.action)
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `disabling keep warm sends false for the chosen session`() {
        client.sessions.keepWarm("s1", false)

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_set_keep_warm", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))
        assertFalse(call.getJSONObject("params").getBoolean("on"))

        client.onInbound(resultFor(call.getString("id"), "{}"))

        assertEquals(SessionAction.KeepWarmOff, client.workspace.control.notice.value?.action)
    }

    @Test
    fun `freezing sends session_set_frozen for the selected session`() {
        client.sessions.setFrozen("s1", true)

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_set_frozen", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))
        assertTrue(call.getJSONObject("params").getBoolean("frozen"))

        client.sessions.setFrozen("s1", false)
        val thaw = JSONObject(String(sent.last(), Charsets.UTF_8))
        assertEquals("session_set_frozen", thaw.getString("method"))
        assertEquals("s1", thaw.getJSONObject("params").getString("sessionId"))
        assertFalse(thaw.getJSONObject("params").getBoolean("frozen"))
    }

    @Test
    fun `a rename sends the arguments session_rename needs and reconciles the list`() {
        client.sessions.renameSession("s1", "kitchen")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_rename", record.getString("method"))
        // newName, not name: the desktop's dispatcher reads the new name from
        // `newName` and would refuse a call that carried it under any other key.
        assertEquals("s1", record.getJSONObject("params").getString("sessionId"))
        assertEquals("kitchen", record.getJSONObject("params").getString("newName"))

        client.onInbound(resultFor(lastCallId(), "null"))
        assertNotice(SessionAction.Rename, ActionOutcome.Done)

        // The list is the only place the new name shows, so success pulls it —
        // the reconcile's cursor record rides with that pull.
        assertEquals(3, sent.size)
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `a rename refusal is a rule, not a dropped link`() {
        client.sessions.renameSession("s1", "kitchen")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertNotice(SessionAction.Rename, ActionOutcome.Refused)
    }

    @Test
    fun `a successful spawn requests one immediate reconciled session list`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        client.onInbound(resultFor(lastCallId(), """{"id":"s2"}"""))

        // The reconcile rides the refresh path, so it carries the cursor too.
        assertEquals(3, sent.size)
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `a spawn on another machine is peer_spawn with the peer, and records the local row it opened`() {
        client.sessions.spawn(dirPath = "/there", cliType = "claudecode", name = "fix", machineId = "p1")

        val record = JSONObject(String(sent.last(), Charsets.UTF_8))
        assertEquals("peer_spawn", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("p1", params.getString("peer"))
        assertEquals("/there", params.getString("dirPath"))
        assertEquals("claudecode", params.getString("cliType"))
        assertEquals("fix", params.getString("name"))

        client.onInbound(resultFor(lastCallId(), """{"id":"remote-9"}"""))
        assertEquals(SpawnProgress.Opening("remote-9"), client.workspace.control.spawn.value)
    }

    @Test
    fun `another machine's directories come from its own directory_list through peer_call`() {
        client.workspace.refreshDirectories(machineId = "p1")

        val record = JSONObject(String(sent.last(), Charsets.UTF_8))
        assertEquals("peer_call", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("p1", params.getString("peer"))
        assertEquals("directory_list", params.getString("tool"))

        client.onInbound(resultFor(lastCallId(), """[{"dirPath":"/there/app","name":"app"}]"""))
        assertEquals(listOf("/there/app"), client.workspace.control.directories.value.map { it.path })
    }

    @Test
    fun `another machine's CLIs come from its own tool_list, and replace this desktop's at once`() {
        client.workspace.refreshClis()
        client.onInbound(resultFor(lastCallId(), """[{"cliType":"win-uuid","name":"Claude"}]"""))

        client.workspace.refreshClis(machineId = "p1")
        // Never offer this desktop's CLI ids for another machine, even while waiting.
        assertTrue(client.workspace.control.clis.value.isEmpty())
        val record = JSONObject(String(sent.last(), Charsets.UTF_8))
        assertEquals("peer_call", record.getString("method"))
        assertEquals("p1", record.getJSONObject("params").getString("peer"))
        assertEquals("tool_list", record.getJSONObject("params").getString("tool"))

        client.onInbound(resultFor(lastCallId(), """[{"cliType":"mac-uuid","name":"Claude"}]"""))
        assertEquals(listOf("mac-uuid"), client.workspace.control.clis.value.map { it.cliType })
    }

    @Test
    fun `a late CLI list for a machine the user already left is dropped`() {
        client.workspace.refreshClis(machineId = "p1")
        val stale = lastCallId()
        client.workspace.refreshClis()

        client.onInbound(resultFor(stale, """[{"cliType":"mac-uuid","name":"Claude"}]"""))

        assertTrue(client.workspace.control.clis.value.isEmpty())
    }

    @Test
    fun `spawn machines are the online peers that let this desktop call them`() {
        client.workspace.refreshMachines()
        assertEquals("peer_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))

        client.onInbound(
            resultFor(
                lastCallId(),
                // The desktop's real shape: the list is wrapped in `peers`.
                """{"peers":[
                  {"id":"p1","alias":"Box","online":true,"mayCallThem":true},
                  {"id":"p2","alias":"Off","online":false,"mayCallThem":true},
                  {"id":"p3","alias":"Shut","online":true,"mayCallThem":false}
                ]}""",
            ),
        )
        assertEquals(listOf(SpawnMachine("p1", "Box")), client.workspace.control.spawnMachines.value)
    }

    @Test
    fun `a refused peer_list leaves no machines rather than an error`() {
        client.workspace.refreshMachines()
        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))
        assertTrue(client.workspace.control.spawnMachines.value.isEmpty())
    }

    @Test
    fun `a spawn is not over with its answer, only when its session was opened or given up`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")

        assertEquals(SpawnProgress.Creating, client.workspace.control.spawn.value)

        client.onInbound(resultFor(lastCallId(), """{"id":"s2"}"""))
        assertEquals(SpawnProgress.Opening("s2"), client.workspace.control.spawn.value)

        client.workspace.control.spawnSettled()
        assertTrue(client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = ""))
    }

    @Test
    fun `a second tap while a spawn is in flight sends nothing`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        val before = sent.size

        assertFalse(client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = ""))

        // Two taps are two sessions: the repeat must never reach the desktop.
        assertEquals(before, sent.size)
    }

    @Test
    fun `a press between the create answer and the new row makes no second session`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        client.onInbound(resultFor(lastCallId(), """{"id":"s2"}"""))

        assertFalse(client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = ""))

        assertEquals(1, sentMethods().count { it == "session_create" })
    }

    @Test
    fun `a create asks for the list at once, over an older ask that is still unanswered`() {
        client.sessions.refreshSessions()
        val older = lastCallId()
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        client.onInbound(resultFor(lastCallId(), """{"id":"s2"}"""))

        assertEquals(2, sentMethods().count { it == "session_list" })

        client.onInbound(resultFor(lastCallId(), """[{"id":"s1","name":"old"},{"id":"s2","name":"new"}]"""))
        client.onInbound(resultFor(older, """[{"id":"s1","name":"old"}]"""))
        assertEquals("the older answer is outdated", 2, client.sessions.state.sessions.value.size)
    }

    @Test
    fun `a create that Helm answers after twelve silent seconds is not given up`() {
        client.onInboundProgress()
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        val create = lastCallId()
        clock += 12_000
        scheduler.runNext()

        assertFalse(client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = ""))
        client.onInbound(resultFor(create, """{"id":"s2"}"""))

        assertEquals(1, sentMethods().count { it == "session_create" })
        assertEquals("session_list", sentMethods().last())
    }

    @Test
    fun `a create whose answer went with the link may have worked, so the form is not offered again`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")

        client.onLinkLost()

        assertEquals(SpawnProgress.Opening(null), client.workspace.control.spawn.value)
        assertNotice(SessionAction.Spawn, ActionOutcome.Failed(HelmClient.SPAWN_UNANSWERED))
    }

    @Test
    fun `a create unanswered on a busy link ends, and its late answer opens nothing`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")
        val create = lastCallId()
        clock += HelmClient.ANSWER_LIMIT_MS
        client.onInboundProgress()
        scheduler.runNext()

        assertEquals(SpawnProgress.Opening(null), client.workspace.control.spawn.value)
        assertEquals("session_list", sentMethods().last())

        client.workspace.control.spawnSettled()
        client.onInbound(resultFor(create, """{"id":"s2"}"""))
        assertEquals(SpawnProgress.Idle, client.workspace.control.spawn.value)
    }

    @Test
    fun `a refused spawn is still settled`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals(SpawnProgress.Idle, client.workspace.control.spawn.value)
    }

    @Test
    fun `a spawn with no link never raises the flag at all`() {
        linked = false

        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")

        // The call never crossed, so no answer is coming; the flag that greys the
        // button must not outlive a tap that already failed.
        assertEquals(SpawnProgress.Idle, client.workspace.control.spawn.value)
    }

    @Test
    fun `a result is delivered to the call that asked for it and nothing else`() {
        client.sessions.refreshSessions()
        val first = lastCallId()
        client.sessions.sendChat("s1", "carry on")
        val second = lastCallId()

        // Answer the chat call; the list call is still outstanding and untouched.
        client.onInbound(resultFor(second, "null"))

        assertEquals(Delivery.Sent, client.sessions.chats.thread("s1").single().delivery)
        assertTrue(client.sessions.state.sessions.value.isEmpty())

        client.onInbound(resultFor(first, """[{"id":"s1","name":"work"}]"""))
        assertEquals(1, client.sessions.state.sessions.value.size)
    }

    @Test
    fun `a ComfyUI chat send carries its selected reference attachment ids`() {
        client.sessions.sendChat("s1", "", "qwen", null, null, listOf("ref-1", "ref-2"))

        val sentCall = JSONObject(String(sent.last(), Charsets.UTF_8))
        val params = sentCall.getJSONObject("params")
        val refs = params.getJSONArray("comfyInputAttachmentIds")
        assertEquals("", params.getString("text"))
        assertEquals("qwen", params.getString("comfyProfileId"))
        assertEquals(listOf("ref-1", "ref-2"), (0 until refs.length()).map { refs.getString(it) })
    }

    @Test
    fun `a result for an id nobody is waiting on is ignored`() {
        client.onInbound(resultFor("p999", """[{"id":"s1","name":"work"}]"""))
        client.onInbound(ByteArray(0))
        client.onInbound("not json at all".toByteArray())

        assertTrue(client.sessions.state.sessions.value.isEmpty())
    }

    @Test
    fun `a chat record from Helm joins the thread it names`() {
        client.onInbound(chatBytes(sessionId = "s1", text = "the build is green", at = 5))
        client.onInbound(chatBytes(sessionId = "s2", text = "elsewhere", at = 6))

        assertEquals("the build is green", client.sessions.chats.thread("s1").single().text)
        assertEquals(1, client.sessions.chats.thread("s2").size)
        assertFalse(client.sessions.chats.thread("s1").single().fromPhone)
    }

    /** E11: a LAN pairing has no advertised name, so the desktop showed the machineId UUID. */
    @Test
    fun `link up tells the desktop this phone's name`() {
        client.deviceName = "Pixel 9"
        client.onLinkUp()

        val info = sent.map { JSONObject(String(it, Charsets.UTF_8)) }.single { it.getString("method") == "__device_info__" }
        assertEquals("Pixel 9", info.getJSONObject("params").getString("name"))
    }

    @Test
    fun `no name means no device info call`() {
        client.onLinkUp()

        assertTrue(sent.none { JSONObject(String(it, Charsets.UTF_8)).getString("method") == "__device_info__" })
    }

    /** Regression: a second desktop's live pushes were dropped under the first one's higher seq. */
    @Test
    fun `a chat record is counted against the desktop the link is up with`() {
        desktop = "box"
        client.onLinkUp()
        client.onInbound(chatBytes(sessionId = "box-s", text = "box", at = 1, seq = 500))

        desktop = "mac"
        client.onLinkUp()
        client.onInbound(chatBytes(sessionId = "mac-s", text = "from the mac", at = 2, seq = 11))

        assertEquals("from the mac", client.sessions.chats.thread("mac-s").single().text)
        assertEquals(11L, client.sessions.chats.lastSeq("mac"))
        assertEquals(500L, client.sessions.chats.lastSeq("box"))
    }

    @Test
    fun `a ring the ringer declines (a call is already live) becomes an ordinary alert`() {
        val port = FakeNotificationPort()
        client.sessions.alerts.port = port
        client.sessions.ringer = { false }

        client.onInbound(chatBytes(sessionId = "op", text = "P-0850 finished", at = 7, kind = "ring"))

        assertTrue(port.showing("op") != null)
    }

    @Test
    fun `a transfer goes to the transferrer, never the shade or the thread`() {
        val port = FakeNotificationPort()
        client.sessions.alerts.port = port
        val moves = mutableListOf<MobileRecord.Chat>()
        client.sessions.transferrer = { moves += it }

        client.onInbound(chatBytes(sessionId = "s2", text = "Now talking to work.", at = 7, kind = "transfer"))

        assertEquals(listOf("s2"), moves.map { it.sessionId })
        assertTrue(client.sessions.chats.thread("s2").isEmpty())
        assertEquals(null, port.showing("s2"))
    }

    @Test
    fun `a ring goes to the ringer, not the shade or the thread`() {
        val port = FakeNotificationPort()
        client.sessions.alerts.port = port
        val rings = mutableListOf<MobileRecord.Chat>()
        client.sessions.ringer = { rings += it; true }

        client.onInbound(chatBytes(sessionId = "op", text = "P-0850 finished", at = 7, kind = "ring"))

        assertEquals(listOf("op" to "P-0850 finished"), rings.map { it.sessionId to it.text })
        assertTrue(client.sessions.chats.thread("op").isEmpty())
        assertEquals(null, port.showing("op"))
    }

    @Test
    fun `a kind-bearing record notifies and never enters the thread`() {
        val port = FakeNotificationPort()
        client.sessions.alerts.port = port

        client.onInbound(chatBytes(sessionId = "s1", text = "is idle", at = 7, kind = "idle"))

        // A fabricated agent line is the failure this split exists to prevent:
        // "is idle" as a chat bubble reads as something the CLI said.
        assertTrue(client.sessions.chats.thread("s1").isEmpty())
        assertEquals("is idle", port.showing("s1")?.text)
    }

    /**
     * A plain chat record goes to BOTH surfaces. The thread is where the message
     * lives; the notification is how the user learns it arrived while they were
     * somewhere else — which, for the one record type they can answer, was the
     * gap that made the phone feel dead between glances.
     */
    @Test
    fun `a plain chat record lands in the thread and notifies`() {
        val port = FakeNotificationPort()
        client.sessions.alerts.port = port

        client.onInbound(chatBytes(sessionId = "s1", text = "the build is green", at = 8))

        assertEquals("the build is green", client.sessions.chats.thread("s1").single().text)
        // It must appear ONCE in the thread — the notification is a second
        // surface, not a second message.
        assertEquals(1, client.sessions.chats.thread("s1").size)
        assertEquals("the build is green", port.showing("s1")?.text)
        assertEquals(AlertKind.Message, port.showing("s1")?.kind)
    }

    @Test
    fun `a reply is sent as a gated session_send_text call, never a side channel`() {
        client.sessions.sendChat("s1", "carry on")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("call", record.getString("t"))
        assertEquals("session_send_text", record.getString("method"))
        assertEquals("s1", record.getJSONObject("params").getString("sessionId"))
        assertEquals("carry on", record.getJSONObject("params").getString("text"))
    }

    @Test
    fun `a reply shows immediately as sending and settles when Helm answers`() {
        client.sessions.sendChat("s1", "carry on")
        assertEquals(Delivery.Sending, client.sessions.chats.thread("s1").single().delivery)

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))
        assertEquals(Delivery.Failed, client.sessions.chats.thread("s1").single().delivery)
    }

    @Test
    fun `a reply with no link to carry it fails at once rather than hanging`() {
        linked = false

        assertFalse(client.sessions.sendChat("s1", "carry on"))
        assertEquals(Delivery.Failed, client.sessions.chats.thread("s1").single().delivery)
        assertFalse(client.sessions.refreshSessions())
    }

    /**
     * The desktop journals an ACCEPTED reply and this phone's own catch-up hands
     * it back. The copy the user typed must win: the echoed one is dropped by
     * the originId this client registered from its own call id.
     */
    @Test
    fun `an echoed copy of this phone's own reply is dropped by its call id`() {
        client.machineId = "phone-machine"
        client.sessions.sendChat("s1", "carry on")
        val callId = lastCallId()
        client.onInbound(resultFor(callId, "null"))
        assertEquals(Delivery.Sent, client.sessions.chats.thread("s1").single().delivery)

        client.onInbound(
            chatBytes(sessionId = "s1", text = "carry on", at = 6, seq = 1, originId = "phone-machine:$callId"),
        )

        assertEquals(1, client.sessions.chats.thread("s1").size)
        assertEquals(Delivery.Sent, client.sessions.chats.thread("s1").single().delivery)
    }

    @Test
    fun `a call the link refused never claims its echo`() {
        client.machineId = "phone-machine"
        linked = false
        client.sessions.sendChat("s1", "carry on")
        linked = true

        // p0 was never carried, so nothing was registered for it — an echo named
        // "phone-machine:p0" is somebody else's history and must still land.
        client.onInbound(chatBytes(sessionId = "s1", text = "carry on", at = 6, seq = 1, originId = "phone-machine:p0"))

        assertEquals(2, client.sessions.chats.thread("s1").size)
    }

    @Test
    fun `another phone's echoed reply joins the thread as a phone message`() {
        client.machineId = "phone-machine"

        client.onInbound(
            chatBytes(sessionId = "s1", text = "from tablet", at = 6, seq = 2, originId = "tablet-machine:p1"),
        )

        assertTrue(client.sessions.chats.thread("s1").single().fromPhone)
    }

    @Test
    fun `a cursor report whose answer died with the link is said again`() {
        client.sessions.refreshSessions()
        // The list answers; the cursor's answer never arrives (the link that
        // carried it dropped before the desktop acted on it).
        client.onInbound(resultFor(lastCallId(), "[]"))
        scheduler.runNext() // the cursor's deadline settles it as failed

        client.sessions.refreshSessions()

        val methods = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }
        assertEquals(listOf("__chat_cursor__", "session_list", "factory_summary", "__chat_cursor__", "session_list"), methods)
    }

    @Test
    fun `a handshake re-made over a live transport re-reports the cursor`() {
        // The reconnect with permanently empty threads: the desktop re-made the
        // SecureChannel without the TRANSPORT ever going down, so the loss hook
        // — the only other place the flag is cleared — never fired.
        client.onLinkUp()
        client.onInbound(resultFor(firstCallId(), "null"))

        client.onLinkUp()

        val methods = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }
        assertEquals(listOf("__chat_cursor__", "__chat_cursor__"), methods)
    }

    @Test
    fun `everything outstanding fails when the link drops`() {
        client.sessions.sendChat("s1", "carry on")

        client.onLinkLost()

        assertEquals(Delivery.Failed, client.sessions.chats.thread("s1").single().delivery)
    }

    @Test
    fun `a session poll re-reports the cursor a link never heard`() {
        // Observed on real hardware: after a failed handshake attempt, a relink
        // can come up usable without the link-up hook firing — `__mobile_tools__`
        // crosses, `__chat_cursor__` never does, and the threads stay empty for
        // the whole process. The poll is the backstop.
        client.onLinkUp()
        assertEquals("__chat_cursor__", JSONObject(String(sent.single(), Charsets.UTF_8)).getString("method"))

        // The report is per-link: a poll on the same link sends only the list.
        client.onInbound(resultFor(firstCallId(), "null"))
        client.sessions.refreshSessions()
        assertEquals(2, sent.size)
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))

        // The link goes and comes back without the hook firing at all.
        client.onLinkLost()
        client.sessions.refreshSessions()

        val cursor = JSONObject(String(sent[2], Charsets.UTF_8))
        assertEquals("__chat_cursor__", cursor.getString("method"))
        assertEquals(0, cursor.getJSONObject("params").getLong("seq"))
        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `a cursor report gone stale is said again without a reconnect`() {
        // The report went out and the desktop heard it — but a journal replay
        // streaming over BLE can outrun a link that drops mid-stream, leaving
        // the phone holding a hole and the desktop believing it is done. The
        // poll must re-say the cursor once the report is old enough to doubt.
        client.sessions.refreshSessions()
        client.onInbound(resultFor(firstCallId(), "null"))
        client.onInbound(resultFor(lastCallId(), "[]"))
        clock += 6 * 60 * 1000L

        client.sessions.refreshSessions()

        val methods = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }
        assertEquals(listOf("__chat_cursor__", "session_list", "factory_summary", "__chat_cursor__", "session_list"), methods)
    }

    @Test
    fun `a fresh cursor report is not repeated by the poll`() {
        client.sessions.refreshSessions()
        client.onInbound(resultFor(firstCallId(), "null"))
        client.onInbound(resultFor(lastCallId(), "[]"))
        clock += 60_000L

        client.sessions.refreshSessions()

        // Inside the freshness window the cursor is believed; only the list goes.
        val methods = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }
        assertEquals(listOf("__chat_cursor__", "session_list", "factory_summary", "session_list"), methods)
    }

    @Test
    fun `factory_summary is asked only when the session list moved, and lands in the repository`() {
        client.sessions.refreshSessions()
        client.onInbound(resultFor(firstCallId(), "null"))
        client.onInbound(resultFor(lastCallId(), """{"epoch":"e","seq":1,"full":true,"sessions":[],"removed":[]}"""))
        assertEquals("factory_summary", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
        client.onInbound(resultFor(lastCallId(), """[{"factoryId":"f1","name":"Toycalc","sequencesDone":1,"sequencesTotal":2,"asks":[]}]"""))
        assertEquals("Toycalc", client.sessions.factories.factories.value.single().name)

        client.sessions.refreshSessions()
        client.onInbound(resultFor(lastCallId(), """{"epoch":"e","seq":2,"full":false,"sessions":[],"removed":[]}"""))

        assertEquals("session_list", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    // ---- the session change feed: what replaced the two-second poll ----------

    private fun sessionListCalls(): List<JSONObject> = sent
        .map { JSONObject(String(it, Charsets.UTF_8)) }
        .filter { it.getString("method") == "session_list" }

    private fun changesNotice(seq: Long, kind: String = "sessions"): ByteArray =
        """{"v":1,"t":"changes","kind":"$kind","seq":$seq}""".toByteArray(Charsets.UTF_8)

    private fun delta(seq: Long, sessions: String = "[]", removed: String = "[]", full: Boolean = false): String =
        """{"epoch":"e1","seq":$seq,"full":$full,"sessions":$sessions,"removed":$removed}"""

    /** Watch, and answer the first fetch with a whole list at [seq]. */
    private fun watchAndLoad(seq: Long, sessions: String) {
        client.sessions.watchSessions(true)
        client.onInbound(resultFor(lastCallId(), delta(seq, sessions, full = true)))
    }

    @Test
    fun `watching sessions fetches the whole list once and then asks for nothing`() {
        client.sessions.watchSessions(true)

        val first = sessionListCalls().single()
        assertEquals(0L, first.getJSONObject("params").getLong("since"))
        assertFalse(first.getJSONObject("params").has("epoch"))

        client.onInbound(resultFor(lastCallId(), delta(4, """[{"id":"s1","name":"work"}]""", full = true)))
        repeat(30) { client.sessions.refreshStaleSessions() }

        // The poll this replaced would have sent thirty more.
        assertEquals(1, sessionListCalls().size)
        assertEquals(listOf("s1"), client.sessions.state.sessions.value.map { it.id })
    }

    @Test
    fun `a change notice makes a watched list fetch only what moved since its cursor`() {
        watchAndLoad(4, """[{"id":"s1","name":"work"},{"id":"s2","name":"play"}]""")

        client.onInbound(changesNotice(5))

        val params = sessionListCalls().last().getJSONObject("params")
        assertEquals(4L, params.getLong("since"))
        assertEquals("e1", params.getString("epoch"))

        client.onInbound(resultFor(lastCallId(), delta(5, """[{"id":"s2","name":"renamed"}]""")))

        // s1 was not in the reply and is untouched; s2 took its new value.
        assertEquals(listOf("renamed", "work"), client.sessions.state.sessions.value.map { it.name })
    }

    @Test
    fun `a delta removes the sessions it names`() {
        watchAndLoad(4, """[{"id":"s1","name":"work"},{"id":"s2","name":"play"}]""")
        client.onInbound(changesNotice(5))

        client.onInbound(resultFor(lastCallId(), delta(5, removed = """["s1"]""")))

        assertEquals(listOf("s2"), client.sessions.state.sessions.value.map { it.id })
    }

    @Test
    fun `a notice that arrives while nobody is looking waits for the screen`() {
        watchAndLoad(4, """[{"id":"s1","name":"work"}]""")
        client.sessions.watchSessions(false)

        client.onInbound(changesNotice(5))
        repeat(10) { client.sessions.refreshStaleSessions() }
        assertEquals(1, sessionListCalls().size)

        client.sessions.watchSessions(true)
        assertEquals(2, sessionListCalls().size)
    }

    @Test
    fun `a notice for a seq this phone already holds is not news`() {
        watchAndLoad(4, """[{"id":"s1","name":"work"}]""")

        client.onInbound(changesNotice(4))
        client.onInbound(changesNotice(3))

        assertEquals(1, sessionListCalls().size)
    }

    @Test
    fun `a notice of a kind this build does not mirror is ignored`() {
        watchAndLoad(4, "[]")

        client.onInbound(changesNotice(9, kind = "plans"))

        assertEquals(1, sessionListCalls().size)
    }

    @Test
    fun `a fetch the link could not carry is made as soon as it can`() {
        linked = false
        client.sessions.watchSessions(true)
        client.sessions.refreshStaleSessions()
        assertTrue(sent.isEmpty())

        linked = true
        client.sessions.refreshStaleSessions()

        assertEquals(1, sessionListCalls().size)
    }

    @Test
    fun `a refused list is not asked for again and again`() {
        client.sessions.watchSessions(true)
        client.onInbound(errorFor(lastCallId(), HelmClient.MOBILE_DENY_MESSAGE))

        repeat(10) { client.sessions.refreshStaleSessions() }

        assertEquals(1, sessionListCalls().size)
        assertEquals(Reach.Denied, client.sessions.state.reach.value)
    }

    @Test
    fun `a new link is asked afresh — its Helm may have restarted and owes no notice`() {
        watchAndLoad(4, """[{"id":"s1","name":"work"}]""")

        client.onLinkLost()
        client.onLinkUp()

        // The cursor still rides along: a Helm that did NOT restart answers a delta.
        val params = sessionListCalls().last().getJSONObject("params")
        assertEquals(2, sessionListCalls().size)
        assertEquals(4L, params.getLong("since"))
    }

    @Test
    fun `a cursor from before a Helm restart is answered whole and replaces the list`() {
        watchAndLoad(40, """[{"id":"old","name":"old"}]""")
        client.onInbound(changesNotice(41))

        client.onInbound(
            resultFor(lastCallId(), """{"epoch":"e2","seq":1,"full":true,"sessions":[{"id":"new","name":"new"}],"removed":[]}"""),
        )

        assertEquals(listOf("new"), client.sessions.state.sessions.value.map { it.id })
        // seq 2 of the NEW epoch is news even though it is far below the old cursor.
        client.onInbound(changesNotice(2))
        assertEquals("e2", sessionListCalls().last().getJSONObject("params").getString("epoch"))
    }

    @Test
    fun `the watching pass re-reports a chat cursor the link never heard`() {
        watchAndLoad(4, "[]")
        client.onInbound(resultFor(firstCallId(), "null"))
        // The link goes and comes back without the link-up hook firing at all.
        client.onLinkLost()
        sent.clear()

        client.sessions.refreshStaleSessions()

        val methods = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }
        assertEquals(listOf("__chat_cursor__", "session_list"), methods)
    }

    @Test
    fun `an answer that arrives after the link dropped is not applied twice`() {
        client.sessions.sendChat("s1", "carry on")
        val id = lastCallId()
        client.onLinkLost()

        client.onInbound(resultFor(id, "null"))

        // Still Failed: the link-lost verdict stands, and the late result found
        // no pending entry to settle.
        assertEquals(Delivery.Failed, client.sessions.chats.thread("s1").single().delivery)
    }

    @Test
    fun `a flood of unanswered calls cannot grow without bound`() {
        repeat(40) { client.sessions.sendChat("s1", "message $it") }

        // The oldest are abandoned to make room; the newest stay outstanding.
        val thread = client.sessions.chats.thread("s1")
        assertEquals(Delivery.Failed, thread.first().delivery)
        assertEquals(Delivery.Sending, thread.last().delivery)
    }

    @Test
    fun `the permitted surface is asked for, never assumed`() {
        client.workspace.refreshCapabilities()

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("__mobile_tools__", record.getString("method"))

        client.onInbound(resultFor(lastCallId(), """{"tools":[{"name":"session_compact"}]}"""))
        assertTrue(client.workspace.capabilities.allows("session_compact"))
        assertFalse(client.workspace.capabilities.allows("session_create"))
    }

    @Test
    fun `a discovery that is refused leaves the surface unknown, not empty`() {
        client.workspace.refreshCapabilities()

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        // "We could not ask" must not render as "you may not": the sheet greys
        // either way, but only one of them may claim a permission verdict.
        assertEquals(Capabilities.Unknown, client.workspace.capabilities.state.value)
    }

    @Test
    fun `the surface is forgotten with the link so a reconnect re-asks`() {
        client.workspace.refreshCapabilities()
        client.onInbound(resultFor(lastCallId(), """{"tools":[{"name":"session_close"}]}"""))

        client.onLinkLost()

        assertEquals(Capabilities.Unknown, client.workspace.capabilities.state.value)
    }

    @Test
    fun `a snapshot asks for a numeric line count and the rendered screen`() {
        assertTrue(client.sessions.readTerminal("s1", 200))

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        // A NUMBER, not "200": the desktop reads lines with a typeof check and
        // silently answers the default tail for a quoted one.
        assertEquals(200, params.get("lines"))
        assertEquals("screen", params.getString("mode"))
        assertFalse(params.getBoolean("stripBlankLines"))
    }

    @Test
    fun `a ComfyUI chat call carries model size and uploaded input image`() {
        client.sessions.sendChat(
            "s1", "a landscape", comfyProfileId = "flux", comfyImageSizeId = "qhd-landscape",
            comfyInputImagePath = "C:\\Users\\oscar\\Helm\\tmp\\inbox\\one\\source.png",
        )

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("flux", params.getString("comfyProfileId"))
        assertEquals("qhd-landscape", params.getString("comfyImageSizeId"))
        assertEquals("C:\\Users\\oscar\\Helm\\tmp\\inbox\\one\\source.png", params.getString("comfyInputImagePath"))
    }

    @Test
    fun `a snapshot falls back to the cleaned tail when screen mode is unsupported`() {
        assertTrue(client.sessions.readTerminal("s1", 200))
        client.onInbound(errorFor(lastCallId(), "mode must be one of raw, stripped, or both"))

        val fallback = JSONObject(String(sent.last(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("stripped", fallback.getString("mode"))
        assertFalse(fallback.getBoolean("stripBlankLines"))
    }

    @Test
    fun `a snapshot past the buffer never reaches the radio`() {
        assertFalse(client.sessions.readTerminal("s1", HelmClient.MAX_SNAPSHOT_LINES + 1))
        assertFalse(client.sessions.readTerminal("s1", 0))

        assertTrue(sent.isEmpty())
        assertTrue(client.workspace.control.terminal.value.snapshot is Snapshot.Failed)
    }

    @Test
    fun `a snapshot result lands as lines and a refusal lands as a failure`() {
        client.sessions.readTerminal("s1", 50)
        client.onInbound(resultFor(lastCallId(), """{"stripped":["$ ls","a.txt"]}"""))
        assertEquals(Snapshot.Lines(listOf("$ ls", "a.txt"), 50), client.workspace.control.terminal.value.snapshot)

        client.sessions.readTerminal("s1", 50)
        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))
        assertTrue(client.workspace.control.terminal.value.snapshot is Snapshot.Failed)
    }

    @Test
    fun `a live terminal read keeps the shown screen while the next one is in flight`() {
        client.sessions.watchTerminal("s1")
        client.onInbound(resultFor(lastCallId(), """{"screen":["$ ls"]}"""))

        client.sessions.watchTerminal("s1")

        assertEquals(listOf("$ ls"), (client.workspace.control.terminal.value.snapshot as Snapshot.Lines).lines)
    }

    @Test
    fun `a failed live read keeps the last screen and marks it stale`() {
        client.sessions.watchTerminal("s1")
        client.onInbound(resultFor(lastCallId(), """{"screen":["$ ls"]}"""))

        client.sessions.watchTerminal("s1")
        client.onInbound(errorFor(lastCallId(), "Helm did not answer"))

        val shown = client.workspace.control.terminal.value.snapshot as Snapshot.Lines
        assertEquals(listOf("$ ls"), shown.lines)
        assertTrue(shown.stale)
    }

    @Test
    fun `a late terminal answer for the previous session is dropped`() {
        client.sessions.watchTerminal("s1")
        val late = lastCallId()
        client.sessions.watchTerminal("s2")

        client.onInbound(resultFor(late, """{"screen":["s1 text"]}"""))

        assertFalse(client.workspace.control.terminal.value.snapshot is Snapshot.Lines)
    }

    @Test
    fun `a live read is not re-asked while the last one is unanswered`() {
        assertTrue(client.sessions.watchTerminal("s1"))
        assertFalse(client.sessions.watchTerminal("s1"))
        assertEquals(1, sent.size)

        client.onInbound(resultFor(lastCallId(), """{"screen":["$ ls"]}"""))

        assertTrue(client.sessions.watchTerminal("s1"))
    }

    @Test
    fun `a failing live read settles on the failure instead of flickering to loading`() {
        client.sessions.watchTerminal("s1")
        client.onInbound(errorFor(lastCallId(), "Helm did not answer"))

        client.sessions.watchTerminal("s1")

        assertTrue(client.workspace.control.terminal.value.snapshot is Snapshot.Failed)
    }

    @Test
    fun `a late sheet snapshot does not paint over the terminal tab`() {
        client.sessions.readTerminal("s1", 200)
        val sheet = lastCallId()
        client.sessions.watchTerminal("s2")

        client.onInbound(resultFor(sheet, """{"screen":["s1 tail"]}"""))

        assertFalse(client.workspace.control.terminal.value.snapshot is Snapshot.Lines)
    }

    @Test
    fun `confirmed terminal input re-reads the screen at once`() {
        client.sessions.watchTerminal("s1")
        client.onInbound(resultFor(lastCallId(), """{"screen":["$ "]}"""))
        client.sessions.sendTerminal("s1", "ls{Enter}")

        client.onInbound(resultFor(lastCallId(), "{}"))

        assertEquals("session_read_terminal", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `input confirmed mid-read queues one more read after it`() {
        client.sessions.watchTerminal("s1")
        val read = lastCallId()
        client.sessions.sendTerminal("s1", "ls{Enter}")
        client.onInbound(resultFor(lastCallId(), "{}"))
        val before = sent.size

        client.onInbound(resultFor(read, """{"screen":["$ "]}"""))

        assertEquals(before + 1, sent.size)
        assertEquals("session_read_terminal", JSONObject(String(sent.last(), Charsets.UTF_8)).getString("method"))
    }

    @Test
    fun `terminal input goes out as session_send_input with no implied submit`() {
        client.sessions.sendTerminal("s1", "{Up}")

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_send_input", call.getString("method"))
        val params = call.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("{Up}", params.getString("sequence"))
        assertFalse(params.optBoolean("impliedSubmit", false))
    }

    @Test
    fun `a refusal for a permitted-looking action is a rule, not a dropped link`() {
        // The capability cache says yes — the gate is still the authority, and it
        // can refuse for a reason the cache cannot see (an allow-list edited since,
        // a disabled device). That outcome must be READABLE, not a crash and not
        // silence, and it must not be confused with the link going.
        client.workspace.capabilities.apply(JSONObject("""{"tools":[{"name":"session_close"}]}"""))

        client.sessions.closeSession("s1")
        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertNotice(SessionAction.Close, ActionOutcome.Refused)
    }

    @Test
    fun `a control action with no link to carry it reports the link, not a refusal`() {
        linked = false

        assertFalse(client.sessions.compact("s1"))

        val notice = client.workspace.control.notice.value!!
        assertEquals(SessionAction.Compact, notice.action)
        assertTrue(notice.outcome is ActionOutcome.Failed)
    }

    @Test
    fun `stop sends Esc to the session as terminal input`() {
        client.sessions.stop("s1")

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_send_input", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))
        assertEquals("{Esc}", call.getJSONObject("params").getString("sequence"))

        client.onInbound(resultFor(lastCallId(), "{}"))
        assertNotice(SessionAction.Stop, ActionOutcome.Done)
    }

    @Test
    fun `clear asks Helm to clear the session's context`() {
        client.sessions.clear("s1")

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_clear", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))

        client.onInbound(resultFor(lastCallId(), "{}"))
        assertNotice(SessionAction.Clear, ActionOutcome.Done)
    }

    @Test
    fun `helm compact asks Helm to strip and reload the session's context`() {
        client.sessions.quickCompact("s1")

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_quick_compact", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))

        client.onInbound(resultFor(lastCallId(), "{}"))
        assertNotice(SessionAction.HelmCompact, ActionOutcome.Done)
    }

    @Test
    fun `switch cli carries the session and the picked cli type`() {
        client.sessions.switchCli("s1", "codex")

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).also {
            assertEquals("session_switch_cli", it.getString("method"))
        }.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("codex", params.getString("cliType"))

        client.onInbound(resultFor(lastCallId(), "{}"))
        assertNotice(SessionAction.SwitchCli, ActionOutcome.Done)
    }

    @Test
    fun `clone asks Helm to fork the session`() {
        client.sessions.cloneSession("s1")

        val call = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_clone", call.getString("method"))
        assertEquals("s1", call.getJSONObject("params").getString("sessionId"))

        client.onInbound(resultFor(lastCallId(), "{}"))
        assertNotice(SessionAction.Clone, ActionOutcome.Done)
    }

    @Test
    fun `spawn sends the arguments session_create needs and carries the created id back`() {
        client.sessions.spawn(dirPath = "x:\\coding\\gamepad-cli-hub", cliType = "claudecode", name = "kitchen")

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("x:\\coding\\gamepad-cli-hub", params.getString("dirPath"))
        assertEquals("claudecode", params.getString("cliType"))
        assertEquals("kitchen", params.getString("name"))

        // The real wire shape: spawnCli answers {id: ...}, and that id is what
        // opens the new thread.
        client.onInbound(resultFor(lastCallId(), """{"id":"s9"}"""))
        assertNotice(SessionAction.Spawn, ActionOutcome.Done)
        assertEquals(SpawnProgress.Opening("s9"), client.workspace.control.spawn.value)
    }

    @Test
    fun `a blank name is omitted from the wire so the desktop names the session`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "  ")

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("/work", params.getString("dirPath"))
        assertEquals("claudecode", params.getString("cliType"))
        assertFalse(params.has("name"))
    }

    @Test
    fun `a spawn answer that names no session does not pretend it did`() {
        client.sessions.spawn(dirPath = "/work", cliType = "claudecode", name = "")

        client.onInbound(resultFor(lastCallId(), """"not an object""""))

        // Done is still Done — the session exists — but navigation must not
        // guess at an id that never arrived.
        assertNotice(SessionAction.Spawn, ActionOutcome.Done)
        assertEquals(SpawnProgress.Opening(null), client.workspace.control.spawn.value)
    }

    @Test
    fun `the CLI catalogue is asked for as a bare tool_list call`() {
        client.workspace.refreshClis()

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("tool_list", record.getString("method"))
        assertFalse(record.has("params"))

        client.onInbound(
            resultFor(
                lastCallId(),
                """[{"cliType":"claudecode","name":"Claude Code","kind":"cli"},
                    {"cliType":"codex"}]""",
            ),
        )

        assertEquals(
            listOf(
                HelmCli("claudecode", "Claude Code"),
                HelmCli("codex", "codex"),
            ),
            client.workspace.control.clis.value,
        )
    }

    @Test
    fun `a directory fetch that fails is state on the screen, not silence`() {
        client.workspace.refreshDirectories()

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals("Tool not permitted", client.workspace.control.directoriesError.value)

        // A retry supersedes the failure, and a good answer keeps it cleared.
        client.workspace.refreshDirectories()
        assertNull(client.workspace.control.directoriesError.value)
        client.onInbound(resultFor(lastCallId(), """[{"dirPath":"/work","name":"Work"}]"""))
        assertNull(client.workspace.control.directoriesError.value)
        assertEquals(listOf(HelmDirectory("/work", "Work")), client.workspace.control.directories.value)
    }

    @Test
    fun `a denied session list is remembered as denied`() {
        client.sessions.refreshSessions()

        client.onInbound(errorFor(lastCallId(), HelmClient.MOBILE_DENY_MESSAGE))

        // The screen may now say the phone has no permissions granted yet.
        assertEquals(Reach.Denied, client.sessions.state.reach.value)
    }

    @Test
    fun `a call that never reached the radio is not a denial`() {
        // THE distinction this plan turns on. The user's phone refused 40+ polls
        // locally because the link was down. Calling that "denied" would send
        // them hunting a permissions setting that was never the problem.
        linked = false

        assertFalse(client.sessions.refreshSessions())

        assertEquals(Reach.Never, client.sessions.state.reach.value)
    }

    @Test
    fun `an answer that arrived and could not be read says so instead of showing nothing`() {
        client.sessions.refreshSessions()
        client.onInbound(resultFor(lastCallId(), """[{"id":"s1","name":"work"}]"""))

        client.sessions.refreshSessions()
        // `ok` on the wire carrying a shape parseList cannot read — the failure
        // this app is worst at, because it used to render as "no sessions".
        client.onInbound(resultFor(lastCallId(), """{"items":[]}"""))

        assertEquals(Reach.Undecodable, client.sessions.state.reach.value)
        assertEquals(listOf("s1"), client.sessions.state.sessions.value.map { it.id })
    }

    @Test
    fun `the artifact list is asked for per session and lands in the repository`() {
        client.artifacts.refreshArtifacts("s1")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_list", record.getString("method"))
        assertEquals("s1", record.getJSONObject("params").getString("sessionId"))

        client.onInbound(
            resultFor(
                lastCallId(),
                """[{"id":"a1","title":"Report","kind":"markdown","versionCount":2,"createdAt":1,"updatedAt":2}]""",
            ),
        )

        val ready = client.artifacts.state.list.value as ArtifactList.Ready
        assertEquals("Report", ready.artifacts.single().title)
    }

    @Test
    fun `a failed artifact list is state on the screen, not silence`() {
        client.artifacts.refreshArtifacts("s1")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        val failed = client.artifacts.state.list.value as ArtifactList.Failed
        assertEquals("Tool not permitted", failed.message)
    }

    @Test
    fun `an artifact read asks for the session, the id and the version together`() {
        client.artifacts.readArtifact("s1", "a1", version = 3)

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("a1", params.getString("artifactId"))
        // A NUMBER, like every other count on this link: the desktop reads the
        // version with a type check and ignores a quoted one.
        assertEquals(3, params.get("version"))
    }

    @Test
    fun `the version is omitted from the wire when the latest is wanted`() {
        client.artifacts.readArtifact("s1", "a1", version = null)

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertFalse(params.has("version"))
    }

    @Test
    fun `an artifact read result lands as metadata plus the one body`() {
        client.artifacts.readArtifact("s1", "a1", version = null)
        client.onInbound(
            resultFor(
                lastCallId(),
                """{"id":"a1","title":"Report","kind":"markdown","versionCount":2,"createdAt":1,"updatedAt":2,""" +
                    """"requestedVersion":2,"requestedVersionContent":"# Report"}""",
            ),
        )

        val done = client.artifacts.state.read.value as ArtifactRead.Done
        assertEquals("Report", done.read.artifact.title)
        assertEquals("# Report", done.read.content)
    }

    @Test
    fun `an unreadable artifact read says so instead of loading forever`() {
        client.artifacts.readArtifact("s1", "a1", version = null)

        client.onInbound(resultFor(lastCallId(), """{"items":[]}"""))

        assertTrue(client.artifacts.state.read.value is ArtifactRead.Failed)
    }

    // ---------------------------------------------------------- artifact writes

    @Test
    fun `a create asks for the markdown-only kind and names the session and body`() {
        client.artifacts.createArtifact("s1", "  Note  ", "# body")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_create", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("Note", params.getString("title"))
        // 'md' — the desktop's session-addressed create refuses any other kind,
        // so a phone-authored artifact is markdown by construction.
        assertEquals("md", params.getString("kind"))
        assertEquals("# body", params.getString("content"))
        assertEquals("normal", params.getString("intent"))

        // The real wire shape: createArtifact answers the full Artifact, and the
        // id inside it is what opens the new artifact's detail screen.
        client.onInbound(resultFor(lastCallId(), """{"id":"a9","title":"Note","kind":"markdown","versions":[]}"""))
        assertNotice(SessionAction.CreateArtifact, ActionOutcome.Done)
        // The minted id is parked as a LANDING — the one-shot the artifacts
        // screens navigate on — because two identical notices must both count.
        assertEquals(
            ArtifactLanding(SessionAction.CreateArtifact, "a9"),
            client.workspace.control.artifactLanding.value,
        )
    }

    @Test
    fun `a create answer that names no artifact does not pretend it did`() {
        client.artifacts.createArtifact("s1", "Note", "# body")

        client.onInbound(resultFor(lastCallId(), """"not an object""""))

        // Done is still Done — the artifact exists — but navigation must not
        // guess at an id that never arrived.
        assertNotice(SessionAction.CreateArtifact, ActionOutcome.Done)
        // A landing is parked even when the answer named no id, so the editor
        // still closes for the list, where the new row is one pull away.
        assertEquals(
            ArtifactLanding(SessionAction.CreateArtifact, null),
            client.workspace.control.artifactLanding.value,
        )
    }

    @Test
    fun `a manifesto create carries intent over the session-addressed wire`() {
        client.artifacts.createArtifact("s1", "Rules", "Keep this", intent = ArtifactIntent.Manifesto)

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("manifesto", params.getString("intent"))
    }

    @Test
    fun `a body too big for the link is refused before the radio sees it`() {
        val big = "x".repeat(ArtifactRules.MAX_EDIT_ESCAPED_BYTES + 1)

        assertFalse(client.artifacts.createArtifact("s1", "Note", big))
        assertEquals(SessionAction.CreateArtifact, client.workspace.control.notice.value!!.action)
        assertTrue(client.workspace.control.notice.value!!.outcome is ActionOutcome.Failed)

        assertFalse(client.artifacts.reviseArtifact("s1", "a1", body(big)))
        assertEquals(SessionAction.ReviseArtifact, client.workspace.control.notice.value!!.action)
        assertTrue(client.workspace.control.notice.value!!.outcome is ActionOutcome.Failed)

        // An oversized frame tears the link — the one failure this app is worst
        // at — so an authored body that cannot fit never leaves the phone.
        assertTrue(sent.isEmpty())
    }

    @Test
    fun `a revise sends the session, the artifact and the new body, and adds no second ask`() {
        client.artifacts.reviseArtifact("s1", "a1", body("# v2"))

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_update", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("a1", params.getString("artifactId"))
        assertEquals("# v2", params.getString("content"))
        assertFalse("an unchanged title stays off the wire", params.has("title"))

        client.onInbound(resultFor(lastCallId(), """{"id":"a1","versions":[]}"""))
        assertNotice(SessionAction.ReviseArtifact, ActionOutcome.Done)
        // The artifacts screens re-pull on every visit, so a write adds no
        // refresh of its own — the next visit reconciles the list for free.
        assertEquals(1, sent.size)
    }

    /** A revise of artifact "Report" whose body was "# v1". */
    private fun body(content: String, title: String = "Report") =
        ArtifactRules.Revision("Report", "# v1", title, content)

    @Test
    fun `a rename sends the trimmed title, and an unchanged body stays off the wire`() {
        client.artifacts.reviseArtifact("s1", "a1", body("# v1", title = "  Renamed "))

        val params = JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params")
        assertEquals("Renamed", params.getString("title"))
        assertFalse("an unchanged body would append a duplicate version", params.has("content"))
    }

    @Test
    fun `a revise with nothing changed and nothing staged sends nothing`() {
        assertFalse(client.artifacts.reviseArtifact("s1", "a1", body("# v1")))
        assertTrue(sent.isEmpty())
    }

    @Test
    fun `a metadata-only intent revise sends no content or title`() {
        client.artifacts.reviseArtifact("s1", "a1", body("# v1"), intent = ArtifactIntent.Manifesto)

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_set_intent", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("manifesto", params.getString("intent"))
        assertFalse(params.has("content"))
        assertFalse(params.has("title"))
    }

    @Test
    fun `a revise refusal is a rule, not a dropped link`() {
        client.artifacts.reviseArtifact("s1", "a1", body("# v2"))

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertNotice(SessionAction.ReviseArtifact, ActionOutcome.Refused)
    }

    @Test
    fun `a delete is aimed at exactly one artifact and adds no second ask`() {
        client.artifacts.deleteArtifact("s1", "a1")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_delete", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("a1", params.getString("artifactId"))
        // Targeted, and nothing else: there is no bulk delete on the wire and
        // this app must not grow one.
        assertEquals(setOf("sessionId", "artifactId"), params.keySet().toSet())

        client.onInbound(resultFor(lastCallId(), """{"id":"a1","deleted":true}"""))
        assertNotice(SessionAction.DeleteArtifact, ActionOutcome.Done)
        assertEquals(1, sent.size)
    }

    @Test
    fun `a delete refusal is a rule, not a dropped link`() {
        client.artifacts.deleteArtifact("s1", "a1")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertNotice(SessionAction.DeleteArtifact, ActionOutcome.Refused)
    }

    @Test
    fun `a download fetches the file and stays quiet until it lands`() {
        client.artifacts.downloadArtifact("s1", "a1", version = null)

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("session_artifact_download", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("a1", params.getString("artifactId"))
        assertFalse(params.has("version"))

        client.onInbound(
            blobFor(
                lastCallId(),
                filename = "Perf-report.md",
                mimeType = "text/markdown",
                body = "hello".toByteArray(Charsets.UTF_8),
                version = 2,
            ),
        )

        val ready = client.artifacts.state.save.value as ArtifactSave.Ready
        assertEquals("Perf-report.md", ready.file.filename)
        assertEquals("text/markdown", ready.file.mimeType)
        assertEquals("hello", String(ready.file.bytes, Charsets.UTF_8))
        // The bytes are on the phone, not on disk yet: a Done notice now would
        // claim a save that has not happened.
        assertNull(client.workspace.control.notice.value)
    }

    @Test
    fun `a download of one version asks for it as a number`() {
        client.artifacts.downloadArtifact("s1", "a1", version = 3)

        assertEquals(3, JSONObject(String(sent.single(), Charsets.UTF_8)).getJSONObject("params").get("version"))
    }

    @Test
    fun `a refused download is a rule and leaves no file`() {
        client.artifacts.downloadArtifact("s1", "a1")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertNotice(SessionAction.SaveArtifact, ActionOutcome.Refused)
        assertTrue(client.artifacts.state.save.value is ArtifactSave.Failed)
    }

    @Test
    fun `a download answer that is not a file says so`() {
        client.artifacts.downloadArtifact("s1", "a1")

        client.onInbound(resultFor(lastCallId(), """{"items":[]}"""))

        assertTrue(client.artifacts.state.save.value is ArtifactSave.Failed)
    }

    @Test
    fun `a download with no link to carry it fails the ask`() {
        linked = false

        assertFalse(client.artifacts.downloadArtifact("s1", "a1"))

        assertTrue(client.artifacts.state.save.value is ArtifactSave.Failed)
    }

    // -------------------------------------------------------- artifact attachments

    private fun attachment(sizeBytes: Long) =
        HelmArtifactAttachment(
            id = "att7",
            filename = "chart.png",
            contentType = "image/png",
            sizeBytes = sizeBytes,
            createdAtEpochMs = 1L,
        )

    private val attachmentKey = artifactAttachmentKey("a1", "att7")

    /**
     * THE REGRESSION. The desktop ALWAYS slices an attachment download and
     * defaults the length to one slice budget, so an ask with no offset answers
     * the FIRST slice only. This screen used to make exactly that ask and save
     * the answer as the whole file — which is why large images arrived corrupt.
     */
    @Test
    fun `an attachment download asks for a slice, with an offset and a length`() {
        client.artifacts.downloadArtifactAttachment("s1", "a1", attachment(sizeBytes = 5))

        val record = JSONObject(String(sent.first(), Charsets.UTF_8))
        assertEquals("session_artifact_download", record.getString("method"))
        val params = record.getJSONObject("params")
        // attachmentId REPLACES version on the wire — the desktop refuses the two
        // together — and offset/length are what make the answer a known quantity.
        assertEquals(
            setOf("sessionId", "artifactId", "attachmentId", "offset", "length"),
            params.keySet().toSet(),
        )
        assertEquals("s1", params.getString("sessionId"))
        assertEquals("a1", params.getString("artifactId"))
        assertEquals("att7", params.getString("attachmentId"))
        assertEquals(0L, params.getLong("offset"))
        assertTrue(params.getInt("length") > 0)
    }

    @Test
    fun `an attachment bigger than one slice is fetched in more than one ask`() {
        // Three slices' worth over Bluetooth, which is the transport a test link
        // reports: one ask could only ever answer a third of it.
        val slice = ATTACHMENT_SLICE_BYTES_BLE
        client.artifacts.downloadArtifactAttachment("s1", "a1", attachment(sizeBytes = slice * 3L))

        val offsets = sent.map { JSONObject(String(it, Charsets.UTF_8)).getJSONObject("params").getLong("offset") }
        assertTrue("a multi-slice file must take more than one ask", offsets.size > 1)
        assertEquals(listOf(0L, slice.toLong()), offsets.take(2))
    }

    @Test
    fun `an attachment's slices assemble into the file the sink is handed`() {
        val slice = ATTACHMENT_SLICE_BYTES_BLE
        val source = ByteArray(slice + 10) { (it % 251).toByte() }
        var saved: ByteArray? = null
        var savedName: String? = null
        client.artifacts.saveAttachment = { name, _, bytes ->
            savedName = name
            saved = bytes.readBytes()
            SavedFile("Downloads/Helm/chart.png", "content://downloads/7")
        }

        client.artifacts.downloadArtifactAttachment("s1", "a1", attachment(sizeBytes = source.size.toLong()))
        answerSlice(offsetOf(sent[0]), source, slice)
        answerSlice(offsetOf(sent[1]), source, slice)

        // Byte for byte, not merely the right length: a truncation that lands on
        // a slice boundary has the right prefix and the wrong file.
        assertTrue(source.contentEquals(saved))
        assertEquals("chart.png", savedName)
        assertEquals(
            PullState.Ready("Downloads/Helm/chart.png", "content://downloads/7"),
            client.artifacts.state.attachmentPulls.pullState(attachmentKey),
        )
    }

    @Test
    fun `opening a gallery preview uses the cache sink and marks it as preview only`() {
        val source = byteArrayOf(1, 3, 5, 7, 9)
        var previewBytes: ByteArray? = null
        client.artifacts.saveAttachment = { _, _, _ -> error("a preview must not save to Downloads") }
        client.artifacts.savePreviewAttachment = { _, _, bytes ->
            previewBytes = bytes.readBytes()
            SavedFile("Temporary preview", "content://previews/1")
        }

        client.artifacts.previewArtifactAttachment("s1", "a1", attachment(sizeBytes = source.size.toLong()))
        answerSlice(0, source, ATTACHMENT_SLICE_BYTES_BLE)

        assertTrue(source.contentEquals(previewBytes))
        assertEquals(
            PullState.Ready("Temporary preview", "content://previews/1", previewOnly = true),
            client.artifacts.state.attachmentPulls.pullState(attachmentKey),
        )
    }

    @Test
    fun `a refused attachment download says so on the row it belongs to`() {
        client.artifacts.downloadArtifactAttachment("s1", "a1", attachment(sizeBytes = 5))

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals(
            PullState.Failed("Tool not permitted"),
            client.artifacts.state.attachmentPulls.pullState(attachmentKey),
        )
        // The body download's save state is a different machine and is untouched:
        // an attachment is not what the Save row is narrating.
        assertEquals(ArtifactSave.Idle, client.artifacts.state.save.value)
    }

    /** Answer the ask at [offset] with the slice of [source] it named. */
    private fun answerSlice(offset: Long, source: ByteArray, slice: Int) {
        val from = offset.toInt()
        val to = minOf(from + slice, source.size)
        client.onInbound(
            blobFor(
                callIdAt(offset),
                filename = "chart.png",
                mimeType = "image/png",
                body = source.copyOfRange(from, to),
                offset = offset,
                total = source.size.toLong(),
                eof = to >= source.size,
            ),
        )
    }

    private fun offsetOf(frame: ByteArray): Long =
        JSONObject(String(frame, Charsets.UTF_8)).getJSONObject("params").getLong("offset")

    /** The call id of the ask that named [offset] — the pipeline has several out. */
    private fun callIdAt(offset: Long): String =
        sent.map { JSONObject(String(it, Charsets.UTF_8)) }
            .first { it.optJSONObject("params")?.optLong("offset", -1L) == offset }
            .getString("id")

    @Test
    fun `the artifact list hands the repository each artifact's attachments`() {
        client.artifacts.refreshArtifacts("s1")

        client.onInbound(
            resultFor(
                lastCallId(),
                """[{"id":"a1","title":"Report","kind":"markdown","versionCount":1,"createdAt":1,"updatedAt":2,""" +
                    """"attachments":[{"id":"att1","filename":"chart.png","contentType":"image/png","sizeBytes":9,"createdAt":3}]}]""",
            ),
        )

        val ready = client.artifacts.state.list.value as ArtifactList.Ready
        val attachments = ready.artifacts.single().attachments
        assertEquals(listOf("att1"), attachments.map { it.id })
        assertEquals("chart.png", attachments.single().filename)
        assertEquals("image/png", attachments.single().contentType)
        assertEquals(9L, attachments.single().sizeBytes)
    }

    @Test
    fun `a re-read of a body already read shows the cached body while it refreshes`() {
        client.artifacts.readArtifact("s1", "a1", version = null)
        client.onInbound(
            resultFor(
                lastCallId(),
                """{"id":"a1","title":"Report","kind":"markdown","versionCount":2,"createdAt":1,"updatedAt":2,""" +
                    """"requestedVersion":2,"requestedVersionContent":"# Report"}""",
            ),
        )

        client.artifacts.readArtifact("s1", "a1", version = null)

        // The repository cached the answer; the re-ask surfaces it instead of a
        // blank Loading, and the fresh answer will overwrite it on arrival.
        val refreshing = client.artifacts.state.read.value as ArtifactRead.Refreshing
        assertEquals("# Report", refreshing.cached.content)
    }

    // -------------------------------------------------------- plans and sequences

    /**
     * THE REGRESSION. The board once asked `plan_list filter=all`, which answers
     * every plan's full description: 419 KB for Helm's own project, ~820 chunks
     * on a 512-byte-chunk link, and the link died mid-transfer so the phone only
     * ever saw a timeout. The tool NAME and the FILTER are the two things that
     * broke, so they are the two things pinned here.
     */
    @Test
    fun `the plan board asks for summaries, never the full-record list`() {
        client.plans.refreshPlans("/work")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("plan_summary", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("/work", params.getString("dirPath"))
        // 'active' is FIXED, not a default something could override: a done plan
        // is noise on a phone, and its description is payload the link has to
        // survive.
        assertEquals("active", params.getString("filter"))
        assertEquals(setOf("dirPath", "filter"), params.keySet().toSet())

        client.onInbound(
            resultFor(
                lastCallId(),
                """[{"id":"p1","humanId":"P-0007","title":"Wire it","status":"coding","blockedBy":["P-0006"]}]""",
            ),
        )

        val ready = client.plans.state.list.value as PlanList.Ready
        assertEquals("Wire it", ready.plans.single().title)
        assertEquals(PlanStatus.Coding, ready.plans.single().status)
        assertEquals(listOf("P-0006"), ready.plans.single().blockedBy)
    }

    @Test
    fun `inbound plan results reach the domain client through the core`() {
        assertTrue(client.plans.refreshPlans("/work"))
        val request = JSONObject(String(sent.single(), Charsets.UTF_8))

        client.onInbound(
            resultFor(request.getString("id"), """[{"id":"p1","title":"Wire it"}]"""),
        )

        val ready = client.plans.state.list.value as PlanList.Ready
        assertEquals("p1", ready.plans.single().id)
    }

    @Test
    fun `a failed plan list is state on the screen, not silence`() {
        client.plans.refreshPlans("/work")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals("Tool not permitted", (client.plans.state.list.value as PlanList.Failed).message)
    }

    @Test
    fun `an unreadable plan list says so instead of showing an empty board`() {
        client.plans.refreshPlans("/work")

        client.onInbound(resultFor(lastCallId(), """{"items":[]}"""))

        assertTrue(client.plans.state.list.value is PlanList.Failed)
    }

    @Test
    fun `one plan is asked for by uuid, the only form plan_get takes`() {
        client.plans.readPlan("p1")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("plan_get", record.getString("method"))
        assertEquals(setOf("uuid"), record.getJSONObject("params").keySet().toSet())
        assertEquals("p1", record.getJSONObject("params").getString("uuid"))

        client.onInbound(
            resultFor(lastCallId(), """{"id":"p1","dirPath":"/work","title":"Wire it","status":"review"}"""),
        )
        assertEquals("Wire it", (client.plans.state.detail.value as PlanDetail.Ready).plan.title)
    }

    @Test
    fun `a refused plan read is state on the screen`() {
        client.plans.readPlan("p1")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals("Tool not permitted", (client.plans.state.detail.value as PlanDetail.Failed).message)
    }

    @Test
    fun `sequences are asked for by directory, never one call per plan`() {
        client.plans.refreshSequences("/work")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("sequence_list", record.getString("method"))
        assertEquals(setOf("dirPath"), record.getJSONObject("params").keySet().toSet())

        client.onInbound(
            resultFor(
                lastCallId(),
                """[{"id":"seq1","dirPath":"/work","title":"Lane","order":1,"memberPlanIds":["p1"]}]""",
            ),
        )

        val ready = client.plans.sequences.list.value as SequenceList.Ready
        assertEquals(listOf("p1"), ready.sequences.single().memberPlanIds)
    }

    @Test
    fun `a failed sequence list is state on the screen`() {
        client.plans.refreshSequences("/work")

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals("Tool not permitted", (client.plans.sequences.list.value as SequenceList.Failed).message)
    }

    @Test
    fun `one sequence is asked for by id`() {
        client.plans.readSequence("seq1")

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("sequence_get", record.getString("method"))
        assertEquals(setOf("id"), record.getJSONObject("params").keySet().toSet())
        assertEquals("seq1", record.getJSONObject("params").getString("id"))

        client.onInbound(resultFor(lastCallId(), """{"id":"seq1","dirPath":"/work","title":"Lane"}"""))
        assertEquals("Lane", (client.plans.sequences.detail.value as SequenceDetail.Ready).sequence.title)
    }

    @Test
    fun `an unreadable sequence read says so instead of loading forever`() {
        client.plans.readSequence("seq1")

        client.onInbound(resultFor(lastCallId(), """{"items":[]}"""))

        assertTrue(client.plans.sequences.detail.value is SequenceDetail.Failed)
    }

    @Test
    fun `the project list is asked for as a bare project_list call`() {
        client.workspace.refreshProjects()

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("project_list", record.getString("method"))
        assertFalse(record.has("params"))

        client.onInbound(resultFor(lastCallId(), """[{"id":"proj1","name":"Helm","canonicalPath":"/h"}]"""))

        assertEquals(
            listOf(HelmProject("proj1", "Helm", "/h")),
            (client.workspace.projects.projects.value as ProjectList.Ready).projects,
        )
    }

    @Test
    fun `a failed project list is state on the screen`() {
        client.workspace.refreshProjects()

        client.onInbound(errorFor(lastCallId(), "Tool not permitted"))

        assertEquals("Tool not permitted", (client.workspace.projects.projects.value as ProjectList.Failed).message)
    }

    @Test
    fun `the timesheet is asked for over the phone-only gate method, never an AI tool`() {
        val ask = com.potatomotato.helm.data.TimeAsk(com.potatomotato.helm.data.TimePeriod.Week, 42L, "proj1")
        client.workspace.refreshTime(ask)

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("__timesheet__", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals("timesheet", params.getString("view"))
        assertEquals("week", params.getString("period"))
        assertEquals(42L, params.getLong("anchor"))
        assertEquals("proj1", params.getString("projectKey"))

        client.onInbound(resultFor(lastCallId(), """{"projects":[]}"""))
        assertTrue(client.workspace.time.state.value is com.potatomotato.helm.data.TimeState.Ready)
    }

    @Test
    fun `the token view uses the same reserved route without a project scope`() {
        val ask = com.potatomotato.helm.data.TimeAsk(
            com.potatomotato.helm.data.TimePeriod.Month,
            84L,
            "ignored-while-viewing-tokens",
            view = com.potatomotato.helm.data.TimeView.Tokens,
        )
        client.workspace.refreshTime(ask)

        val record = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("__timesheet__", record.getString("method"))
        val params = record.getJSONObject("params")
        assertEquals(setOf("view", "period", "anchor"), params.keySet().toSet())
        assertEquals("tokens", params.getString("view"))
        assertEquals("month", params.getString("period"))
        assertEquals(84L, params.getLong("anchor"))

        client.onInbound(resultFor(lastCallId(), """{"sheet":{"columns":[1],
            "rows":[{"cliType":"codex","label":"Codex","tokens":[1200]}],"totals":[1200]},
            "chartModel":{"columns":[1],"labels":["Aug"],"series":[{"key":"cli:codex","label":"Codex",
            "color":"#123456","type":"bar","axis":"tokens","values":[1200]}]}}"""))
        val state = client.workspace.time.state.value as com.potatomotato.helm.data.TimeState.Ready
        val answer = state.answer as com.potatomotato.helm.data.TimeAnswer.Tokens
        assertEquals("Codex", answer.sheet.rows.single().label)
        assertEquals(listOf(1_200L), answer.sheet.totals)
        assertEquals(
            com.potatomotato.helm.data.TimeChartModel(
                listOf(1L), listOf("Aug"),
                listOf(com.potatomotato.helm.data.TimeChartSeries(
                    "cli:codex", "Codex", "#123456",
                    com.potatomotato.helm.data.TimeChartSeriesType.BAR,
                    com.potatomotato.helm.data.TimeChartAxisKind.TOKENS,
                    listOf(1_200.0),
                )),
            ),
            answer.chartModel,
        )
    }

    /**
     * A plan answer and a sequence answer are the same `result` record shape;
     * only the pending id says which repository is waiting for it.
     */
    @Test
    fun `an error routes to the sequence surface and leaves the plan alone`() {
        client.plans.readPlan("p1")
        val planCall = lastCallId()
        client.plans.readSequence("s1")
        val sequenceCall = lastCallId()

        client.onInbound(errorFor(sequenceCall, "Tool not permitted"))

        assertTrue(client.plans.sequences.detail.value is SequenceDetail.Failed)
        assertTrue(client.plans.state.detail.value is PlanDetail.Loading)

        client.onInbound(resultFor(planCall, """{"id":"p1","title":"Wire it"}"""))
        assertTrue(client.plans.state.detail.value is PlanDetail.Ready)
    }

    /** Helm's side of the wire, built with the same codec the desktop is pinned to. */
    @Test
    fun `link up reports the chat cursor the phone holds, as a number param`() {
        client.sessions.chats.receive(
            "desk-1",
            com.potatomotato.helm.wire.MobileRecord.Chat(
                sessionId = "s1", sessionName = "work", text = "kept", at = 1, seq = 12,
            ),
        )
        sent.clear()

        assertTrue(client.onLinkUp())

        val frame = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals("__chat_cursor__", frame.getString("method"))
        assertEquals(12L, frame.getJSONObject("params").getLong("seq"))
    }

    @Test
    fun `link up reports the cursor of the desktop it linked to, not another desktop's`() {
        client.sessions.chats.receive(
            "box",
            com.potatomotato.helm.wire.MobileRecord.Chat(
                sessionId = "box-s", sessionName = "work", text = "box", at = 1, seq = 500,
            ),
        )
        sent.clear()

        desktop = "mac"
        assertTrue(client.onLinkUp())

        val frame = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals(0L, frame.getJSONObject("params").getLong("seq"))
    }

    @Test
    fun `link up with nothing held reports a cursor of zero, asking for the whole journal`() {
        sent.clear()

        assertTrue(client.onLinkUp())

        val frame = JSONObject(String(sent.single(), Charsets.UTF_8))
        assertEquals(0L, frame.getJSONObject("params").getLong("seq"))
    }

    @Test
    fun `link up without a usable link reports nothing rather than throwing`() {
        linked = false

        assertFalse(client.onLinkUp())
        assertTrue(sent.isEmpty())
    }

    private fun resultFor(id: String, resultJson: String): ByteArray =
        """{"v":1,"t":"result","id":"$id","result":$resultJson}""".toByteArray(Charsets.UTF_8)

    /**
     * A binary download reply, built to the documented layout rather than with
     * the production encoder — these are download tests, and the encoder is the
     * upload direction's (pinned by MobileEnvelopeVectorsTest); a download test
     * that round-tripped through it would be testing itself.
     *
     *   marker | record version | uint16be header length | header | raw body
     */
    private fun blobFor(
        id: String,
        filename: String,
        mimeType: String,
        body: ByteArray,
        version: Int? = null,
        offset: Long? = null,
        total: Long? = null,
        eof: Boolean? = null,
    ): ByteArray {
        val header = StringBuilder()
            .append("""{"v":1,"t":"blob","id":"$id","filename":"$filename"""")
            .append(""","mimeType":"$mimeType","size":${body.size}""")
            .apply {
                if (version != null) append(""","version":$version""")
                if (offset != null) append(""","offset":$offset""")
                if (total != null) append(""","total":$total""")
                if (eof != null) append(""","eof":$eof""")
            }
            .append('}')
            .toString()
            .toByteArray(Charsets.UTF_8)
        return byteArrayOf(
            0xb1.toByte(),
            1,
            ((header.size shr 8) and 0xff).toByte(),
            (header.size and 0xff).toByte(),
        ) + header + body
    }

    private fun errorFor(id: String, message: String): ByteArray =
        """{"v":1,"t":"error","id":"$id","error":{"code":-32000,"message":"$message"}}""".toByteArray(Charsets.UTF_8)

    private fun chatBytes(
        sessionId: String,
        text: String,
        at: Long,
        kind: String? = null,
        seq: Long? = null,
        originId: String? = null,
    ): ByteArray =
        (StringBuilder("""{"v":1,"t":"chat","sessionId":"$sessionId","sessionName":"work","text":"$text","at":$at""")
            .apply {
                if (kind != null) append(""","kind":"$kind"""")
                if (seq != null) append(""","seq":$seq""")
                if (originId != null) append(""","originId":"$originId"""")
            }
            .append('}'))
            .toString()
            .toByteArray(Charsets.UTF_8)

    private fun lastCallId(): String = JSONObject(String(sent.last(), Charsets.UTF_8)).getString("id")

    private fun sentMethods(): List<String> = sent.map { JSONObject(String(it, Charsets.UTF_8)).getString("method") }

    private fun firstCallId(): String = JSONObject(String(sent.first(), Charsets.UTF_8)).getString("id")

    /**
     * The last notice said THIS action ended THIS way. The notice carries a
     * sequence nonce so the bar can tell a repeated outcome from the one before
     * it — that nonce is the repository's business, not what these tests claim.
     */
    private fun assertNotice(action: SessionAction, outcome: ActionOutcome) {
        with(client.workspace.control.notice.value!!) {
            assertEquals(action, this.action)
            assertEquals(outcome, this.outcome)
        }
    }

    /** Timeout control stays deterministic: tests advance it, never wall time. */
    private class TestScheduler : ChannelScheduler {
        private val tasks = ArrayDeque<() -> Unit>()
        var cancelled = 0
            private set
        val waiting: Int get() = tasks.size

        override fun schedule(delayMs: Long, action: () -> Unit): Cancellable {
            var active = true
            tasks.add {
                if (active) action()
            }
            return Cancellable {
                if (active) {
                    active = false
                    cancelled++
                }
            }
        }

        fun runNext() = tasks.removeFirst().invoke()
    }
}
