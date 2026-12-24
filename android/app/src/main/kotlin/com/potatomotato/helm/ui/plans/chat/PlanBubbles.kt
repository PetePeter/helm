package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import com.potatomotato.helm.R
import com.potatomotato.helm.data.PlanChatEntry
import com.potatomotato.helm.data.PlanSend
import com.potatomotato.helm.ui.chat.BUBBLE_WIDTH_FRACTION
import com.potatomotato.helm.ui.chat.BubbleAction
import com.potatomotato.helm.ui.chat.BubbleNote
import com.potatomotato.helm.ui.chat.bubbleShape
import com.potatomotato.helm.ui.components.LinkedText
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

@Composable
internal fun PlanEntryRow(entry: PlanChatEntry, now: Long) {
    when (entry) {
        is PlanChatEntry.User -> PlanBubble(
            person = null,
            label = targetLabel(entry.target, entry.to?.name),
            text = entry.text,
            meta = entryTime(entry.at, now) + " · " + userEntryStatus(entry),
        )
        is PlanChatEntry.Session -> PlanBubble(
            person = entry.author.color,
            label = sessionEntryLabel(entry),
            text = entry.text,
            meta = listOfNotNull(
                entryTime(entry.at, now),
                entry.factsAdded.takeIf { it > 0 }?.let { factsAdded(it) },
            ).joinToString(" · "),
        )
        is PlanChatEntry.Fact -> {
            val found = stringResource(R.string.plan_chat_found_fact, entry.text)
            SmallLine(
                buildAnnotatedString {
                    withStyle(SpanStyle(color = entry.author.color)) { append(entry.author.name) }
                    append(" ")
                    append(found)
                },
            )
        }
        is PlanChatEntry.Helm -> SmallLine(buildAnnotatedString { append(entry.text) })
    }
}

/** What became of a message that is not in the conversation yet, and the ways on from there. */
class PlanSendActions(
    val onRetry: (PlanSend) -> Unit,
    val onDelete: (PlanSend) -> Unit,
    /** Back into the message box, to change it or to pick somebody else. */
    val onEdit: (PlanSend) -> Unit,
)

@Composable
internal fun PlanSendRow(send: PlanSend, now: Long, actions: PlanSendActions) {
    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        PlanBubble(null, targetLabel(send.target, send.targetName), send.text, entryTime(send.at, now))
        when (val state = send.state) {
            PlanSend.State.Sending -> BubbleNote(stringResource(R.string.chat_sending), HelmColors.Faint)
            PlanSend.State.Accepted -> BubbleNote(stringResource(R.string.chat_sent), HelmColors.Dim)
            is PlanSend.State.Failed -> {
                BubbleNote(
                    listOfNotNull(stringResource(R.string.plan_chat_not_sent), state.reason).joinToString(": "),
                    HelmColors.Danger,
                )
                Row(
                    modifier = Modifier.padding(top = HelmSpacing.Xs),
                    horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
                ) {
                    BubbleAction(R.string.chat_retry_glyph, R.string.chat_retry, HelmColors.Danger) { actions.onRetry(send) }
                    // Only when Helm certainly does not have it; else the edited text would be a second message.
                    if (state.refused) {
                        BubbleAction(R.string.plan_chat_edit_glyph, R.string.plan_chat_edit, HelmColors.Dim) { actions.onEdit(send) }
                    }
                    BubbleAction(R.string.chat_delete_glyph, R.string.chat_delete, HelmColors.Dim) { actions.onDelete(send) }
                }
            }
        }
    }
}

/** [person] null is the user: lime, on the right. */
@Composable
private fun PlanBubble(person: Color?, label: String, text: String, meta: String) {
    val mine = person == null
    val shape = bubbleShape(mine)
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (mine) Arrangement.End else Arrangement.Start,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(BUBBLE_WIDTH_FRACTION),
            horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
        ) {
            Column(
                modifier = Modifier
                    .clip(shape)
                    .background(person?.copy(alpha = PERSON_TINT) ?: HelmColors.Accent)
                    .then(
                        if (person == null) Modifier
                        else Modifier.border(HelmSize.Hairline, person.copy(alpha = PERSON_BORDER), shape),
                    )
                    .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
            ) {
                Text(
                    text = label,
                    color = person ?: HelmColors.OnAccent.copy(alpha = 0.72f),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                SelectionContainer {
                    LinkedText(
                        text = text,
                        color = if (mine) HelmColors.OnAccent else HelmColors.Txt,
                        linkColor = if (mine) HelmColors.OnAccent else HelmColors.Accent,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = if (mine) FontWeight.Medium else null),
                    )
                }
                Text(
                    text = meta,
                    color = if (mine) HelmColors.OnAccent.copy(alpha = 0.6f) else HelmColors.Dim,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.padding(top = HelmSpacing.Xs),
                )
            }
        }
    }
}

@Composable
private fun SmallLine(text: androidx.compose.ui.text.AnnotatedString) {
    Text(
        text = text,
        color = HelmColors.Dim,
        style = MaterialTheme.typography.bodySmall,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().padding(horizontal = HelmSpacing.Lg, vertical = HelmSpacing.Xs),
    )
}
