package com.potatomotato.helm.ui

import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.potatomotato.helm.R
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.data.ActionOutcome
import com.potatomotato.helm.data.ArtifactLanding
import com.potatomotato.helm.data.ArtifactSave
import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.HelmCli
import com.potatomotato.helm.data.HelmDirectory
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.PlanWrite
import com.potatomotato.helm.data.ProjectList
import com.potatomotato.helm.data.PullState
import com.potatomotato.helm.data.PlanWriteKind
import com.potatomotato.helm.data.SessionAction
import com.potatomotato.helm.data.ShareState
import com.potatomotato.helm.data.SpawnProgress
import com.potatomotato.helm.notify.PendingOpen
import com.potatomotato.helm.save.AndroidArtifactFiles
import com.potatomotato.helm.ui.artifacts.ArtifactEdit
import com.potatomotato.helm.ui.components.HomeTab
import com.potatomotato.helm.ui.operator.OperatorKey
import com.potatomotato.helm.ui.operator.OperatorKeyAction
import com.potatomotato.helm.ui.components.SessionTab
import com.potatomotato.helm.ui.operator.OperatorSummary
import com.potatomotato.helm.voice.PttKey
import com.potatomotato.helm.voice.VoiceCallService
import android.content.Context
import android.widget.Toast
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

internal data class HelmHomeEffectState(
    val home: HelmHomeState,
    val pulls: Map<String, PullState>,
    val artifactPulls: Map<String, PullState>,
    val linkState: LinkState,
    /** Counts the usable links. The screens stay up through a relink, so every load is keyed on it too. */
    val links: Long,
    val capabilities: Capabilities,
    val clis: List<HelmCli>,
    val directories: List<HelmDirectory>,
    val spawn: SpawnProgress,
    val artifactLanding: ArtifactLanding?,
    val artifactSave: ArtifactSave,
    val planWrite: PlanWrite,
    val artifactFiles: AndroidArtifactFiles,
    val operator: OperatorSummary,
    val liveCall: VoiceCallService.Call?,
    val projects: ProjectList,
    val planDirPath: String?,
    val edit: ArtifactEdit?,
    val shareState: ShareState,
    val chatAttachSession: MutableState<HelmSession?>,
    val dial: (String) -> Unit,
    val pickHomeTab: (HomeTab) -> Unit,
)

