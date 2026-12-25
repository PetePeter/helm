package com.potatomotato.helm.data

import com.potatomotato.helm.ui.components.SessionState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The list behaviour that a poll-driven surface lives or dies on.
 *
 * Nothing here asserts a colour or a composable: the mapping from wire to dot
 * STATE is real logic with a real failure mode (a dot that lies about whether
 * anything is happening), while "the four colours differ" is not a test.
 */
class SessionRepositoryTest {

    @Test
    fun `each activity level maps to the dot state that means the same thing`() {
        val parsed = SessionWire.parseList(
            listOf(
                summary("s1", activityLevel = "active"),
                summary("s2", activityLevel = "inactive"),
                summary("s3", activityLevel = "idle"),
            ).toJsonArray(),
        )!!

        assertEquals(SessionState.Active, parsed[0].activity)
        // The desktop's "inactive" is quiet-but-recently-alive: the phone's Waiting.
        assertEquals(SessionState.Waiting, parsed[1].activity)
        assertEquals(SessionState.Idle, parsed[2].activity)
    }

    @Test
    fun `an unknown or missing activity level falls back to idle instead of crashing`() {
        val parsed = SessionWire.parseList(
            listOf(
                summary("s1", activityLevel = "transcendent"),
                summary("s2", activityLevel = null),
                summary("s3", activityLevel = 7),
            ).toJsonArray(),
        )!!

        assertEquals(3, parsed.size)
        parsed.forEach { assertEquals(it.id, SessionState.Idle, it.activity) }
    }

    @Test
    fun `a huddle is read off its workers' rows, and a missing or malformed one is no huddle`() {
        fun parse(huddle: String?) = SessionWire.parseList(
            JSONArray("""[{"id":"w1"${huddle?.let { ""","huddle":$it""" }.orEmpty()}}]"""),
        )!!.single().huddle

        assertEquals(
            HuddleRecord("p-id", "One plan", listOf("w1", "w2")),
            parse("""{"planId":"p-id","plan":"P-1","title":"One plan","sessionIds":["w1","w2"]}"""),
        )
        assertEquals("P-1", parse("""{"planId":"p-id","plan":"P-1","title":"","sessionIds":["w1","w2"]}""")?.title)
        listOf(null, "true", "{}", """{"planId":"p-id"}""", """{"sessionIds":["w1","w2"]}""").forEach { assertNull(it, parse(it)) }
    }

