package com.potatomotato.helm.ui

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.listSaver
import com.potatomotato.helm.ui.components.HomeTab
import com.potatomotato.helm.ui.components.HomeTabHistory
import com.potatomotato.helm.ui.components.SessionTab
import com.potatomotato.helm.ui.control.SessionActionDialogState
import com.potatomotato.helm.ui.plans.PlanBoardForm
import com.potatomotato.helm.ui.plans.PlanSpawn
import com.potatomotato.helm.ui.plans.chat.PlanTab
import com.potatomotato.helm.ui.sessions.SessionListFilter
import com.potatomotato.helm.ui.sessions.SessionListPlace
import com.potatomotato.helm.ui.sessions.SessionRows

/**
 * Where an open session can take you. One straight path still — the sheet and
 * the screens it opens all hang off [Thread], never off each other.
 *
 * [Thread] is not chat alone: it is the session's TAB surface (chat or artifact
 * list, see [SessionTab]), which is why artifact detail and editor return to it.
 * Plans and sequences also sit beside [Spawn] and [Desktops]: they
 * are reachable from root tabs without a session, and back returns to [Thread].
 */
internal enum class Destination {
    Thread,
    Sheet,
    Snapshot,
    Spawn,
    ArtifactDetail,
    ArtifactEditor,
    Desktops,
    Pairing,
    PlanDetail,
    SequenceDetail,
}

/**
 * Navigation is a nullable session id plus a destination rather than a nav
 * library: the graph is a star around one thread, and a graph definition would
 * be more machinery than the thing it describes. Both are saveable so a
 * rotation does not drop the user back to the list or out of a detail screen.
 */
internal class HelmHomeState {
    /** Saveable so rotation returns to the selected session instead of the list. */
    private var selectedId by mutableStateOf<String?>(null)
    var selectedSessionId: String?
        get() = selectedId
        set(value) {
            // Opening any session leaves the Factory page some other way, so a
            // later Back must not jump to a stale chat.
            if (value != null) factoryReturn = null
            planReturn = null
            if (value != selectedId) {
                dismissSessionOverlays()
                planForm = null
            }
            selectedId = value
        }

    /** Where Back from the Factory page returns after the session Factory tab jumped there. */
    private var factoryReturn by mutableStateOf<FactoryReturn?>(null)

    /** The session whose factory the Factory page scrolls to, while a jump is pending return. */
    val factoryFocusSessionId: String?
        get() = factoryReturn?.sessionId
    var destination by mutableStateOf(Destination.Thread)

    /** The shared chat a worker's own chat or actions were opened from; leaving them goes back there. */
    private var planReturn by mutableStateOf<PlanReturn?>(null)

    /** Whether Back from the open session leads to a plan's chat instead of the list. */
    val returnsToPlan: Boolean
        get() = planReturn != null

    /**
     * Which open-session tab is showing. Saveable with [destination] so a
     * rotation does not drop someone reading the artifact list back into chat.
     */
    var sessionTab by mutableStateOf(SessionTab.Chat)
    var openArtifactId by mutableStateOf<String?>(null)

    /**
     * Keep the editor mode and shown body through recreation or process death so
     * a half-written revise cannot turn into a create. The id chooses the mode
     * and the body is the revise starting point; the artifact is re-derived from
     * the list, which is pulled again on arrival.
     */
    var editingArtifactId by mutableStateOf<String?>(null)
    var editingShown by mutableStateOf<String?>(null)

    /** Saveable like [sessionTab], so rotation does not drop the root board to the list. */
    var homeTab by mutableStateOf(HomeTab.Sessions)
    /** Back retraces the root tabs the user picked before asking to exit. */
    var tabTrail by mutableStateOf(emptyList<HomeTab>())
    /** Keep the selected root project across rotation instead of silently choosing another. */
    var chosenProjectId by mutableStateOf<String?>(null)
    var openWalkthroughId by mutableStateOf<String?>(null)
    var openPlanId by mutableStateOf<String?>(null)
    /** The plan whose notification was tapped, until its chat has gone to the newest answer once. */
    var newestAskedPlanId by mutableStateOf<String?>(null)
        private set
    /** Which part of the open plan is showing. Saved, so rotation keeps it. */
    var planTab by mutableStateOf(PlanTab.Chat)
    /** The open session's to-do sheet is up. */
    var todosSheetOpen by mutableStateOf(false)
    /** Confirm, rename and CLI picker for the open session. */
    val actionDialogs = SessionActionDialogState()
    /** The broadcast sheet is up. Its text lives in the client, not here. */
    var broadcastOpen by mutableStateOf(false)

