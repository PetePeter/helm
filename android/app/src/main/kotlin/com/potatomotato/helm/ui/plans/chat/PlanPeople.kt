package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.PlanChatMember
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanPerson
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.components.StateDot
import com.potatomotato.helm.ui.sessions.SessionRows
import com.potatomotato.helm.ui.sessions.SessionUnreadBadge
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing
import com.potatomotato.helm.ui.theme.PlanPersonColors

internal val PlanPerson.color: Color get() = PlanPersonColors.of(colour)

/** What the phone knows of the sessions on a plan beyond the conversation, and the ways to them. */
internal class PlanSessionLinks(
    /** By id; a member that is not here cannot be opened. */
    val sessions: Map<String, HelmSession>,
    val unread: Map<String, Int>,
    val onOpenChat: (String) -> Unit,
    val onOpenActions: (String) -> Unit,
)

/**
 * Who is on the plan and what each works on. A tap offers to write to that session, its own chat and its
 * actions; a long press goes straight to the actions. [onPick] is null where nobody can be written to.
 * Without [links], as over the terminal, a tap only picks.
 */
@Composable
internal fun PlanPeopleStrip(
    members: List<PlanChatMember>,
    target: PlanChatTarget,
    now: Long,
    links: PlanSessionLinks?,
    onPick: ((PlanChatTarget) -> Unit)?,
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        if (members.isEmpty()) {
            Text(
                text = stringResource(R.string.plan_chat_nobody),
                color = HelmColors.Dim,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Md),
            )
        } else {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
                horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
            ) {
                for (member in members) {
                    val to = PlanChatTarget.Session(member.person.sessionId)
                    PersonCard(member, selected = target == to, now = now, links = links, onPick = onPick?.let { { it(to) } })
                }
            }
        }
        Hairline()
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PersonCard(member: PlanChatMember, selected: Boolean, now: Long, links: PlanSessionLinks?, onPick: (() -> Unit)?) {
    val id = member.person.sessionId
    val session = links?.sessions?.get(id)
    val unread = SessionRows.unreadBadgeLabel(links?.unread?.get(id) ?: 0)
    var menuOpen by remember(id) { mutableStateOf(false) }
    Box {
        PersonFace(
            member, selected, now, session, unread,
            Modifier.combinedClickable(
                enabled = onPick != null || session != null,
                onClick = { if (links == null) onPick?.invoke() else menuOpen = true },
                onLongClick = session?.let { { links?.onOpenActions?.invoke(id) } },
            ),
        )
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            @Composable
            fun entry(text: String, onClick: () -> Unit) = DropdownMenuItem(
                text = { Text(text) },
                onClick = {
                    menuOpen = false
                    onClick()
                },
            )
            onPick?.let { entry(stringResource(R.string.plan_member_message), it) }
            if (session != null) {
                entry(
                    unread?.let { stringResource(R.string.plan_member_own_chat_unread, it) } ?: stringResource(R.string.plan_member_own_chat),
                ) { links?.onOpenChat?.invoke(id) }
                entry(stringResource(R.string.plan_member_actions)) { links?.onOpenActions?.invoke(id) }
            }
        }
    }
}

@Composable
private fun PersonFace(
    member: PlanChatMember,
    selected: Boolean,
    now: Long,
    session: HelmSession?,
    unread: String?,
    clicks: Modifier,
) {
    val shape = RoundedCornerShape(HelmRadius.Md)
    Column(
        modifier = Modifier
            .widthIn(min = CARD_MIN, max = CARD_MAX)
            .heightIn(min = HelmSize.TouchTarget)
            .clip(shape)
            .background(HelmColors.Surface2)
            .border(HelmSize.Hairline, if (selected) member.person.color else HelmColors.Line, shape)
            .semantics { this.selected = selected }
            .then(clicks)
            .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
        ) {
            StateDot(member.activity)
            Text(
                text = member.person.name,
                color = member.person.color,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            unread?.let { SessionUnreadBadge(it) }
        }
        val awaitsAnswer = session?.awaitsAnswer == true
        Text(
            text = if (awaitsAnswer) stringResource(R.string.plan_member_awaits_answer) else memberLine(member, now),
            color = if (awaitsAnswer) HelmColors.CacheWarn else HelmColors.Dim,
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Where the next message goes. One is always picked. */
@Composable
internal fun PlanTargetBadges(members: List<PlanChatMember>, target: PlanChatTarget, onPick: (PlanChatTarget) -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(HelmColors.Surface)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = HelmSpacing.Md),
        horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        Badge(stringResource(R.string.plan_chat_everyone), null, target == PlanChatTarget.Everyone) {
            onPick(PlanChatTarget.Everyone)
        }
        Badge(stringResource(R.string.plan_note_question), null, target == PlanChatTarget.Question) {
            onPick(PlanChatTarget.Question)
        }
        for (member in members) {
            val to = PlanChatTarget.Session(member.person.sessionId)
            Badge(member.person.name, member.person.color, target == to) { onPick(to) }
        }
    }
}

/** [person] null: the user's own two, in lime when picked. */
@Composable
private fun Badge(label: String, person: Color?, selected: Boolean, onPick: () -> Unit) {
    val shape = RoundedCornerShape(HelmRadius.Pill)
    Box(
        modifier = Modifier
            .heightIn(min = HelmSize.TouchTarget)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onPick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) HelmColors.OnAccent else person ?: HelmColors.Txt,
            style = MaterialTheme.typography.labelLarge,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .widthIn(max = CARD_MAX)
                .clip(shape)
                .background(if (selected) person ?: HelmColors.Accent else HelmColors.Surface)
                .border(HelmSize.Hairline, person?.copy(alpha = PERSON_BORDER) ?: HelmColors.Line, shape)
                .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
        )
    }
}

/** A person's colour as a full border and as a fill behind white text. */
internal const val PERSON_BORDER = 0.5f
internal const val PERSON_TINT = 0.14f

private val CARD_MIN = 104.dp
private val CARD_MAX = 200.dp
