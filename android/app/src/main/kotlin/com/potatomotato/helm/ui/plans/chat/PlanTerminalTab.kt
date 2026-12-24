package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.potatomotato.helm.R
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.data.PlanPerson
import com.potatomotato.helm.link.PlanChatClient
import com.potatomotato.helm.ui.components.LoadNote

/**
 * The live terminal of the session picked in the strip. It is the same pick as in Chat,
 * and picking only looks: it works on a closed plan too, and without the grant to send.
 */
@Composable
internal fun PlanTerminalTab(
    planId: String,
    conversation: PlanConversation,
    client: PlanChatClient,
    modifier: Modifier = Modifier,
    terminal: @Composable (PlanPerson) -> Unit,
) {
    val view = conversation.view
    if (view == null) {
        ReadFailed(conversation.viewError, modifier) { client.refresh(planId, PlanChatClient.Surface.Chat) }
        return
    }
    Column(modifier = modifier.fillMaxSize()) {
        PlanPeopleStrip(view.members, conversation.target, rememberNow(), links = null) { client.state.pick(planId, it) }
        Box(modifier = Modifier.weight(1f)) {
            val picked = conversation.picked?.person
            when {
                // A new session starts empty: half a command, or an armed Ctrl, must never reach another one.
                picked != null -> key(picked.sessionId) { terminal(picked) }
                view.members.isNotEmpty() -> LoadNote(stringResource(R.string.plan_terminal_pick))
            }
        }
    }
}