    /** A plan-targeted spawn is forgotten when its form is left. */
    var planSpawn by mutableStateOf<PlanSpawn?>(null)

    /**
     * Keep folded lanes saved and shared across root and session plan surfaces;
     * otherwise rotation reopens the lanes, and the board cannot stay stateless.
     */
    var collapsedLanes by mutableStateOf(emptySet<String>())
    /** The New plan or New sequence form. Going to another session, tab or project drops it. */
    var planForm by mutableStateOf<PlanBoardForm?>(null)

    /** Folded session-list groups; shared with navigation so a swipe never lands on a hidden row. */
    var collapsedSessionGroups by mutableStateOf(emptySet<String>())

    /** The phone list's scroll place. Here because an open chat takes the list off screen. */
    var sessionListState = LazyListState()
        private set

    /** How many items over the session rows [sessionListState] counts. */
    private var sessionListAbove = 0

    /**
     * The list's place for a layout with [above] items over the rows. A restored place is moved by
     * them here; one that was drawn is moved by the list itself, which knows its rows by key.
     */
    fun sessionListState(above: Int): LazyListState {
        if (above != sessionListAbove) {
            if (sessionListState.layoutInfo.visibleItemsInfo.isEmpty()) {
                val spot = SessionListPlace.inList(sessionRowSpot(), above)
                sessionListState = LazyListState(spot.index, spot.offset)
            }
            sessionListAbove = above
        }
        return sessionListState
    }

    private fun sessionRowSpot() = SessionListPlace.inRows(
        SessionListPlace.Spot(sessionListState.firstVisibleItemIndex, sessionListState.firstVisibleItemScrollOffset),
        sessionListAbove,
    )

    /** The session-list filter; HelmHome seeds it from the device store on first composition. */
    var sessionListFilter by mutableStateOf(SessionListFilter.All)
    var openSequenceId by mutableStateOf<String?>(null)

    // Swipe animation coordination and the exit question intentionally do not
    // survive recreation, matching their former remember-backed ownership.
    var sessionSwipeDirection by mutableStateOf(0)
    var sessionSwipeTargetId by mutableStateOf<String?>(null)
    var edgeBounceDirection by mutableStateOf(0)
    var edgeBounceRequest by mutableStateOf(0)
    // Deliberately not saved: a rotation must not redraw a question the user
    // never asked, and back is one tap away if they still mean it.
    var leaving by mutableStateOf(false)

    /**
     * What is drawn over a session belongs to that session. Left up while another
     * one opens, A's "Close" would be confirmed on B.
     */
    private fun dismissSessionOverlays() {
        todosSheetOpen = false
        actionDialogs.dismiss()
    }

    /** A notification chooses its requested session tab and always returns to the thread surface. */
    fun openNotification(sessionId: String, artifacts: Boolean, planId: String? = null) {
        broadcastOpen = false
        // Drawn over every destination: left open, it would hide the chat the tap asked for.
        openWalkthroughId = null
        // Also when it is the open chat's own notification: they cover that chat.
        dismissSessionOverlays()
        if (planId != null) {
            openPlanFromTask(planId, sessionId)
            newestAskedPlanId = planId
            return
        }
        selectedSessionId = sessionId
        sessionTab = if (artifacts) SessionTab.Artifacts else SessionTab.Chat
        destination = Destination.Thread
    }

    /**
     * The session whose terminal is live-read right now, or null. Only the
     * Terminal tab of an open thread watches: every other surface, and every
     * other session, must cost the radio nothing.
     */
    val watchedTerminalSessionId: String?
        get() = selectedSessionId.takeIf { destination == Destination.Thread && sessionTab == SessionTab.Terminal }

    /** The plan whose Terminal tab is showing, or null. Its picked session is then the one live-read. */
    val terminalPlanId: String?
        get() = openPlanId.takeIf { destination == Destination.PlanDetail && planTab == PlanTab.Terminal }

    /** A normal session entry opens chat, while leaving the current destination alone. */
    fun selectSession(sessionId: String) {
        selectedSessionId = sessionId
        sessionTab = SessionTab.Chat
    }

    /** A row, swipe or key landing: a session opens its chat, a huddle the plan's shared one. */
    fun openStop(stopId: String) {
        val planId = SessionRows.huddlePlanId(stopId)
        if (planId == null) selectSession(stopId) else openHuddle(planId)
    }

