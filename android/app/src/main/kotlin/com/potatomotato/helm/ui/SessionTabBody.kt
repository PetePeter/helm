package com.potatomotato.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.potatomotato.helm.R
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.ui.artifacts.ArtifactsScreen
import com.potatomotato.helm.ui.components.LoadViews
import com.potatomotato.helm.ui.components.LoadNote
import com.potatomotato.helm.ui.components.SessionTab
import com.potatomotato.helm.ui.plans.PlanList
import com.potatomotato.helm.ui.terminal.TerminalScreen

/** The session tab body shared by phone and tablet shells. */
@Composable
internal fun SessionTabBody(
    state: PhoneScaffoldState,
    actions: PhoneScaffoldActions,
    session: HelmSession,
    onSwipeSession: ((Int) -> Boolean)?,
    earlierUnread: Int,
    laterUnread: Int,
) {
    when (state.homeState.sessionTab) {
        SessionTab.Chat -> PhoneChatContent(
            state = state,
            actions = actions,
            sessionId = session.id,
            onSwipeSession = onSwipeSession,
            earlierUnread = earlierUnread,
            laterUnread = laterUnread,
        )

        SessionTab.Terminal -> TerminalScreen(
            snapshot = state.terminal.of(session.id),
            onInput = actions.session.onTerminalInput,
            onChat = { actions.session.onSelectTab(SessionTab.Chat) },
            onAttach = { insert -> actions.chat.onAttach(session.id, insert) },
        )

        SessionTab.Artifacts -> ArtifactsScreen(
            state = state.artifactList,
            read = state.artifactRead,
            selectedId = state.homeState.openArtifactId,
            capabilities = state.capabilities,
            onPreview = actions.session.onPreviewArtifact,
            onExpand = actions.session.onOpenArtifact,
            onPull = actions.destination.onArtifactPull,
            onNew = actions.session.onNewArtifact,
        )

        // Reuse the root Plans board in this session's working directory, with no project picker.
        SessionTab.Plans -> if (state.planDirPath == null) {
            LoadNote(stringResource(R.string.plans_no_session_directory))
        } else {
            PlanList(
                dirPath = state.planDirPath,
                plans = LoadViews.plans(state.planListState, state.planDirPath),
                sequences = LoadViews.sequences(state.sequenceListState, state.planDirPath),
                collapsedLaneIds = state.homeState.collapsedLanes,
                onToggleLane = actions.root.onToggleLane,
                onOpen = actions.session.onOpenPlan,
                onSpawn = actions.session.onSpawnForPlan,
                taskLinks = actions.root.taskLinks,
                onRefresh = actions.session.onRefreshPlanBoard,
                write = state.planWriteState,
                onDismissWrite = actions.session.onDismissPlanWrite,
                onCreate = actions.session.onCreatePlan,
                lanes = actions.root.lanes,
                cleanup = state.cleanupState,
                openForm = state.homeState.planForm,
                onForm = { state.homeState.planForm = it },
            )
        }

        // A jump to the root Factory page; it never becomes the shown tab.
        SessionTab.Factory -> Unit
    }
}