/** Client and navigation effects stay together; renderers only receive their state and callbacks. */
@Composable
internal fun HelmHomeEffects(client: HelmClient, appContext: Context, state: HelmHomeEffectState) {
    val home = state.home
    val talkTarget = home.selectedSessionId ?: (state.operator as? OperatorSummary.On)?.id
    val callScreenTarget = home.selectedSessionId
        ?: (state.operator as? OperatorSummary.On)?.id?.takeIf {
            home.destination == Destination.Thread && home.homeTab == HomeTab.Helm
        }

    val transferring = (state.pulls.values + state.artifactPulls.values).any { it is PullState.Pulling }
    WatchSessions(client, active = watchesSessions(home, transferring))

    // A notification tap lands in that session's THREAD — or, for an artifact
    // row, in its ARTIFACTS. Neither adds a row to the thread: an alert is an
    // event Helm reported, never something an agent said.
    val tapped by PendingOpen.target.collectAsState()
    LaunchedEffect(tapped) {
        PendingOpen.consume()?.let { target -> home.openNotification(target.sessionId, target.artifacts, target.planId) }
    }

    // Keep chat unread state aligned with the session content on screen. The
    // artifact screens count as reading the session too. The Helm home tab also
    // shows the operator's thread without opening it.
    // PTT and selection changes share one target, even while a session list or another
    // destination is visible. callScreenTarget is only for call-driven navigation below.
    LaunchedEffect(talkTarget) { PttKey.target = talkTarget }
    LaunchedEffect(home.selectedSessionId) { PttKey.openSession = home.selectedSessionId }
    // Only the user OPENING another session retargets a live call. Not the call
    // starting (talkTarget can still be the screen the key was pressed from), and
    // not leaving a session for the list: there talkTarget falls back to the
    // operator, which would silently hand the call to the operator.
    val openSession = home.selectedSessionId
    var lastOpenSession by androidx.compose.runtime.remember { mutableStateOf(openSession) }
    LaunchedEffect(openSession) {
        val moved = lastOpenSession != openSession
        lastOpenSession = openSession
        val call = VoiceCallService.call.value ?: return@LaunchedEffect
        val target = openSession ?: return@LaunchedEffect
        if (moved && call.targetId != target) VoiceCallService.retarget(appContext, target)
    }

    // The "Call operator" shortcut (a hardware key can launch it). On a cold start
    // the operator is not listed until the link is up, so a press stays parked
    // until it is — consumed only when acted on, because the first compositions
    // of a cold start are torn down and would take a consumed press with them.
    val keyPress by OperatorKey.pending.collectAsState()
    val operatorId = (state.operator as? OperatorSummary.On)?.id
    LaunchedEffect(keyPress, operatorId, state.liveCall?.targetId) {
        if (!keyPress) return@LaunchedEffect
        val liveTarget = state.liveCall?.targetId
        if (operatorId == null && liveTarget == null) return@LaunchedEffect
        if (!OperatorKey.consume()) return@LaunchedEffect
        when (val action = OperatorKeyAction.decide(operatorId, liveTarget, home.selectedSessionId)) {
            is OperatorKeyAction.Dial -> {
                if (action.targetId != home.selectedSessionId) {
                    // The operator's chat is the Helm tab, so this shortcut keeps the call there.
                    home.selectedSessionId = null
                    home.destination = Destination.Thread
                    if (home.homeTab != HomeTab.Helm) state.pickHomeTab(HomeTab.Helm)
                }
                state.dial(action.targetId)
            }
            OperatorKeyAction.HangUp -> VoiceCallService.hangUp(appContext)
            OperatorKeyAction.Unavailable -> Unit
        }
    }
    // Bounded: a press the operator never turns up for is dropped, never dialled late.
    LaunchedEffect(keyPress) {
        if (!keyPress) return@LaunchedEffect
        delay(OPERATOR_KEY_WAIT_MS)
        if (OperatorKey.consume()) Toast.makeText(appContext, R.string.operator_section_off, Toast.LENGTH_LONG).show()
    }

    // The AI Key's walkie-talkie target: the open session, else the operator.
    val onScreenThread = home.selectedSessionId
        ?: (state.operator as? OperatorSummary.On)?.id?.takeIf { home.homeTab == HomeTab.Helm }
    val viewedChat = onScreenThread?.takeIf { home.destination == Destination.Thread }
    ReportViewedChat(client, viewedChat)
    val planChats by client.planChat.state.plans.collectAsState()
    val planChatSupported by client.planChat.state.supported.collectAsState()
    WatchTerminal(client, watchedTerminal(home, planChats, planChatSupported).takeIf { !transferring })
    LaunchedEffect(onScreenThread, home.destination) {
        val reading = home.destination == Destination.Thread ||
            home.destination == Destination.ArtifactDetail || home.destination == Destination.ArtifactEditor
        client.sessions.chats.reading(onScreenThread?.takeIf { reading })
    }

    // The desktop can allow or forbid broadcasts on a live link, so every arrival at the Sessions tab
    // asks again, returning to the app included. The tab, not onList alone: a tablet keeps the list
    // and its button on screen beside an open session.
    val onList = home.selectedSessionId == null && home.destination == Destination.Thread && home.homeTab == HomeTab.Sessions
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(home.homeTab, onList, state.linkState) {
        if (home.homeTab != HomeTab.Sessions || state.linkState != LinkState.Linked) return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { client.broadcast.refreshPreview() }
    }
    // Refused, not merely unlinked: a dead link leaves the sheet up with its text.
    val broadcast by client.broadcast.state.state.collectAsState()
    LaunchedEffect(broadcast.denied) { if (broadcast.denied) home.broadcastOpen = false }

    // Projects are the key every project-scoped ask needs. Pull once on arrival,
    // never poll. Include the links so a failed pre-connect ask retries when one
    // comes up; keying on failure itself would retry forever after each failure.
    LaunchedEffect(home.homeTab, home.selectedSessionId, state.links) {
        val unasked = state.projects is ProjectList.Idle || state.projects is ProjectList.Failed
        if (home.selectedSessionId == null && (home.homeTab == HomeTab.Plans || home.homeTab == HomeTab.Tasks) && unasked) {
            client.workspace.refreshProjects()
        }
    }
    // Plan and sequence surfaces pull on arrival, never as streams or
    // stale-cache reads. Tab, project or session changes each count as arrival.
    LaunchedEffect(home.destination, home.sessionTab, home.homeTab, home.selectedSessionId, state.planDirPath, state.links) {
        if (home.destination != Destination.Thread) return@LaunchedEffect
        val inSession = home.selectedSessionId != null
        val showingPlans = if (inSession) home.sessionTab == SessionTab.Plans else home.homeTab == HomeTab.Plans
        if (showingPlans && state.planDirPath != null) {
            // Two asks answer two things: rows and the lanes they group into.
            // The rows already carry the frontier edges, so there is no third ask.
            client.plans.refreshPlans(state.planDirPath)
            client.plans.refreshSequences(state.planDirPath)
            client.plans.refreshCleanupCounts(state.planDirPath)
        }
    }
    LaunchedEffect(home.destination, home.openPlanId, state.links) {
        val planId = home.openPlanId
        if (home.destination == Destination.PlanDetail && planId != null) {
            client.plans.readPlan(planId)
        }
    }
    LaunchedEffect(home.destination, home.openSequenceId, state.links) {
        val sequenceId = home.openSequenceId
        if (home.destination == Destination.SequenceDetail && sequenceId != null) client.plans.readSequence(sequenceId)
    }

    // Ask when a control surface needs permissions, and forget them with the
    // link so reconnect re-asks. The list, sheet and artifact controls all use
    // the answer to show or disable their actions.
    LaunchedEffect(home.destination, home.sessionTab, home.selectedSessionId, state.capabilities, state.links) {
        val listShowing = home.selectedSessionId == null && home.destination != Destination.Spawn
        val artifactsShowing = (home.destination == Destination.Thread && home.sessionTab == SessionTab.Artifacts) ||
            home.destination == Destination.ArtifactDetail || home.destination == Destination.ArtifactEditor
        if ((home.destination == Destination.Sheet || listShowing || artifactsShowing) && state.capabilities is Capabilities.Unknown) {
            client.workspace.refreshCapabilities()
        }
    }
    // Sheet needs the current desktop's CLIs. Spawn's machine callback reloads
    // that machine's directories and CLIs; artifact rows are fresh on arrival.
    val linksOnArrival = androidx.compose.runtime.remember(home.destination) { state.links }
    LaunchedEffect(home.destination, home.sessionTab, home.selectedSessionId, state.links) {
        when {
            home.destination == Destination.Sheet ->
                if (state.clis.isEmpty() || !client.workspace.control.wantsClisOf(null)) client.workspace.refreshClis()
            home.destination == Destination.Spawn -> {
                // Every arrival re-pulls: CLI types and projects change on the desktop.
                // A relink keeps the machine the open form has picked.
                val machine = client.workspace.control.directoriesMachine.takeIf { state.links != linksOnArrival }
                client.workspace.refreshDirectories(machine)
                client.workspace.refreshClis(machine)
                client.workspace.refreshMachines()
            }
            // Returning to the artifacts tab is an arrival and must pull its rows again.
            home.destination == Destination.Thread && home.sessionTab == SessionTab.Artifacts ->
                home.selectedSessionId?.let { client.artifacts.refreshArtifacts(it) }
            home.destination == Destination.ArtifactDetail ->
                if (home.selectedSessionId != null && home.openArtifactId != null) {
                    client.artifacts.readArtifact(home.selectedSessionId!!, home.openArtifactId!!, version = null)
                }
            else -> Unit
        }
    }

    // A transferred call takes the user along: whoever was looking at the chat
    // the call left lands on the chat it moved to. Waits for the row like a
    // fresh spawn does, so the went-away fallback does not fire first.
    var lastCallTarget by androidx.compose.runtime.remember { mutableStateOf<String?>(null) }
    LaunchedEffect(state.liveCall?.targetId, callScreenTarget) {
        val to = state.liveCall?.targetId
        val from = lastCallTarget
        lastCallTarget = to
        if (to == null || from == null || to == from || callScreenTarget != from) return@LaunchedEffect
        var waits = 0
        while (client.sessions.state.sessions.value.none { it.id == to } && waits < CREATED_SESSION_WAITS) {
            delay(SESSION_WAIT_STEP_MS)
            waits++
        }
        home.followCallTarget(to)
    }
    // A spawn Helm confirmed names the session it made, and that id is how the
    // new thread opens. The opening WAITS until the row is actually in the
    // list: jumping straight there would trip the went-away fallback above (the
    // refreshed list has not arrived yet) and dump the user back on the list.
    // The form stays busy meanwhile, and whoever left it is not pulled back in.
    val onSpawnForm = home.destination == Destination.Spawn
    LaunchedEffect(state.spawn, onSpawnForm) {
        val id = (state.spawn as? SpawnProgress.Opening ?: return@LaunchedEffect).sessionId
        val control = client.workspace.control
        if (!onSpawnForm) {
            control.spawnSettled()
            return@LaunchedEffect
        }
        fun rowIsThere() = client.sessions.state.sessions.value.any { it.id == id }
        var waits = 0
        // No refreshSessions() here on purpose: the spawn's own answer already
        // asked for the list, and Helm announces the new row besides. This only
        // watches what is held.
        while (id != null && !rowIsThere() && waits < CREATED_SESSION_WAITS) {
            delay(SESSION_WAIT_STEP_MS)
            waits++
        }
        if (id != null && rowIsThere()) {
            home.openCreatedSession(id)
        } else {
            // Never back to a live form: the session exists, or may. The notice about a
            // spawn that named none was only just said; the other one is long gone.
            home.showSessionList()
            if (id != null) control.noticed(SessionAction.Spawn, ActionOutcome.Done)
        }
        control.spawnSettled()
    }

    // An artifact write that LANDED moves the user once. Create opens the new
    // artifact's detail; revise returns to the detail it came from (which
    // re-pulls the fresh body on arrival); delete returns to the list (which
    // re-pulls without the row). Consumed exactly once, so two identical
    // outcomes both navigate and a rotation does not drag anyone anywhere.
    LaunchedEffect(state.artifactLanding) {
        val landing = state.artifactLanding ?: return@LaunchedEffect
        client.workspace.control.consumeArtifactLanding()
        when (landing.action) {
            SessionAction.CreateArtifact -> {
                if (landing.artifactId == null) {
                    // The answer named no artifact; the list is where the new
                    // row is one pull away.
                    home.destination = Destination.Thread
                } else {
                    home.openArtifactId = landing.artifactId
                    home.editingArtifactId = null
                    home.editingShown = null
                    home.destination = Destination.ArtifactDetail
                }
                // The landing that arrives here AFTER a staged create is the
                // chain's own "everything is attached" moment (the client
                // defers it until then) — so this is where the chips retire.
                // Waiting chips of a plain create go with them: they described
                // one create, which is over.
                client.artifacts.uploads.clear()
            }
            SessionAction.ReviseArtifact -> {
                home.editingArtifactId = null
                home.editingShown = null
                home.destination = Destination.ArtifactDetail
            }
            SessionAction.DeleteArtifact -> home.destination = Destination.Thread
            else -> Unit
        }
    }
    LaunchedEffect(state.artifactSave) {
        val ready = state.artifactSave as? ArtifactSave.Ready ?: return@LaunchedEffect
        try {
            val path = withContext(Dispatchers.IO) {
                state.artifactFiles.save(ready.file.filename, ready.file.mimeType, ready.file.bytes.inputStream())
            }
            // Done first: saveLanded changes artifactSave, which cancels this effect.
            client.workspace.control.noticed(SessionAction.SaveArtifact, ActionOutcome.Done)
            client.artifacts.state.saveLanded(ready.file.artifactId, path.location)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            client.artifacts.state.saveFailed(ready.file.artifactId, error.message ?: CANNOT_WRITE_FILE)
        }
    }
    LaunchedEffect(state.shareState) {
        when (val current = state.shareState) {
            is ShareState.Failed -> if (state.chatAttachSession.value != null) {
                Toast.makeText(appContext, current.message, Toast.LENGTH_LONG).show()
                state.chatAttachSession.value = null
            }
            is ShareState.Cancelled -> if (state.chatAttachSession.value != null) {
                Toast.makeText(appContext, R.string.share_cancelled, Toast.LENGTH_SHORT).show()
                state.chatAttachSession.value = null
            }
            else -> Unit
        }
    }
    LaunchedEffect(home.destination) {
        if (home.destination != Destination.Spawn) home.planSpawn = null
    }
    // Plan/sequence writes (P-0812). Each needs the board's directory so the
    // client can re-pull it on success; with no directory there is no board.
    LaunchedEffect(state.planWrite) {
        val done = state.planWrite as? PlanWrite.Done ?: return@LaunchedEffect
        if ((done.kind == PlanWriteKind.DeletePlan || done.kind == PlanWriteKind.RejectSuggestion) && home.destination == Destination.PlanDetail) {
            home.destination = Destination.Thread
        }
        if (done.kind == PlanWriteKind.DeleteSequence && home.destination == Destination.SequenceDetail) home.destination = Destination.Thread
    }
    LaunchedEffect(home.destination, state.edit) {
        if (home.destination == Destination.ArtifactEditor && state.edit == null) home.destination = Destination.Thread
    }
}

