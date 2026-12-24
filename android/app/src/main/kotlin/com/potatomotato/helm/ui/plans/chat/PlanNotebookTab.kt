package com.potatomotato.helm.ui.plans.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import com.potatomotato.helm.R
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.data.PlanNote
import com.potatomotato.helm.link.PlanChatClient
import com.potatomotato.helm.ui.chat.rememberMessageDraft
import com.potatomotato.helm.ui.components.LoadNote
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/** What the plan knows, what is still open, and a box to ask one more question. */
@Composable
internal fun PlanNotebookTab(planId: String, conversation: PlanConversation, client: PlanChatClient, modifier: Modifier = Modifier) {
    val notebook = conversation.notebook
    if (notebook == null) {
        ReadFailed(conversation.notebookError, modifier) { client.refresh(planId, PlanChatClient.Surface.Notebook) }
        return
    }
    val now = rememberNow()
    val maySend by client.state.maySend.collectAsState()
    val draft = rememberMessageDraft("plan-question:$planId")
    val questions = conversation.sends.filter { it.target == PlanChatTarget.Question }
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
        Box(modifier = Modifier.weight(1f)) {
            val empty = with(notebook) { open.isEmpty() && facts.isEmpty() && deadEnds.isEmpty() && other.isEmpty() }
            if (empty && questions.isEmpty()) {
                LoadNote(stringResource(R.string.plan_notebook_empty))
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(HelmSpacing.Gutter),
                    verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
                ) {
                    items(questions, key = { "send:${it.requestId}" }) { PlanSendRow(it, now, sendActions) }
                    section(R.string.plan_notebook_open, notebook.open) { note ->
                        OpenNote(note, first = note.id == notebook.next?.id, now = now)
                    }
                    section(R.string.plan_notebook_facts, notebook.facts) { SettledNote(it) }
                    section(R.string.plan_notebook_dead_ends, notebook.deadEnds) { SettledNote(it, where = it.scope) }
                    section(R.string.plan_notebook_other, notebook.other) { SettledNote(it) }
                }
            }
        }
        when {
            !notebook.plan.open -> NoMessageBox(R.string.plan_chat_closed)
            !maySend -> NoMessageBox(R.string.plan_chat_forbidden)
            else -> PlanMessageBox(draft, stringResource(R.string.plan_chat_ask)) { text ->
                client.send(planId, PlanChatTarget.Question, null, text)
                true
            }
        }
    }
}

private fun LazyListScope.section(titleRes: Int, notes: List<PlanNote>, row: @Composable (PlanNote) -> Unit) {
    if (notes.isEmpty()) return
    item(key = "title:$titleRes") {
        Text(
            text = stringResource(titleRes, notes.size),
            color = HelmColors.Dim,
            style = MaterialTheme.typography.labelLarge,
            modifier = Modifier.padding(top = HelmSpacing.Sm),
        )
    }
    items(notes, key = { it.id }) { row(it) }
}

@Composable
private fun OpenNote(note: PlanNote, first: Boolean, now: Long) {
    val fromUser = note.author == null
    val by = authorOf(note, listOfNotNull(
        stringResource(R.string.plan_note_first).takeIf { first },
        note.tries.takeIf { it > 0 }?.let { stringResource(R.string.plan_note_tries, it) },
    ))
    val taken = note.takenBy
    val free = stringResource(if (note.stuck) R.string.plan_note_stuck else R.string.plan_note_free)
    val left = timeLeft(note.releasesAt, now)
    NoteCard(note, fromUser, by, buildAnnotatedString {
        if (taken == null) append(free) else {
            withStyle(SpanStyle(color = taken.color)) { append(taken.name) }
            if (left != null) append(", $left")
        }
    })
}

@Composable
private fun SettledNote(note: PlanNote, where: String? = null) {
    val more = if (note.quote != null) stringResource(R.string.plan_note_evidence) else null
    NoteCard(note, note.author == null, authorOf(note, listOfNotNull(where, note.source)), AnnotatedString(more.orEmpty()))
}

@Composable
private fun authorOf(note: PlanNote, rest: List<String>): AnnotatedString {
    val you = stringResource(R.string.plan_note_from_you)
    return buildAnnotatedString {
        val author = note.author
        if (author == null) append(you) else withStyle(SpanStyle(color = author.color)) { append(author.name) }
        rest.forEach { append(" · $it") }
    }
}

/** A tap opens what the note leaves out: its detail, where it holds and why it is believed. Lime border and tint: the user wrote it. */
@Composable
private fun NoteCard(note: PlanNote, fromUser: Boolean, left: AnnotatedString, right: AnnotatedString) {
    var expanded by rememberSaveable(note.id) { mutableStateOf(false) }
    val hasMore = note.detail != null || note.quote != null || note.scope != null
    val shape = RoundedCornerShape(HelmRadius.Md)
    val kind = noteKind(note.kind)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (fromUser) HelmColors.Accent.copy(alpha = USER_TINT) else HelmColors.Surface2)
            .border(HelmSize.Hairline, if (fromUser) HelmColors.Accent.copy(alpha = USER_BORDER) else HelmColors.Line, shape)
            .then(if (hasMore) Modifier.clickable { expanded = !expanded } else Modifier)
            .padding(HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
    ) {
        Text(
            text = buildAnnotatedString {
                withStyle(SpanStyle(color = HelmColors.Dim, fontWeight = FontWeight.SemiBold)) { append(kind) }
                append("  ")
                append(note.text)
            },
            color = HelmColors.Txt,
            style = MaterialTheme.typography.bodyMedium,
        )
        if (expanded) {
            note.detail?.let { Text(it, color = HelmColors.Txt, style = MaterialTheme.typography.bodySmall) }
            note.scope?.let {
                Text(stringResource(R.string.plan_note_scope, it), color = HelmColors.Dim, style = MaterialTheme.typography.bodySmall)
            }
            note.quote?.let {
                Text(stringResource(R.string.plan_note_quote, it), color = HelmColors.Terminal, style = MaterialTheme.typography.bodySmall)
            }
            note.source?.let { Text(it, color = HelmColors.Dim, style = MaterialTheme.typography.labelMedium) }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            Text(
                text = left,
                color = HelmColors.Dim,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(text = right, color = HelmColors.Dim, style = MaterialTheme.typography.labelMedium, maxLines = 1)
        }
    }
}

private const val USER_TINT = 0.08f
private const val USER_BORDER = 0.65f