    @Test
    fun `a session that waits for an answer says so before that it is out of quota or frozen`() {
        val now = 1_000L
        fun alerts(fields: String) = SessionWire.parseList(JSONArray("""[{"id":"w1",$fields}]"""))!!.single().alerts(now)
        val spent = """"quotaUsage":{"weekly":{"usedPercent":100,"resetsAtEpochMs":2000},"measuredAtEpochMs":500}"""

        assertEquals(listOf(SessionAlert.AwaitsAnswer, SessionAlert.Frozen), alerts(""""state":"waiting","frozen":true"""))
        assertEquals(listOf(SessionAlert.AwaitsAnswer), alerts(""""blockedOn":"startup-prompt""""))
        assertEquals(listOf(SessionAlert.AwaitsAnswer), alerts(""""blockedOn":"choice-prompt""""))
        assertEquals(listOf(SessionAlert.OutOfQuota), alerts(spent))
        assertEquals(emptyList<SessionAlert>(), alerts(spent.replace("2000", "900").replace("500", "400")))
    }

    @Test
    fun `a session with no id is dropped rather than taking the list down with it`() {
        val array = JSONArray()
        array.put(JSONObject(mapOf("name" to "nameless")))
        array.put(summary("s1"))

        val parsed = SessionWire.parseList(array)!!
        assertEquals(listOf("s1"), parsed.map { it.id })
    }

    @Test
    fun `a payload that is not a session list is refused, not guessed at`() {
        assertNull(SessionWire.parseList(null))
        assertNull(SessionWire.parseList(JSONObject(mapOf("sessions" to "elsewhere"))))
    }

    @Test
    fun `last-active age and claimed plan arrive on the session`() {
        // The row sub-line, the relative time and the plan pill are drawn from
        // these; the desktop sends them on every session_list result.
        val parsed = SessionWire.parseList(
            listOf(
                JSONObject(
                    mapOf(
                        "id" to "s1",
                        "activityLevel" to "active",
                        "lastActiveAtEpochMs" to 1_700_000_000_000L,
                        "currentPlanId" to "P-0746",
                    ),
                ),
            ).toJsonArray(),
        )!!.single()

        assertEquals(1_700_000_000_000L, parsed.lastActiveAtEpochMs)
        assertEquals("P-0746", parsed.currentPlanId)
    }

    @Test
    fun `eta and learned range parse while old and malformed payloads degrade safely`() {
        val now = 1_700_000_000_000L
        val eta = SessionEta(
            atEpochMs = now + 12 * 60_000,
            range = SessionEtaRange(now + 9 * 60_000, now + 16 * 60_000, 5),
        )
        val parsed = SessionWire.parseList(
            listOf(
                summary("learned").put("eta", JSONObject(mapOf(
                    "at" to eta.atEpochMs,
                    "range" to JSONObject(mapOf(
                        "lo" to eta.range!!.loEpochMs,
                        "hi" to eta.range.hiEpochMs,
                        "samples" to eta.range.samples,
                    )),
                ))),
                summary("old"),
                summary("malformed").put("eta", JSONObject(mapOf("at" to "later"))),
            ).toJsonArray(),
        )!!

        assertEquals(eta, parsed[0].eta)
        assertNull(parsed[1].eta)
        assertNull(parsed[2].eta)
    }

    @Test
    fun `eta start is startedAt, else setAt, and ignored when not before the deadline`() {
        val parsed = SessionWire.parseList(listOf(
            summary("a").put("eta", JSONObject(mapOf("at" to 3000L, "setAt" to 2000L, "startedAt" to 1000L))),
            summary("b").put("eta", JSONObject(mapOf("at" to 3000L, "setAt" to 2000L))),
            summary("c").put("eta", JSONObject(mapOf("at" to 3000L, "setAt" to 4000L))),
        ).toJsonArray())!!
        assertEquals(1000L, parsed[0].eta!!.startedAtEpochMs)
        assertEquals(2000L, parsed[1].eta!!.startedAtEpochMs)
        assertNull(parsed[2].eta!!.startedAtEpochMs)
    }

    @Test
    fun `an eta carried by a session delta replaces the held row`() {
        val repository = SessionRepository()
        val before = summary("s1").put("eta", JSONObject(mapOf("at" to 1_700_000_720_000L)))
        repository.applySnapshot(SessionWire.parseList(listOf(before).toJsonArray())!!)
        val expected = SessionEta(1_700_001_440_000L, SessionEtaRange(1_700_001_260_000L, 1_700_001_680_000L, 5))
        val changed = summary("s1").put("eta", JSONObject(mapOf(
            "at" to expected.atEpochMs,
            "range" to JSONObject(mapOf(
                "lo" to expected.range!!.loEpochMs,
                "hi" to expected.range.hiEpochMs,
                "samples" to expected.range.samples,
            )),
        )))
        val reply = JSONObject(mapOf(
            "epoch" to "e1",
            "seq" to 2,
            "full" to false,
            "sessions" to listOf(changed).toJsonArray(),
            "removed" to JSONArray(),
        ))

        repository.applyChanges(SessionWire.parseChanges(reply)!!)

        assertEquals(expected, repository.find("s1")?.eta)
    }

    @Test
    fun `todos default empty and malformed rows are dropped in input order`() {
        val old = SessionWire.parseList(listOf(summary("old")).toJsonArray())!!.single()
        assertEquals(emptyList<SessionTodo>(), old.todos)

        val todos = JSONArray()
            .put("not an object")
            .put(JSONObject().put("id", "missing-text").put("waiting", false))
            .put(JSONObject().put("id", "first").put("text", "Review the wire field").put("waiting", false))
            .put(JSONObject().put("id", "second").put("text", "Ask the user").put("waiting", true))
            .put(JSONObject().put("id", "bad-waiting").put("text", "Malformed flag").put("waiting", "yes"))

        val parsed = SessionWire.parseList(
            listOf(summary("s1").put("todos", todos)).toJsonArray(),
        )!!.single()

        assertEquals(
            listOf(
                SessionTodo("first", "Review the wire field", false),
                SessionTodo("second", "Ask the user", true),
            ),
            parsed.todos,
        )
    }

    @Test
    fun `todos carried by a session delta replace the held row`() {
        val repository = SessionRepository()
        repository.applySnapshot(SessionWire.parseList(listOf(summary("s1")).toJsonArray())!!)
        val expected = listOf(SessionTodo("t1", "Ship the pane", true))
        val reply = JSONObject(mapOf(
            "epoch" to "e1",
            "seq" to 2,
            "full" to false,
            "sessions" to listOf(
                summary("s1").put("todos", JSONArray().put(JSONObject()
                    .put("id", "t1")
                    .put("text", "Ship the pane")
                    .put("waiting", true))),
            ).toJsonArray(),
            "removed" to JSONArray(),
        ))

        repository.applyChanges(SessionWire.parseChanges(reply)!!)

        assertEquals(expected, repository.find("s1")?.todos)
    }

    @Test
    fun `compact context parses tokens window and level while bad context degrades to absent`() {
        val parsed = SessionWire.parseList(
            JSONArray()
                .put(JSONObject(mapOf("id" to "known", "context" to JSONObject(mapOf(
                    "tokens" to 12_500,
                    "window" to 100_000,
                    "level" to "warn",
                )))))
                .put(JSONObject(mapOf("id" to "bad", "context" to JSONObject(mapOf(
                    "tokens" to "many",
                    "window" to -1,
                    "level" to "unknown",
                ))))),
        )!!

        assertEquals(SessionContext(12_500, 100_000, ContextLevel.Warn), parsed[0].context)
        assertNull(parsed[1].context)
    }

    @Test
    fun `a malformed last-active stamp degrades to absent, never to a crash`() {
        val parsed = SessionWire.parseList(
            listOf(
                JSONObject(
                    mapOf(
                        "id" to "s1",
                        "lastActiveAtEpochMs" to "soon",
                    ),
                ),
            ).toJsonArray(),
        )!!.single()

        assertNull(parsed.lastActiveAtEpochMs)
    }

    @Test
    fun `the mission text is read, and absent or blank means no mission`() {
        fun parse(mission: Any?) = SessionWire.parseList(
            listOf(
                JSONObject(mapOf("id" to "s1")).apply { if (mission != null) put("mission", mission) },
            ).toJsonArray(),
        )!!.single().mission

        assertEquals("Ship P-0816", parse(JSONObject(mapOf("text" to "Ship P-0816", "setBy" to "ai"))))
        assertNull(parse(null))
        assertNull(parse(JSONObject(mapOf("text" to "   "))))
        assertNull(parse("not an object"))
    }

    @Test
    fun `a snapshot that changes one session leaves every other instance untouched`() {
        val repository = SessionRepository()
        repository.applySnapshot(SessionWire.parseList(listOf(summary("s1"), summary("s2")).toJsonArray())!!)
        val before = repository.sessions.value.associateBy { it.id }

        repository.applySnapshot(
            SessionWire.parseList(listOf(summary("s1"), summary("s2", activityLevel = "active")).toJsonArray())!!,
        )
        val after = repository.sessions.value.associateBy { it.id }

        // This is what makes a poll incremental: Compose re-draws the row that
        // moved and skips the one that did not.
        assertSame(before["s1"], after["s1"])
        assertNotSame(before["s2"], after["s2"])
        assertEquals(SessionState.Active, after["s2"]!!.activity)
    }

    @Test
    fun `full and delta feeds capture context observations at arrival`() {
        var receivedAt = 1_000L
        val repository = SessionRepository(now = { receivedAt })

        repository.applyChanges(
            SessionChanges(
                cursor = null,
                full = true,
                sessions = listOf(contextSession("s1", 100), contextSession("s2", 200)),
            ),
        )
        receivedAt = 2_000L
        repository.applyChanges(
            SessionChanges(
                cursor = null,
                full = false,
                sessions = listOf(contextSession("s1", 100)),
            ),
        )

        assertEquals(
            listOf(ContextSample(1_000, 100), ContextSample(2_000, 100)),
            repository.contextObservations.value["s1"],
        )
        assertEquals(listOf(ContextSample(1_000, 200)), repository.contextObservations.value["s2"])
        assertEquals(
            listOf(ContextSample(1_000, 100), ContextSample(2_000, 100)),
            ContextGraph.fromThread(
                thread = emptyList(),
                latest = repository.find("s1")!!.context,
                observations = repository.contextObservations.value["s1"].orEmpty(),
                now = receivedAt,
            )!!.samples,
        )

        repository.applyChanges(SessionChanges(cursor = null, full = false, sessions = emptyList(), removed = listOf("s2")))
        assertNull(repository.contextObservations.value["s2"])
    }

    @Test
    fun `context observations older than the rolling graph window are discarded`() {
        var receivedAt = 1_000L
        val repository = SessionRepository(now = { receivedAt })

        repository.applyChanges(
            SessionChanges(cursor = null, full = true, sessions = listOf(contextSession("s1", 100))),
        )
        receivedAt += ContextGraph.ROW_SPAN_MS
        repository.applyChanges(
            SessionChanges(cursor = null, full = false, sessions = listOf(contextSession("s1", 200))),
        )
        assertEquals(
            listOf(ContextSample(1_000, 100), ContextSample(receivedAt, 200)),
            repository.contextObservations.value["s1"],
        )

        receivedAt += 1
        repository.applyChanges(
            SessionChanges(cursor = null, full = false, sessions = listOf(contextSession("s1", 300))),
        )

        assertEquals(
            listOf(ContextSample(receivedAt - 1, 200), ContextSample(receivedAt, 300)),
            repository.contextObservations.value["s1"],
        )
    }

    @Test
    fun `sessions arriving in a different order produce the same list`() {
        val forwards = SessionRepository()
        val backwards = SessionRepository()
        val batch = listOf(summary("s1", name = "beta"), summary("s2", name = "alpha"), summary("s3", name = "gamma"))

        forwards.applySnapshot(SessionWire.parseList(batch.toJsonArray())!!)
        backwards.applySnapshot(SessionWire.parseList(batch.reversed().toJsonArray())!!)

        assertEquals(listOf("alpha", "beta", "gamma"), forwards.sessions.value.map { it.name })
        assertEquals(forwards.sessions.value, backwards.sessions.value)
    }

    @Test
    fun `sessions are grouped by project before they are sorted by name`() {
        val repository = SessionRepository()
        repository.applySnapshot(
            SessionWire.parseList(
                listOf(
                    summary("s1", name = "alpha", projectPath = "/repo/zebra"),
                    summary("s2", name = "omega", projectPath = "/repo/apple"),
                ).toJsonArray(),
            )!!,
        )

        assertEquals(listOf("omega", "alpha"), repository.sessions.value.map { it.name })
    }

    @Test
    fun `a session missing from the next snapshot disappears`() {
        val repository = SessionRepository()
        repository.applySnapshot(SessionWire.parseList(listOf(summary("s1"), summary("s2")).toJsonArray())!!)

        repository.applySnapshot(SessionWire.parseList(listOf(summary("s2")).toJsonArray())!!)

        assertEquals(listOf("s2"), repository.sessions.value.map { it.id })
        assertNull(repository.find("s1"))
    }

    @Test
    fun `a Remote row carries its owner machine and groups under it, after this desktop's own rows`() {
        val repository = SessionRepository()
        repository.applySnapshot(
            SessionWire.parseList(
                listOf(
                    summary("r1", projectPath = "/repo/alpha", machineName = "Box"),
                    summary("l1", projectPath = "/repo/zeta"),
                ).toJsonArray(),
            )!!,
        )

        val sessions = repository.sessions.value
        assertEquals(listOf("l1", "r1"), sessions.map { it.id })
        assertNull(sessions[0].machineName)
        assertEquals("Box", sessions[1].machineName)
        assertEquals("🖥 Box", sessions[1].groupLabel)
        assertEquals("zeta", sessions[0].groupLabel)
    }

    @Test
    fun `the group label is the last path segment whichever separator the desktop used`() {
        val parsed = SessionWire.parseList(
            listOf(
                summary("s1", projectPath = "X:\\coding\\gamepad-cli-hub"),
                summary("s2", projectPath = "/home/o/helm/"),
            ).toJsonArray(),
        )!!

        assertEquals("gamepad-cli-hub", parsed[0].projectLabel)
        assertEquals("helm", parsed[1].projectLabel)
    }

    @Test
    fun `a session falls back to its working directory when it has no project path`() {
        val summary = JSONObject(mapOf("id" to "s1", "workingDir" to "/repo/main"))

        assertEquals("/repo/main", SessionWire.parseList(JSONArray().put(summary))!!.single().projectPath)
    }

    @Test
    fun `an answer moves reach to delivered, and an empty answer is still an answer`() {
        val repo = SessionRepository()
        assertEquals(Reach.Never, repo.reach.value)

        // The empty case is the one that matters: it is the ONLY thing that
        // earns the right to say "no sessions are running on this desktop".
        repo.applySnapshot(emptyList())

        assertEquals(Reach.Delivered, repo.reach.value)
    }

    @Test
    fun `a flood of identical denials is one state change, not forty`() {
        // The user's phone refused session_list 40+ times in a row. That must
        // settle into ONE calm state. The property comes from StateFlow
        // conflating equal values, which is why reach is a StateFlow of an enum
        // and not a callback — so this test guards the design, not just the code.
        val repo = SessionRepository()
        val seen = mutableListOf<Reach>()

        runBlocking {
            // UNDISPATCHED so the collector is already subscribed — and has
            // taken the initial value — before the first denial lands.
            val watching = launch(start = CoroutineStart.UNDISPATCHED) {
                repo.reach.collect { seen += it }
            }
            repeat(40) { repo.denied() }
            yield()
            watching.cancel()
        }

        // What the screen actually lives through: Loading, then NotPermitted,
        // and nothing after. Not forty notices, and no oscillation.
        assertEquals(listOf(Reach.Never, Reach.Denied), seen)
    }

    @Test
    fun `a denial from the last link does not survive into the next one`() {
        val repo = SessionRepository()
        repo.denied()

        repo.forget()

        // Anything else and a phone that was once refused would keep saying so
        // across a fresh link that had never been asked.
        assertEquals(Reach.Never, repo.reach.value)
    }

    @Test
    fun `a denial never empties a list we already hold`() {
        val repo = SessionRepository()
        repo.applySnapshot(SessionWire.parseList(listOf(summary("s1")).toJsonArray())!!)

        repo.denied()

        assertEquals(1, repo.sessions.value.size)
    }

    private fun summary(
        id: String,
        name: String = id,
        projectPath: String = "/repo/main",
        activityLevel: Any? = "idle",
        machineName: String? = null,
    ): JSONObject = JSONObject(
        buildMap {
            if (machineName != null) {
                put("remote", JSONObject(mapOf("peerId" to "p-$machineName", "sessionId" to "there", "machineName" to machineName)))
            }
            put("id", id)
            put("name", name)
            put("projectPath", projectPath)
            put("cliTypeName", "Claude Code")
            if (activityLevel != null) put("activityLevel", activityLevel)
        },
    )

    private fun contextSession(id: String, tokens: Long): HelmSession = HelmSession(
        id = id,
        name = id,
        projectPath = "/repo/main",
        cliType = "claudecode",
        cliTypeName = "Claude Code",
        activity = SessionState.Idle,
        context = SessionContext(tokens, 1_000, null),
    )

    @Test
    fun `api-tool fields parse, and subagent sessions never reach any list`() {
        val parsed = SessionWire.parseList(
            listOf(
                JSONObject().put("id", "p1").put("apiTool", true).put("pendingSubagents", 2),
                JSONObject().put("id", "c1").put("apiTool", true).put("subagentOf", "p1"),
                // Wrong types degrade to defaults instead of dropping the row.
                JSONObject().put("id", "x1").put("apiTool", "yes").put("pendingSubagents", "many").put("subagentOf", 3),
            ).toJsonArray(),
        )!!

        assertEquals(listOf("p1", "x1"), parsed.map { it.id })
        assertTrue(parsed[0].apiTool)
        assertEquals(2, parsed[0].pendingSubagents)
        assertEquals(false, parsed[1].apiTool)
        assertEquals(0, parsed[1].pendingSubagents)
        assertNull(parsed[1].subagentOf)
    }

    @Test
    fun `ComfyUI session choices parse image workflow capability and dimensions`() {
        val row = JSONObject()
            .put("id", "s1")
            .put("comfyUiTool", true)
            .put("comfyUiProfiles", JSONArray().put(JSONObject()
                .put("id", "flux")
                .put("name", "FLUX")
                .put("kind", "image")
                .put("supportsImageSize", true)))
            .put("comfyUiImageSizes", JSONArray().put(JSONObject()
                .put("id", "qhd-portrait")
                .put("name", "QHD Portrait")
                .put("width", 1440)
                .put("height", 2560)))

        val session = SessionWire.parseList(JSONArray().put(row))!!.single()

        assertEquals(true, session.comfyUiTool)
        assertEquals(true, session.comfyUiProfiles.single().supportsImageSize)
        assertEquals("qhd-portrait", session.comfyUiImageSizes.single().id)
        assertEquals(1440, session.comfyUiImageSizes.single().width)
        assertEquals(2560, session.comfyUiImageSizes.single().height)
    }

    @Test
    fun `factory fields parse into a membership, unknown roles fall back to adhoc, old rows have none`() {
        val parsed = SessionWire.parseList(
            listOf(
                JSONObject(mapOf(
                    "id" to "w", "factoryId" to "f1", "factoryName" to "Mill", "factoryRoleId" to "worker",
                    "parentSessionId" to "fm", "roleEnforcement" to "partial", "surfaced" to true,
                )),
                JSONObject(mapOf("id" to "x", "factoryId" to "f1", "factoryRoleId" to "inspector", "roleEnforcement" to "bogus")),
                JSONObject(mapOf("id" to "plain", "factoryRoleId" to "worker")),
            ).toJsonArray(),
        )!!.associateBy { it.id }

        assertEquals(
            FactoryMembership("f1", "Mill", FactoryRole.Worker, "fm", "partial", surfaced = true),
            parsed.getValue("w").factory,
        )
        assertEquals(
            FactoryMembership("f1", null, FactoryRole.Adhoc, null, null, surfaced = false),
            parsed.getValue("x").factory,
        )
        // No factoryId = no factory, whatever else the row claims (and every older desktop).
        assertNull(parsed.getValue("plain").factory)
    }

    private fun List<JSONObject>.toJsonArray(): JSONArray = JSONArray().also { array -> forEach(array::put) }
}