    /** No session stays selected: Back goes to the list, and no action can hit one of the workers. */
    private fun openHuddle(planId: String) {
        selectedSessionId = null
        openPlan(planId)
    }

    /** From the open plan's chat to one session's own chat, or straight to its actions. */
    fun openFromPlan(sessionId: String, actions: Boolean) {
        val back = PlanReturn(openPlanId ?: return, selectedSessionId, sessionTab, actionsOnly = actions)
        selectSession(sessionId)
        destination = if (actions) Destination.Sheet else Destination.Thread
        planReturn = back
    }

    private fun returnToPlan(back: PlanReturn, goneSessionId: String? = null) {
        selectedSessionId = back.sessionId?.takeIf { it != goneSessionId }
        sessionTab = back.sessionTab
        openPlanId = back.planId
        destination = Destination.PlanDetail
    }

    /** Back from an open session: to the shared chat it was opened from, else to the list. */
    fun leaveSession() {
        val back = planReturn
        if (back == null) clearSessionSelection() else returnToPlan(back)
    }

    /** A long press selects the row and opens its session actions. */
    fun openSessionSheet(sessionId: String) {
        selectSession(sessionId)
        destination = Destination.Sheet
    }

    /** Operator tasks are the plan tab for that operator's own session. */
    fun openOperatorTasks(sessionId: String) {
        selectedSessionId = sessionId
        sessionTab = SessionTab.Plans
        destination = Destination.Thread
    }

    /** A task link explicitly returns to the thread as it opens the builder's chat. */
    fun openTaskSession(sessionId: String) {
        selectedSessionId = sessionId
        sessionTab = SessionTab.Chat
        destination = Destination.Thread
    }

    /** Select chat before a sheet Call dials; its callback returns to Thread after dialing. */
    fun prepareSheetCall() {
        // The call is in the session's own chat, so that is where the sheet must leave the user.
        planReturn = planReturn?.copy(actionsOnly = false)
        sessionTab = SessionTab.Chat
    }

    /** Call arrival follows the target but preserves the current destination. */
    fun followCallTarget(sessionId: String) {
        selectedSessionId = sessionId
        sessionTab = SessionTab.Chat
    }

    /** A confirmed spawn is a fresh thread and must discard the previous artifact edit. */
    fun openCreatedSession(sessionId: String) {
        selectedSessionId = sessionId
        sessionTab = SessionTab.Chat
        openArtifactId = null
        editingArtifactId = null
        editingShown = null
        destination = Destination.Thread
    }

    /** Keep task plan links' optional session selection distinct from chat entry. */
    fun openPlanFromTask(planId: String, builderSessionId: String?) {
        if (builderSessionId != null) selectedSessionId = builderSessionId
        openPlan(planId)
    }

    /** Keep a drag-selected target when present; otherwise use the adjacent listed session. */
    fun swipeSession(sessionIds: List<String>, currentId: String, step: Int, canSwipe: Boolean): Boolean {
        if (!canSwipe) return false
        val next = sessionSwipeTargetId
            ?.takeIf { it in sessionIds && it != currentId }
            ?: SessionRows.adjacentSessionId(sessionIds, currentId, step)
        if (next == null) {
            edgeBounceDirection = -step
            edgeBounceRequest++
            return false
        }
        val distance = sessionIds.indexOf(next) - sessionIds.indexOf(currentId)
        sessionSwipeDirection = -distance.compareTo(0)
        sessionSwipeTargetId = null
        if (SessionRows.huddlePlanId(next) == null) selectedSessionId = next else openStop(next)
        return true
    }

    /**
     * The held list can be older than the session, or not have arrived yet, so
     * retain the selection then. Once [listIsProof] and the row is not in it, return to
     * the list instead of leaving an unreplyable thread open. A plan's chat does
     * not need the session: it stays, or is returned to when the session came from it.
     */
    fun clearMissingSession(isSelectedSessionPresent: Boolean, listIsProof: Boolean) {
        if (selectedSessionId != null && !isSelectedSessionPresent && listIsProof) {
            val back = planReturn
            val gone = selectedSessionId
            selectedSessionId = null
            if (back != null) returnToPlan(back, gone)
            else if (destination != Destination.PlanDetail) destination = Destination.Thread
        }
    }

    fun clearSessionSelection() {
        selectedSessionId = null
    }

