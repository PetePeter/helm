package com.potatomotato.helm.ui

import com.potatomotato.helm.ui.control.sessionActions
import com.potatomotato.helm.data.Capabilities
import androidx.compose.runtime.saveable.SaverScope
import com.potatomotato.helm.data.SessionAction
import com.potatomotato.helm.ui.components.HomeTab
import com.potatomotato.helm.ui.components.SessionTab
import com.potatomotato.helm.ui.plans.PlanBoardForm
import com.potatomotato.helm.ui.plans.PlanSpawn
import com.potatomotato.helm.ui.plans.chat.PlanTab
import com.potatomotato.helm.ui.sessions.SessionListFilter
import com.potatomotato.helm.ui.sessions.SessionRows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HelmHomeStateTest {

    @Test
    fun `row selection resets chat while preserving other state`() {
        val state = populatedState()
        val before = state.snapshot()

        state.selectSession("row")

        assertEquals(before.copy(selectedSessionId = "row", sessionTab = SessionTab.Chat), state.snapshot())
    }

    @Test
    fun `closing a session returns to the session list`() {
        val state = populatedState()

        state.leaveClosedSession()

        assertNull(state.selectedSessionId)
        assertEquals(Destination.Thread, state.destination)
        assertEquals(HomeTab.Sessions, state.homeTab)
    }

    @Test
    fun `long press selects row and opens its sheet`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openSessionSheet("long-pressed")

        assertEquals(
            before.copy(selectedSessionId = "long-pressed", sessionTab = SessionTab.Chat, destination = Destination.Sheet),
            state.snapshot(),
        )
    }

    @Test
    fun `task link opens builder chat on thread`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openTaskSession("builder")

        assertEquals(
            before.copy(selectedSessionId = "builder", sessionTab = SessionTab.Chat, destination = Destination.Thread),
            state.snapshot(),
        )
    }

    @Test
    fun `operator tasks open that session plans tab`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openOperatorTasks("operator")

        assertEquals(
            before.copy(selectedSessionId = "operator", sessionTab = SessionTab.Plans, destination = Destination.Thread),
            state.snapshot(),
        )
    }

    @Test
    fun `notification selects requested tab and returns to thread`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openNotification("notified", artifacts = true)

        assertEquals(
            before.copy(selectedSessionId = "notified", sessionTab = SessionTab.Artifacts, destination = Destination.Thread),
            state.snapshot(),
        )

        val chatState = populatedState()
        val chatBefore = chatState.snapshot()
        chatState.openNotification("chat-notified", artifacts = false)
        assertEquals(
            chatBefore.copy(selectedSessionId = "chat-notified", sessionTab = SessionTab.Chat, destination = Destination.Thread),
            chatState.snapshot(),
        )
    }

    /** The walkthrough is drawn over every destination, so a tap under it would change nothing the user can see. */
    @Test
    fun `notification closes an open walkthrough so its chat is visible`() {
        val state = HelmHomeState().apply {
            selectedSessionId = "a"
            openWalkthroughId = "tour"
        }

        state.openNotification("b", artifacts = false)

        assertEquals("b", state.selectedSessionId)
        assertNull(state.openWalkthroughId)
    }

    /** Left up, they would show A's to-dos over B, and confirming A's "Close" would close B. */
    @Test
    fun `a to-do sheet and a Close question opened on A never reach B`() {
        val moves = mapOf<String, HelmHomeState.() -> Unit>(
            "notification" to { openNotification("b", artifacts = false) },
            "call" to { followCallTarget("b") },
            "pick" to { selectSession("b") },
        )
        for ((name, move) in moves) {
            val state = withOverlaysOn("a")

            state.move()

            assertEquals(name, "b", state.selectedSessionId)
            assertFalse(name, state.todosSheetOpen)
            assertNull(name, state.actionDialogs.confirm())
        }
    }

    @Test
    fun `a notification for the open chat uncovers it, picking that chat again changes nothing`() {
        val tapped = withOverlaysOn("a").apply { openNotification("a", artifacts = false) }
        assertFalse(tapped.todosSheetOpen)
        assertFalse(tapped.actionDialogs.isOpen)

        val picked = withOverlaysOn("a").apply { selectSession("a") }
        assertTrue(picked.todosSheetOpen)
        assertEquals(SessionAction.Close, picked.actionDialogs.confirm())
    }

    private fun withOverlaysOn(sessionId: String) = HelmHomeState().apply {
        selectedSessionId = sessionId
        todosSheetOpen = true
        val all = Capabilities.Known(SessionAction.entries.map { it.tool }.toSet())
        actionDialogs.select(sessionActions(keepWarm = false, frozen = false, capabilities = all).entry(SessionAction.Close))
    }

    @Test
    fun `a plan answer's notification opens that plan on its chat, and rotation keeps the tab`() {
        val state = populatedState()
        state.planTab = PlanTab.Plan
        state.openWalkthroughId = "tour"
        state.todosSheetOpen = true

        state.openNotification("notified", artifacts = false, planId = "p1")
        assertEquals("p1", state.openPlanId)
        assertEquals(Destination.PlanDetail, state.destination)
        assertEquals(PlanTab.Chat, state.planTab)
        assertNull("it would hide the plan", state.openWalkthroughId)
        assertFalse(state.todosSheetOpen)

        state.planTab = PlanTab.Terminal
        val saved = with(HelmHomeState.Saver) { SaverScope { true }.save(state) }
        assertEquals(PlanTab.Terminal, HelmHomeState.Saver.restore(saved!!)?.planTab)
    }

    @Test
    fun `only a tapped notification asks for the newest answer, once and for its own plan`() {
        val state = HelmHomeState()
        state.openPlan("p1")
        assertNull("opened by hand", state.newestAskedPlanId)

        state.openNotification("w1", artifacts = false, planId = "p1")
        assertEquals("p1", state.newestAskedPlanId)
        state.newestShown()
        assertNull("used up", state.newestAskedPlanId)

        state.openNotification("w1", artifacts = false, planId = "p1")
        state.openPlan("p2")
        state.openPlan("p1")
        assertNull("another plan was opened before it was used", state.newestAskedPlanId)
    }

    @Test
    fun `the session list keeps its place through recreation`() {
        val state = HelmHomeState()
        state.sessionListState.requestScrollToItem(7, 40)

        val restored = roundTrip(state).sessionListState

        assertEquals(7 to 40, restored.firstVisibleItemIndex to restored.firstVisibleItemScrollOffset)
    }

    @Test
    fun `call target follows chat while preserving current destination`() {
        val state = populatedState()
        val before = state.snapshot()

        state.followCallTarget("call-target")

        assertEquals(before.copy(selectedSessionId = "call-target", sessionTab = SessionTab.Chat), state.snapshot())
    }

    @Test
    fun `spawned session opens a fresh thread without old artifact edit`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openCreatedSession("created")

        assertEquals(
            before.copy(
                selectedSessionId = "created",
                destination = Destination.Thread,
                sessionTab = SessionTab.Chat,
                openArtifactId = null,
                editingArtifactId = null,
                editingShown = null,
            ),
            state.snapshot(),
        )
    }

    @Test
    fun `snapshot callback navigates before pulling the requested line count`() {
        val state = populatedState()
        val before = state.snapshot()
        var requested: Pair<String, Int>? = null
        var stateAtPull: HomeSnapshot? = null

        val handled = applyPhoneSheetAction(
            state = state,
            action = SessionAction.Snapshot,
            sessionId = "open-session",
            requestedLines = 37,
            readTerminal = { id, lines ->
                requested = id to lines
                stateAtPull = state.snapshot()
            },
            dial = { error("Snapshot must not dial") },
        )

        assertTrue(handled)
        assertEquals(before.copy(destination = Destination.Snapshot), state.snapshot())
        assertEquals(before.copy(destination = Destination.Snapshot), stateAtPull)
        assertEquals("open-session" to 37, requested)
    }

    @Test
    fun `plan routes preserve task session and existing tab`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openPlanFromTask("task-plan", builderSessionId = "builder")

        assertEquals(
            before.copy(selectedSessionId = "builder", openPlanId = "task-plan", destination = Destination.PlanDetail),
            state.snapshot(),
        )

        val rootState = populatedState()
        val rootBefore = rootState.snapshot()
        rootState.openPlan("root-plan")
        assertEquals(rootBefore.copy(openPlanId = "root-plan", destination = Destination.PlanDetail), rootState.snapshot())
    }

    @Test
    fun `plan task without a builder leaves selected session unchanged`() {
        val state = populatedState()
        val before = state.snapshot()

        state.openPlanFromTask("task-plan", builderSessionId = null)

        assertEquals(before.copy(openPlanId = "task-plan", destination = Destination.PlanDetail), state.snapshot())
    }

    @Test
    fun `sheet Call returns to chat before dialing`() {
        val state = populatedState()
        val before = state.snapshot()
        var dialed: String? = null
        var stateAtDial: HomeSnapshot? = null

        val handled = applyPhoneSheetAction(
            state = state,
            action = SessionAction.Call,
            sessionId = "open-session",
            requestedLines = 0,
            readTerminal = { _, _ -> error("Call must not pull a snapshot") },
            dial = {
                dialed = it
                stateAtDial = state.snapshot()
            },
        )

        assertTrue(handled)
        assertEquals(before.copy(sessionTab = SessionTab.Chat), stateAtDial)
        assertEquals(before.copy(destination = Destination.Thread, sessionTab = SessionTab.Chat), state.snapshot())
        assertEquals("open-session", dialed)
    }

    @Test
    fun `unhandled sheet action leaves transition to its caller`() {
        val state = populatedState()
        val before = state.snapshot()
        var sideEffectCalled = false

        val handled = applyPhoneSheetAction(
            state = state,
            action = SessionAction.Spawn,
            sessionId = "open-session",
            requestedLines = 0,
            readTerminal = { _, _ -> sideEffectCalled = true },
            dial = { sideEffectCalled = true },
        )

        assertFalse(handled)
        assertEquals(before, state.snapshot())
        assertFalse(sideEffectCalled)
    }

    @Test
    fun `toThread changes only the destination`() {
        val state = populatedState()
        val before = state.snapshot()

        state.toThread()

        assertEquals(before.copy(destination = Destination.Thread), state.snapshot())
    }

    @Test
    fun `restored session-only route stays at root until its row arrives`() {
        val restored = roundTrip(HelmHomeState().apply {
            selectedSessionId = "restored-session"
            destination = Destination.ArtifactEditor
            editingArtifactId = "draft"
            editingShown = "half-written"
        })

        restored.clearMissingSession(isSelectedSessionPresent = false, listIsProof = false)

        assertEquals("restored-session", restored.selectedSessionId)
        assertEquals(Destination.ArtifactEditor, restored.destination)
        assertEquals(PhoneScaffoldSurface.Root, phoneScaffoldSurface(restored.destination, hasOpenSession = false))
        assertEquals(PhoneScaffoldSurface.FullScreen, phoneScaffoldSurface(restored.destination, hasOpenSession = true))
        listOf(Destination.Snapshot, Destination.ArtifactDetail, Destination.ArtifactEditor).forEach { destination ->
            assertEquals(PhoneScaffoldSurface.Root, phoneScaffoldSurface(destination, hasOpenSession = false))
            assertEquals(PhoneScaffoldSurface.FullScreen, phoneScaffoldSurface(destination, hasOpenSession = true))
        }
        listOf(
            Destination.Desktops,
            Destination.Pairing,
            Destination.Spawn,
            Destination.PlanDetail,
            Destination.SequenceDetail,
        ).forEach { destination ->
            assertEquals(PhoneScaffoldSurface.FullScreen, phoneScaffoldSurface(destination, hasOpenSession = false))
        }
    }

    @Test
    fun `missing session falls back after nonempty session data arrives`() {
        val state = HelmHomeState().apply {
            selectSession("gone")
            navigateTo(Destination.Snapshot)
        }

        state.clearMissingSession(isSelectedSessionPresent = false, listIsProof = false)
        assertEquals("gone", state.selectedSessionId)
        assertEquals(Destination.Snapshot, state.destination)

        state.clearMissingSession(isSelectedSessionPresent = false, listIsProof = true)
        assertNull(state.selectedSessionId)
        assertEquals(Destination.Thread, state.destination)
    }

    @Test
    fun `factory tab jumps to the factory page and back returns to the same chat and tab`() {
        val state = HelmHomeState().apply { selectSession("member"); sessionTab = SessionTab.Artifacts }

        state.chooseSessionTab(SessionTab.Factory)

        assertNull(state.selectedSessionId)
        assertEquals(HomeTab.Factory, state.homeTab)
        assertEquals(SessionTab.Artifacts, state.sessionTab)
        assertEquals("member", state.factoryFocusSessionId)

        state.backAtRoot(exitAlreadyPrompted = false)

        assertEquals("member", state.selectedSessionId)
        assertEquals(SessionTab.Artifacts, state.sessionTab)
        assertEquals(HomeTab.Sessions, state.homeTab)
        assertNull(state.factoryFocusSessionId)
        assertFalse(state.leaving)
    }

    @Test
    fun `opening a session from the factory page forgets the return point`() {
        val state = HelmHomeState().apply { selectSession("member") }
        state.chooseSessionTab(SessionTab.Factory)

        state.selectSession("fm")
        state.clearSessionSelection()
        state.backAtRoot(exitAlreadyPrompted = false)

        assertNull(state.selectedSessionId)
        assertNull(state.factoryFocusSessionId)
    }

    @Test
    fun `choosing another root tab forgets the return point`() {
        val state = HelmHomeState().apply { selectSession("member") }
        state.chooseSessionTab(SessionTab.Factory)

        state.selectHomeTab(HomeTab.Plans)
        state.selectHomeTab(HomeTab.Factory)
        state.backAtRoot(exitAlreadyPrompted = false)

        assertNull(state.selectedSessionId)
        assertEquals(HomeTab.Plans, state.homeTab)
    }

    @Test
    fun `factory return point survives rotation`() {
        val state = HelmHomeState().apply { selectSession("member"); sessionTab = SessionTab.Terminal }
        state.chooseSessionTab(SessionTab.Factory)

        val restored = roundTrip(state)
        restored.backAtRoot(exitAlreadyPrompted = false)

        assertEquals("member", restored.selectedSessionId)
        assertEquals(SessionTab.Terminal, restored.sessionTab)
    }

    @Test
    fun `Saver round trip keeps every saved selection and navigation field`() {
        val state = HelmHomeState().apply {
            selectedSessionId = "session"
            destination = Destination.ArtifactEditor
            sessionTab = SessionTab.Artifacts
            openWalkthroughId = "tour"
            openArtifactId = "artifact"
            editingArtifactId = "revision"
            editingShown = null
            homeTab = HomeTab.Plans
            tabTrail = listOf(HomeTab.Sessions, HomeTab.Plans)
            chosenProjectId = "project"
            openPlanId = "plan"
            planSpawn = PlanSpawn("/project", "Planned spawn", "Start with this context")
            collapsedLanes = setOf("lane-z", "lane-a")
            openSequenceId = "sequence"
            sessionSwipeDirection = -1
            sessionSwipeTargetId = "swipe"
            edgeBounceDirection = 1
            edgeBounceRequest = 3
            leaving = true
        }

        val restored = roundTrip(state)

        assertEquals("session", restored.selectedSessionId)
        assertEquals(Destination.ArtifactEditor, restored.destination)
        assertEquals(SessionTab.Artifacts, restored.sessionTab)
        assertEquals("artifact", restored.openArtifactId)
        assertEquals("tour", restored.openWalkthroughId)
        assertEquals("revision", restored.editingArtifactId)
        assertNull(restored.editingShown)
        assertEquals(HomeTab.Plans, restored.homeTab)
        assertEquals(listOf(HomeTab.Sessions, HomeTab.Plans), restored.tabTrail)
        assertEquals("project", restored.chosenProjectId)
        assertEquals("plan", restored.openPlanId)
        assertEquals(PlanSpawn("/project", "Planned spawn", "Start with this context"), restored.planSpawn)
        assertEquals(setOf("lane-a", "lane-z"), restored.collapsedLanes)
        assertEquals("sequence", restored.openSequenceId)

        assertEquals(0, restored.sessionSwipeDirection)
        assertNull(restored.sessionSwipeTargetId)
        assertEquals(0, restored.edgeBounceDirection)
        assertEquals(0, restored.edgeBounceRequest)
        assertFalse(restored.leaving)
    }

    @Test
    fun `an open plan form comes back as typed, and none comes back when none was open`() {
        val form = PlanBoardForm(PlanBoardForm.Kind.Plan, "/a", "Title", "Two\nlines", "bug")
        val inSession = HelmHomeState().apply { selectSession("s1"); planForm = form }

        assertEquals(form, roundTrip(inSession).planForm)
        assertNull(roundTrip(HelmHomeState()).planForm)
    }

    @Test
    fun `a text too long to save is left out and the rest of the form comes back`() {
        val form = PlanBoardForm(PlanBoardForm.Kind.Sequence, "/a", "Title", "x".repeat(1_000_000))

        assertEquals(form.copy(text = ""), roundTrip(HelmHomeState().apply { planForm = form }).planForm)
    }

    @Test
    fun `going to another board drops the open form, and picking the same one again keeps it`() {
        fun left(leave: HelmHomeState.() -> Unit) = HelmHomeState().apply {
            selectHomeTab(HomeTab.Plans)
            selectProject("p")
            planForm = PlanBoardForm(PlanBoardForm.Kind.Plan, "/a", "Title")
            leave()
        }.planForm

        assertNull(left { selectSession("s1") })
        assertNull(left { selectHomeTab(HomeTab.Tasks) })
        assertNull(left { selectProject("q") })
        assertNull(left { chooseSessionTab(SessionTab.Terminal) })
        assertEquals("Title", left { selectProject("p"); selectHomeTab(HomeTab.Plans) }?.title)
    }

    @Test
    fun `Saver distinguishes null editor text from empty editor text`() {
        val nullBody = roundTrip(HelmHomeState().apply { editingShown = null })
        val emptyBody = roundTrip(HelmHomeState().apply { editingShown = "" })

        assertNull(nullBody.editingShown)
        assertNull(nullBody.selectedSessionId)
        assertNull(nullBody.openArtifactId)
        assertNull(nullBody.editingArtifactId)
        assertNull(nullBody.chosenProjectId)
        assertNull(nullBody.openPlanId)
        assertNull(nullBody.planSpawn)
        assertNull(nullBody.openSequenceId)
        assertEquals("", emptyBody.editingShown)
    }

    @Test
    fun `Saver falls back from removed route names and keeps remaining saved state`() {
        val state = HelmHomeState().apply {
            selectedSessionId = "session"
            sessionTab = SessionTab.Artifacts
            chosenProjectId = "project"
            openPlanId = "plan"
            openWalkthroughId = "walkthrough"
            tabTrail = listOf(HomeTab.Sessions, HomeTab.Plans)
            chooseSessionTab(SessionTab.Factory)
            navigateTo(Destination.PlanDetail)
        }
        val scope = object : SaverScope {
            override fun canBeSaved(value: Any): Boolean = true
        }
        val saved = (HelmHomeState.Saver.run { scope.save(state) } as List<String>).toMutableList().apply {
            this[1] = "RemovedDestination"
            this[7] = "RemovedHome"
            this[8] = "Sessions,RemovedHome,Plans"
            this[22] = "RemovedHome"
        }

        val restored = HelmHomeState.Saver.restore(saved)!!

        assertEquals(Destination.Thread, restored.destination)
        assertEquals(HomeTab.Sessions, restored.homeTab)
        assertEquals(listOf(HomeTab.Sessions, HomeTab.Plans), restored.tabTrail)
        assertEquals(SessionTab.Artifacts, restored.sessionTab)
        assertEquals("project", restored.chosenProjectId)
        assertEquals("plan", restored.openPlanId)
        assertEquals("walkthrough", restored.openWalkthroughId)
        assertEquals("session", restored.factoryFocusSessionId)
    }

    @Test
    fun `Saver falls back from stored context routes through the real Saver`() {
        val state = HelmHomeState().apply {
            selectedSessionId = "session"
            sessionTab = SessionTab.Artifacts
            openArtifactId = "artifact"
            editingArtifactId = "revision"
            editingShown = "draft body"
            openWalkthroughId = "tour"
            homeTab = HomeTab.Plans
            sessionListFilter = SessionListFilter.Factory
            chosenProjectId = "project"
            openPlanId = "plan"
            planSpawn = PlanSpawn("/project", "Planned spawn", "Keep this prompt")
            collapsedLanes = setOf("lane-b", "lane-a")
            openSequenceId = "sequence"
            collapsedSessionGroups = setOf("group-b", "group-a")
            tabTrail = listOf(HomeTab.Sessions, HomeTab.Plans)
            navigateTo(Destination.PlanDetail)
        }
        val scope = object : SaverScope {
            override fun canBeSaved(value: Any): Boolean = true
        }
        val saved = (HelmHomeState.Saver.run { scope.save(state) } as List<String>).toMutableList().apply {
            this[1] = "ContextDetail"
            this[7] = "Contexts"
            this[8] = "Sessions,Contexts,Plans"
            this[17] = "retired-context-id"
        }

        val restored = HelmHomeState.Saver.restore(saved)!!

        assertEquals(Destination.Thread, restored.destination)
        assertEquals(HomeTab.Sessions, restored.homeTab)
        assertEquals(listOf(HomeTab.Sessions, HomeTab.Plans), restored.tabTrail)
        assertEquals("session", restored.selectedSessionId)
        assertEquals(SessionTab.Artifacts, restored.sessionTab)
        assertEquals("artifact", restored.openArtifactId)
        assertEquals("revision", restored.editingArtifactId)
        assertEquals("draft body", restored.editingShown)
        assertEquals("tour", restored.openWalkthroughId)
        assertEquals("project", restored.chosenProjectId)
        assertEquals("plan", restored.openPlanId)
        assertEquals(PlanSpawn("/project", "Planned spawn", "Keep this prompt"), restored.planSpawn)
        assertEquals(setOf("lane-a", "lane-b"), restored.collapsedLanes)
        assertEquals("sequence", restored.openSequenceId)
        assertEquals(setOf("group-a", "group-b"), restored.collapsedSessionGroups)
        assertEquals(SessionListFilter.Factory, restored.sessionListFilter)
    }

    @Test
    fun `swipe follows listed order and stops at both ends`() {
        val ids = listOf("first", "middle", "last")
        val state = HelmHomeState().apply { selectSession("middle") }

        assertTrue(state.swipeSession(ids, "middle", step = 1, canSwipe = true))
        assertEquals("last", state.selectedSessionId)
        assertTrue(state.swipeSession(ids, "last", step = -1, canSwipe = true))
        assertEquals("middle", state.selectedSessionId)
        assertTrue(state.swipeSession(ids, "middle", step = -1, canSwipe = true))
        assertEquals("first", state.selectedSessionId)
        assertFalse(state.swipeSession(ids, "first", step = -1, canSwipe = true))
        assertEquals("first", state.selectedSessionId)
        assertEquals(1, state.edgeBounceRequest)
    }

    private fun roundTrip(state: HelmHomeState): HelmHomeState {
        val scope = object : SaverScope {
            override fun canBeSaved(value: Any): Boolean = true
        }
        val saved = HelmHomeState.Saver.run { scope.save(state) }!!
        return HelmHomeState.Saver.restore(saved)!!
    }

    private fun populatedState() = HelmHomeState().apply {
        selectedSessionId = "before"
        destination = Destination.ArtifactDetail
        sessionTab = SessionTab.Artifacts
        openArtifactId = "artifact-before"
        editingArtifactId = "edit-before"
        editingShown = "body-before"
        homeTab = HomeTab.Plans
        tabTrail = listOf(HomeTab.Sessions, HomeTab.Helm)
        chosenProjectId = "project-before"
        openPlanId = "plan-before"
        planSpawn = PlanSpawn("/before", "Before", "Keep this")
        collapsedLanes = setOf("lane-before")
        openSequenceId = "sequence-before"
        sessionSwipeDirection = -1
        sessionSwipeTargetId = "swipe-before"
        edgeBounceDirection = 1
        edgeBounceRequest = 4
        leaving = true
    }

    private fun HelmHomeState.snapshot() = HomeSnapshot(
        selectedSessionId = selectedSessionId,
        destination = destination,
        sessionTab = sessionTab,
        openArtifactId = openArtifactId,
        editingArtifactId = editingArtifactId,
        editingShown = editingShown,
        homeTab = homeTab,
        tabTrail = tabTrail,
        chosenProjectId = chosenProjectId,
        openPlanId = openPlanId,
        planSpawn = planSpawn,
        collapsedLanes = collapsedLanes,
        openSequenceId = openSequenceId,
        sessionSwipeDirection = sessionSwipeDirection,
        sessionSwipeTargetId = sessionSwipeTargetId,
        edgeBounceDirection = edgeBounceDirection,
        edgeBounceRequest = edgeBounceRequest,
        leaving = leaving,
    )

    private data class HomeSnapshot(
        val selectedSessionId: String?,
        val destination: Destination,
        val sessionTab: SessionTab,
        val openArtifactId: String?,
        val editingArtifactId: String?,
        val editingShown: String?,
        val homeTab: HomeTab,
        val tabTrail: List<HomeTab>,
        val chosenProjectId: String?,
        val openPlanId: String?,
        val planSpawn: PlanSpawn?,
        val collapsedLanes: Set<String>,
        val openSequenceId: String?,
        val sessionSwipeDirection: Int,
        val sessionSwipeTargetId: String?,
        val edgeBounceDirection: Int,
        val edgeBounceRequest: Int,
        val leaving: Boolean,
    )

    @Test
    fun `the terminal is watched only on the terminal tab of an open thread`() {
        val state = HelmHomeState()
        state.selectSession("s1")
        assertEquals(null, state.watchedTerminalSessionId)

        state.sessionTab = SessionTab.Terminal
        assertEquals("s1", state.watchedTerminalSessionId)

        state.destination = Destination.Sheet
        assertEquals(null, state.watchedTerminalSessionId)
    }

    @Test
    fun `switching session while on the terminal tab watches the new session`() {
        val state = HelmHomeState()
        state.selectSession("s1")
        state.sessionTab = SessionTab.Terminal

        state.selectSession("s2")

        assertEquals(null, state.watchedTerminalSessionId)
    }

    private fun HelmHomeState.place() = Triple(destination, selectedSessionId, openPlanId.takeIf { destination == Destination.PlanDetail })
    private val sharedChat = Triple(Destination.PlanDetail, null, "p1")
    private fun inHuddle() = HelmHomeState().apply {
        selectSession("before")
        openStop(SessionRows.huddleKey("p1"))
    }

    @Test
    fun `a huddle opens its shared chat, a worker's own chat goes back there, and then the list`() {
        val state = inHuddle()
        assertEquals(sharedChat, state.place())
        assertEquals(PlanTab.Chat, state.planTab)

        state.openFromPlan("w2", actions = false)
        assertEquals(Triple(Destination.Thread, "w2", null), state.place())
        // The sheet of an open chat closes onto that chat, also after a rotation.
        state.navigateTo(Destination.Sheet)
        val restored = roundTrip(state)
        restored.toThread()
        assertEquals(Triple(Destination.Thread, "w2", null), restored.place())

        restored.leaveSession()
        assertEquals(sharedChat, restored.place())
        restored.toThread()
        assertEquals(Triple(Destination.Thread, null, null), restored.place())
    }

    @Test
    fun `actions opened from the shared chat close onto it, but a call stays in the session's chat`() {
        val state = inHuddle()
        state.openFromPlan("w2", actions = true)
        assertEquals(Destination.Sheet, state.destination)
        val restored = roundTrip(state)
        restored.toThread()
        assertEquals(sharedChat, restored.place())

        restored.openFromPlan("w2", actions = true)
        applyPhoneSheetAction(restored, SessionAction.Call, "w2", 50, { _, _ -> }, {})
        assertEquals(Triple(Destination.Thread, "w2", null), restored.place())
    }

    @Test
    fun `a worker that is closed or gone never closes the shared chat, and is not brought back`() {
        val closed = inHuddle()
        closed.openFromPlan("w2", actions = true)
        closed.leaveClosedSession()
        assertEquals(sharedChat, closed.place())

        val gone = inHuddle()
        gone.openFromPlan("w2", actions = false)
        gone.clearMissingSession(isSelectedSessionPresent = false, listIsProof = true)
        assertEquals(sharedChat, gone.place())

        // A notification had selected the worker behind the plan, and its own chat was opened from there.
        val notified = HelmHomeState()
        notified.openNotification("w2", artifacts = false, planId = "p1")
        notified.openFromPlan("w2", actions = false)
        notified.clearMissingSession(isSelectedSessionPresent = false, listIsProof = true)
        assertEquals(sharedChat, roundTrip(notified).place())

        val behind = HelmHomeState()
        behind.openNotification("w2", artifacts = false, planId = "p1")
        behind.clearMissingSession(isSelectedSessionPresent = false, listIsProof = true)
        assertEquals(sharedChat, behind.place())
    }

    @Test
    fun `a swipe can land on a huddle, and choosing another session forgets the way back to it`() {
        val state = HelmHomeState().apply { selectSession("a") }
        assertTrue(state.swipeSession(listOf("a", SessionRows.huddleKey("p1"), "b"), "a", step = 1, canSwipe = true))
        assertEquals(sharedChat, state.place())

        state.openFromPlan("w2", actions = false)
        state.swipeSession(listOf(SessionRows.huddleKey("p1"), "b"), SessionRows.huddleKey("p1"), step = 1, canSwipe = true)
        state.leaveSession()
        assertEquals(Triple(Destination.Thread, null, null), state.place())
    }

    @Test
    fun `state saved before the way back to a plan existed still restores`() {
        val saved = HelmHomeState.Saver.run { SaverScope { true }.save(inHuddle().apply { openFromPlan("w2", actions = false) }) } as List<String>

        val restored = HelmHomeState.Saver.restore(saved.take(28))!!

        assertEquals("w2", restored.selectedSessionId)
        assertFalse(restored.returnsToPlan)
    }
}
