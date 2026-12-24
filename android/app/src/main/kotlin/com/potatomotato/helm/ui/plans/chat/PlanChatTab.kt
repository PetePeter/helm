package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import com.potatomotato.helm.R
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.link.PlanChatClient
import com.potatomotato.helm.ui.chat.ChatFollow
import com.potatomotato.helm.ui.chat.rememberMessageDraft
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.LoadNote
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter

/** The plan's one conversation: who is on it, what was said, and where the next message goes. */
@Composable
internal fun PlanChatTab(
    planId: String,
    conversation: PlanConversation,
    client: PlanChatClient,
    linkState: LinkState,
    links: PlanSessionLinks,
    /** A tapped notification asks for the newest answer; [onNewestShown] uses the ask up. */
    newestAsked: Boolean,
    onNewestShown: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val view = conversation.view
    if (view == null) {
        ReadFailed(conversation.viewError, modifier) { client.refresh(planId, PlanChatClient.Surface.Chat) }
        return
    }
    val now = rememberNow()
    val maySend by client.state.maySend.collectAsState()
    val writable = view.plan.open && maySend
    val draft = rememberMessageDraft("plan:$planId")
    val pick: (PlanChatTarget) -> Unit = { if (writable) client.state.pick(planId, it) }
    val sendActions = remember(client, planId, draft) {
        PlanSendActions(
            onRetry = { client.retry(planId, it.requestId) },
            onDelete = { client.state.dropSend(planId, it.requestId) },
            onEdit = {
                client.state.dropSend(planId, it.requestId)
                draft.giveBack(it.text)
            },
        )
    }

    Column(modifier = modifier.fillMaxSize()) {
        PlanPeopleStrip(view.members, if (writable) conversation.target else PlanChatTarget.Everyone, now, links, pick.takeIf { writable })
        Box(modifier = Modifier.weight(1f)) {
            if (view.entries.isEmpty() && conversation.sends.isEmpty()) {
                LoadNote(stringResource(if (view.plan.open) R.string.plan_chat_empty else R.string.plan_chat_empty_closed))
            } else {
                PlanThread(planId, conversation, client, linkState, now, sendActions, newestAsked, onNewestShown)
            }
        }
        when {
            !view.plan.open -> NoMessageBox(R.string.plan_chat_closed)
            !maySend -> NoMessageBox(R.string.plan_chat_forbidden)
            else -> {
                PlanTargetBadges(view.members, conversation.target, pick)
                PlanMessageBox(draft, composerPlaceholder(conversation)) { text ->
                    val target = conversation.target
                    val name = (target as? PlanChatTarget.Session)?.let { conversation.nameOf(it.sessionId) }
                    client.sendAsPicked(planId, target, name, text)
                }
            }
        }
    }
}

/**
 * Newest at the bottom. The list is laid out from the bottom up, so an older page
 * joins above without moving what is being read.
 */
@Composable
private fun PlanThread(
    planId: String,
    conversation: PlanConversation,
    client: PlanChatClient,
    linkState: LinkState,
    now: Long,
    sendActions: PlanSendActions,
    newestAsked: Boolean,
    onNewestShown: () -> Unit,
) {
    val view = conversation.view ?: return
    val sends = conversation.sends.asReversed()
    val entries = view.entries.asReversed()
    val list = rememberSaveable(planId, saver = LazyListState.Saver) { LazyListState() }

    // Follow new rows only from the bottom, and always after an own send (see ChatFollow). Where the reader
    // is gets decided when a scroll settles: the list holds its place by row key, so once new rows are in,
    // the bottom is already some rows away. Laid out from the bottom up, the newest end is "backward".
    val newestSend = sends.firstOrNull()?.requestId
    val newest = newestSend ?: entries.firstOrNull()?.id
    val follow = remember(list) {
        val atEnd = list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0
        ChatFollow(startsAtEnd = atEnd, tailKey = newest)
    }
    LaunchedEffect(list) {
        snapshotFlow { list.isScrollInProgress }
            .drop(1)
            .filter { !it }
            .collect { follow.settled(atEnd = !list.canScrollBackward) }
    }
    // A jump is over within one frame, so the settle watcher never sees it.
    suspend fun jumpToNewest() {
        follow.settled(atEnd = true)
        list.scrollToItem(0)
    }
    LaunchedEffect(list, newest) {
        if (newest == null) return@LaunchedEffect
        val ownSend = newest == newestSend
        // A finger on the list keeps it; where it lets go decides.
        if (follow.onTail(newest, ownSend) && (ownSend || !list.isScrollInProgress)) jumpToNewest()
    }
    // From here on it follows, so answers that load after the tap are shown too.
    LaunchedEffect(list, newestAsked) {
        if (!newestAsked) return@LaunchedEffect
        jumpToNewest()
        onNewestShown()
    }

    val nearOldest by remember(list) {
        derivedStateOf {
            val last = list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            last >= list.layoutInfo.totalItemsCount - OLDER_AHEAD
        }
    }
    LaunchedEffect(nearOldest, view.entries.firstOrNull()?.id, linkState) {
        if (nearOldest && view.more && linkState == LinkState.Linked) client.readOlder(planId)
    }

    LazyColumn(
        state = list,
        reverseLayout = true,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm, Alignment.Top),
    ) {
        items(sends, key = { it.requestId }) { PlanSendRow(it, now, sendActions) }
        // An entry has its message's id: the bubble turns into the entry in place.
        items(entries, key = { it.id }) { PlanEntryRow(it, now) }
        if (conversation.loadingOlder) {
            item(key = "older") {
                Text(
                    text = stringResource(R.string.plan_chat_loading_older),
                    color = HelmColors.Faint,
                    style = MaterialTheme.typography.labelMedium,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

/** Nothing held yet: what is going on, and a way to ask again. */
@Composable
internal fun ReadFailed(error: String?, modifier: Modifier, onRetry: () -> Unit) {
    Column(modifier = modifier.fillMaxSize()) {
        Box(modifier = Modifier.weight(1f)) {
            LoadNote(emptyReason(error), if (error == null) HelmColors.Faint else HelmColors.Danger)
        }
        if (error != null) {
            GhostButton(
                text = stringResource(R.string.load_retry),
                onClick = onRetry,
                modifier = Modifier.padding(HelmSpacing.Gutter),
            )
        }
    }
}

/** How many rows before the oldest one the next page is asked for. */
private const val OLDER_AHEAD = 5