    /** After a close is sent: back to the shared chat it was opened from, else to the session list. */
    fun leaveClosedSession() {
        planReturn?.let { return returnToPlan(it, selectedSessionId) }
        showSessionList()
    }

    /** The session list itself, whatever was open. */
    fun showSessionList() {
        selectedSessionId = null
        destination = Destination.Thread
        selectHomeTab(HomeTab.Sessions)
    }

    fun openNewSessionForm() {
        selectedSessionId = null
        destination = Destination.Spawn
    }

    fun navigateTo(value: Destination) {
        destination = value
    }

    /** Start the snapshot screen; its caller separately issues the terminal pull. */
    fun openSnapshot() {
        destination = Destination.Snapshot
    }

    /** Return to the thread surface while leaving selection and tabs intact; actions opened from a plan's chat return there. */
    fun toThread() {
        val back = planReturn?.takeIf { it.actionsOnly }
        if (back == null) destination = Destination.Thread else returnToPlan(back)
    }

    fun chooseSessionTab(value: SessionTab) {
        if (value != sessionTab) planForm = null
        if (value == SessionTab.Factory) jumpToFactory() else sessionTab = value
    }

    /** Leave the open chat for the Factory page, remembering the chat and tab for Back. */
    private fun jumpToFactory() {
        val sessionId = selectedSessionId ?: return
        val back = FactoryReturn(sessionId, sessionTab, homeTab)
        selectedSessionId = null
        destination = Destination.Thread
        homeTab = HomeTab.Factory
        factoryReturn = back
    }

    fun selectHomeTab(value: HomeTab) {
        factoryReturn = null
        if (value != homeTab) planForm = null
        tabTrail = HomeTabHistory(tabTrail).pick(homeTab, value).trail
        homeTab = value
    }

    fun backAtRoot(exitAlreadyPrompted: Boolean) {
        factoryReturn?.takeIf { homeTab == HomeTab.Factory }?.let { back ->
            homeTab = back.homeTab
            sessionTab = back.sessionTab
            selectedSessionId = back.sessionId
            return
        }
        val previous = HomeTabHistory(tabTrail).back()
        if (previous == null || exitAlreadyPrompted) {
            leaving = !leaving
        } else {
            homeTab = previous.first
            tabTrail = previous.second.trail
        }
    }

    fun updateSwipeTarget(value: String?) {
        sessionSwipeTargetId = value
    }

    fun finishSwipeAnimation() {
        sessionSwipeDirection = 0
    }

    fun toggleLane(laneId: String) {
        collapsedLanes = if (laneId in collapsedLanes) collapsedLanes - laneId else collapsedLanes + laneId
    }

    fun toggleSessionGroup(key: String) {
        collapsedSessionGroups = SessionRows.toggle(collapsedSessionGroups, key)
    }

    fun selectProject(projectId: String?) {
        if (projectId != chosenProjectId) planForm = null
        chosenProjectId = projectId
    }

    fun openPlan(planId: String) {
        openPlanId = planId
        newestAskedPlanId = null
        planTab = PlanTab.Chat
        planReturn = null
        destination = Destination.PlanDetail
    }

    fun newestShown() {
        newestAskedPlanId = null
    }

    fun openSequence(sequenceId: String) {
        openSequenceId = sequenceId
        destination = Destination.SequenceDetail
    }

    fun selectArtifact(artifactId: String) {
        openArtifactId = artifactId
        destination = Destination.ArtifactDetail
    }

    fun startArtifactCreate() {
        editingArtifactId = null
        editingShown = null
        destination = Destination.ArtifactEditor
    }

    fun startArtifactEdit(artifactId: String?, shown: String?) {
        editingArtifactId = artifactId
        editingShown = shown
        destination = Destination.ArtifactEditor
    }