/**
 * Tell the client whether the user can see sessions — and ONLY while they can.
 *
 * This is not a poll. The client fetches the list once when it is watched, and
 * again only when Helm says it moved (a `changes` record). TWO conditions gate
 * the watching: the lifecycle scope (STARTED), so a phone in a pocket asks for
 * nothing, and [active], so a fetch never lands between attachment slices.
 *
 * The loop retries a fetch that could not be made. While the list is fresh each
 * pass does nothing, and with no link it puts nothing on the air.
 */
@Composable
internal fun WatchSessions(client: HelmClient, active: Boolean) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, active) {
        if (!active) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            client.sessions.watchSessions(true)
            try {
                while (true) {
                    delay(STALE_SESSIONS_RETRY_MS)
                    client.sessions.refreshStaleSessions()
                }
            } finally {
                client.sessions.watchSessions(false)
            }
        }
    }
}

/**
 * Live-read [sessionId]'s terminal while the Terminal tab shows it and the app
 * is in front. A key change cancels the loop, so leaving the tab, switching
 * session or backgrounding the app stops the reads at once.
 */
@Composable
internal fun WatchTerminal(client: HelmClient, sessionId: String?) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, sessionId) {
        if (sessionId == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                client.sessions.watchTerminal(sessionId)
                delay(HelmClient.TERMINAL_POLL_MS)
            }
        }
    }
}

/** Report a thread as visible only while the app is resumed and its window has focus. */
@Composable
internal fun ReportViewedChat(client: HelmClient, viewedChat: String?) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val windowFocused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(client, lifecycle, viewedChat, windowFocused) {
        if (!windowFocused) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            client.sessions.alerts.viewed(viewedChat)
            try {
                awaitCancellation()
            } finally {
                client.sessions.alerts.viewed(null)
            }
        }
    }
}

private const val STALE_SESSIONS_RETRY_MS = 2_000L

/** How long a "Call operator" press waits for a cold-starting link to list the operator. */
private const val OPERATOR_KEY_WAIT_MS = 10_000L

/** How often a screen waiting for a session to appear looks at the held list. */
private const val SESSION_WAIT_STEP_MS = 500L

/**
 * How long a confirmed spawn waits for its session to show in the list before
 * giving up on opening the thread: [CREATED_SESSION_WAITS] looks, one every
 * [SESSION_WAIT_STEP_MS]. The spawn's own refresh normally brings the row at
 * once — this is the rope, not the path.
 */
private const val CREATED_SESSION_WAITS = 40

/** The sink threw with no message of its own; the row still needs a reason. */
internal const val CANNOT_WRITE_FILE = "The phone could not write the file"
