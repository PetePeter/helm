package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.potatomotato.helm.R
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.data.PlanPerson
import com.potatomotato.helm.link.PlanChatClient
import com.potatomotato.helm.notify.AlertRouter
import com.potatomotato.helm.ui.components.LoadNote
import com.potatomotato.helm.ui.components.TabRow
import com.potatomotato.helm.ui.plans.labelRes
import kotlinx.coroutines.awaitCancellation

/** The places one plan has. [Plan] is the plan detail as it always was. */
enum class PlanTab { Chat, Terminal, Notebook, Plan }

private val PlanTab.labelRes: Int
    get() = when (this) {
        PlanTab.Chat -> R.string.plan_tab_chat
        PlanTab.Terminal -> R.string.session_tab_terminal
        PlanTab.Notebook -> R.string.plan_tab_notebook
        PlanTab.Plan -> R.string.plan_tab_plan
    }

/** Whether the plan has its tabs, or is the detail alone. */
internal fun planTabsShown(supported: Boolean?, conversation: PlanConversation): Boolean =
    supported == true || (supported == null && conversation.view != null)

/**
 * An open plan: its conversation, the [terminal] of a session on it, its notebook and [detail].
 *
 * A Helm without plan conversations, or one that does not let this phone read
 * them, refuses the first read; then [detail] is the whole screen, as before.
 * Nothing claims the feature until Helm has answered once.
 */
@Composable
internal fun PlanScreen(
    planId: String?,
    tab: PlanTab,
    onTab: (PlanTab) -> Unit,
    client: PlanChatClient,
    alerts: AlertRouter,
    linkState: LinkState,
    links: PlanSessionLinks,
    /** The plan whose conversation is in front of the user, or null. */
    onReading: (String?) -> Unit,
    /** See [PlanChatTab]. */
    newestAsked: Boolean,
    onNewestShown: () -> Unit,
    modifier: Modifier = Modifier,
    terminal: @Composable (PlanPerson) -> Unit,
    detail: @Composable (Modifier) -> Unit,
) {
    if (planId == null) return detail(modifier)
    val supported by client.state.supported.collectAsState()
    val plans by client.state.plans.collectAsState()
    val conversation = plans[planId] ?: client.state.of(planId)
    val tabs = planTabsShown(supported, conversation)

    WatchPlan(client, planId, tab)
    ReportViewedPlan(alerts, onReading, planId.takeIf { tabs && tab == PlanTab.Chat })

    when {
        tabs -> Column(modifier = modifier) {
            TabRow(tabs = PlanTab.entries, selected = tab, labelRes = { it.labelRes }, onSelect = onTab)
            when (tab) {
                PlanTab.Chat -> PlanChatTab(
                    planId, conversation, client, linkState, links, newestAsked, onNewestShown, Modifier.weight(1f),
                )
                PlanTab.Terminal -> PlanTerminalTab(planId, conversation, client, Modifier.weight(1f), terminal)
                PlanTab.Notebook -> PlanNotebookTab(planId, conversation, client, Modifier.weight(1f))
                PlanTab.Plan -> detail(Modifier.weight(1f))
            }
        }
        supported == null && conversation.viewError == null ->
            Column(modifier = modifier.fillMaxSize()) { LoadNote(stringResource(R.string.plan_detail_loading)) }
        else -> detail(modifier)
    }
}

/** "Huddle, 3 workers · Coding" or "3 sessions · Coding", once the conversation has said so. */
@Composable
internal fun planSubtitle(client: PlanChatClient, planId: String?): String? {
    val plans by client.state.plans.collectAsState()
    val view = planId?.let { plans[it]?.view } ?: return null
    val status = stringResource(view.plan.status.labelRes)
    if (view.members.isEmpty()) return status
    val who = if (view.plan.huddle > 0) stringResource(R.string.plan_chat_huddle, view.plan.huddle)
    else pluralStringResource(R.plurals.plan_chat_sessions, view.members.size, view.members.size)
    return "$who · $status"
}

/** Reads the visible part on arrival; the client reads it again on every new link and after every notice. Nothing while the app is away. */
@Composable
private fun WatchPlan(client: PlanChatClient, planId: String, tab: PlanTab) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    // Every other tab reads the conversation: Terminal shows who is on the plan, and a first visit to
    // Plan learns from it whether there is one.
    val surface = if (tab == PlanTab.Notebook) PlanChatClient.Surface.Notebook else PlanChatClient.Surface.Chat
    LaunchedEffect(client, lifecycle, planId, surface) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            client.show(planId, surface)
            try {
                awaitCancellation()
            } finally {
                client.hide()
            }
        }
    }
}

/** An answer that lands in front of the user needs no notification and is not unread. */
@Composable
private fun ReportViewedPlan(alerts: AlertRouter, onReading: (String?) -> Unit, planId: String?) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val focused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(alerts, lifecycle, planId, focused) {
        if (!focused || planId == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            alerts.viewedPlan(planId)
            onReading(planId)
            try {
                awaitCancellation()
            } finally {
                alerts.viewedPlan(null)
                onReading(null)
            }
        }
    }
}

/** What to say when there is nothing to show yet. */
@Composable
internal fun emptyReason(error: String?): String = error ?: stringResource(R.string.plan_detail_loading)

internal fun PlanConversation.nameOf(sessionId: String): String? =
    view?.members?.firstOrNull { it.person.sessionId == sessionId }?.person?.name