    companion object {
        /** The open form is the end of the saved list; without one the list stops before it. */
        private const val PLAN_FORM_SLOT = 32

        val Saver = listSaver<HelmHomeState, String>(
            save = {
                listOf(
                    it.selectedSessionId.orEmpty(), it.destination.name, it.sessionTab.name,
                    it.openArtifactId.orEmpty(), it.editingArtifactId.orEmpty(),
                    if (it.editingShown == null) "0" else "1", it.editingShown.orEmpty(),
                    it.homeTab.name, it.tabTrail.joinToString(",") { tab -> tab.name },
                    it.chosenProjectId.orEmpty(), it.openPlanId.orEmpty(),
                    if (it.planSpawn == null) "0" else "1",
                    it.planSpawn?.dirPath.orEmpty(), it.planSpawn?.name.orEmpty(), it.planSpawn?.prompt.orEmpty(),
                    it.collapsedLanes.sorted().joinToString("\u0000"),
                    // Keep this retired slot so later values stay compatible with saved state.
                    it.openSequenceId.orEmpty(), "",
                    it.collapsedSessionGroups.sorted().joinToString("\u0000"), it.sessionListFilter.name,
                    it.factoryReturn?.sessionId.orEmpty(), it.factoryReturn?.sessionTab?.name.orEmpty(),
                    it.factoryReturn?.homeTab?.name.orEmpty(), it.openWalkthroughId.orEmpty(),
                    if (it.broadcastOpen) "1" else "0", it.planTab.name,
                    // In rows: after a turn the list may have other items over them.
                    it.sessionRowSpot().index.toString(), it.sessionRowSpot().offset.toString(),
                    it.planReturn?.planId.orEmpty(), it.planReturn?.sessionId.orEmpty(),
                    it.planReturn?.sessionTab?.name.orEmpty(), if (it.planReturn?.actionsOnly == true) "1" else "0",
                ) + it.planForm?.saved().orEmpty()
            },
            restore = { saved ->
                HelmHomeState().apply {
                    selectedSessionId = saved[0].ifEmpty { null }
                    destination = Destination.entries.firstOrNull { it.name == saved[1] } ?: Destination.Thread
                    sessionTab = SessionTab.entries.firstOrNull { it.name == saved[2] } ?: SessionTab.Plans
                    openArtifactId = saved[3].ifEmpty { null }
                    editingArtifactId = saved[4].ifEmpty { null }
                    editingShown = if (saved[5] == "1") saved[6] else null
                    homeTab = HomeTab.entries.firstOrNull { it.name == saved[7] } ?: HomeTab.Sessions
                    tabTrail = saved[8].split(',').mapNotNull { name ->
                        HomeTab.entries.firstOrNull { it.name == name }
                    }
                    chosenProjectId = saved[9].ifEmpty { null }
                    openPlanId = saved[10].ifEmpty { null }
                    planSpawn = if (saved[11] == "1") PlanSpawn(saved[12], saved[13], saved[14]) else null
                    collapsedLanes = saved[15].split('\u0000').filter(String::isNotEmpty).toSet()
                    openSequenceId = saved[16].ifEmpty { null }
                    collapsedSessionGroups = saved[18].split('\u0000').filter(String::isNotEmpty).toSet()
                    sessionListFilter = SessionListFilter.entries.firstOrNull { it.name == saved[19] } ?: SessionListFilter.All
                    openWalkthroughId = saved.getOrNull(23)?.ifEmpty { null }
                    broadcastOpen = saved.getOrNull(24) == "1"
                    planTab = PlanTab.entries.firstOrNull { it.name == saved.getOrNull(25) } ?: PlanTab.Chat
                    sessionListState = LazyListState(
                        saved.getOrNull(26)?.toIntOrNull() ?: 0,
                        saved.getOrNull(27)?.toIntOrNull() ?: 0,
                    )
                    planForm = PlanBoardForm.restore(saved.drop(PLAN_FORM_SLOT))
                    // After the selection, which forgets every way back.
                    planReturn = saved.getOrNull(28)?.ifEmpty { null }?.let { planId ->
                        PlanReturn(
                            planId,
                            saved.getOrNull(29)?.ifEmpty { null },
                            SessionTab.entries.firstOrNull { it.name == saved.getOrNull(30) } ?: SessionTab.Chat,
                            actionsOnly = saved.getOrNull(31) == "1",
                        )
                    }
                    factoryReturn = saved[20].ifEmpty { null }?.let { id ->
                        val returnTab = SessionTab.entries.firstOrNull { it.name == saved[21] } ?: SessionTab.Plans
                        val returnHome = HomeTab.entries.firstOrNull { it.name == saved[22] } ?: HomeTab.Sessions
                        FactoryReturn(id, returnTab, returnHome)
                    }
                }
            },
        )
    }
}

/** The chat and tabs a session Factory tab jump came from. */
private data class FactoryReturn(val sessionId: String, val sessionTab: SessionTab, val homeTab: HomeTab)

/** The plan's chat a session was opened from, and what was selected behind it. [actionsOnly]: only its sheet was asked for. */
private data class PlanReturn(
    val planId: String,
    val sessionId: String?,
    val sessionTab: SessionTab,
    val actionsOnly: Boolean,
)
