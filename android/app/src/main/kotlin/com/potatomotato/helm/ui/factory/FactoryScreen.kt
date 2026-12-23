package com.potatomotato.helm.ui.factory

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import kotlinx.coroutines.delay
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.FactoryAsk
import com.potatomotato.helm.data.FactoryMember
import com.potatomotato.helm.data.FactorySequence
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.data.PauseCall
import com.potatomotato.helm.ui.components.StateDot
import com.potatomotato.helm.ui.components.ChipStyle
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.components.HelmChip
import com.potatomotato.helm.ui.components.LoadNote
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/** What the Factory page asks of its host: open a chat, answer an ask in place. */
internal data class FactoryActions(
    /** Open a session's chat — the FM on a block tap, the asker on Reply. */
    val onOpenSession: (String) -> Unit,
    /** Send a plain quick answer to the asking session. */
    val onAnswer: (sessionId: String, text: String) -> Unit,
    /** Pause (true) or resume (false) a factory. */
    val onSetPaused: (factoryId: String, paused: Boolean) -> Unit,
)

/**
 * The Factory page: a list of factories (per-sequence plan progress, open asks), and
 * tapping one opens its floor (managers, then workers with ETA bars). Any member row opens its chat.
 */
@Composable
internal fun FactoryScreen(
    factories: List<FactorySummary>,
    actions: FactoryActions,
    capabilities: Capabilities,
    focusFactoryId: String? = null,
) {
    if (factories.isEmpty()) {
        LoadNote(stringResource(R.string.factory_empty))
        return
    }
    var openId by rememberSaveable { mutableStateOf<String?>(null) }
    val open = factories.firstOrNull { it.factoryId == openId }
    if (open != null) {
        BackHandler { openId = null }
        FactoryDetail(open, actions, FactoryPage.switch(open, capabilities), onBack = { openId = null })
        return
    }
    val ordered = FactoryPage.ordered(factories)
    val listState = rememberLazyListState()
    // Scroll once per jump: a later poll must not yank the page back while reading.
    LaunchedEffect(focusFactoryId) {
        val index = ordered.indexOfFirst { it.factoryId == focusFactoryId }
        if (index >= 0) listState.scrollToItem(index)
    }
    LazyColumn(modifier = Modifier.fillMaxSize(), state = listState) {
        items(ordered, key = { it.factoryId }) { factory ->
            FactoryBlock(factory, actions, onOpen = { openId = factory.factoryId })
        }
    }
}

@Composable
private fun FactoryBlock(factory: FactorySummary, actions: FactoryActions, onOpen: () -> Unit) {
    Column(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onOpen)
                .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Lg),
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                Text(
                    text = factory.name,
                    color = HelmColors.Txt,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Spacer(Modifier.weight(1f))
                if (factory.paused == true) PausedBadge()
                if (factory.asks.isNotEmpty()) {
                    Text(
                        text = pluralStringResource(R.plurals.factory_asks, factory.asks.size, factory.asks.size),
                        color = HelmColors.OnAccent,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(HelmRadius.Pill))
                            .background(HelmColors.Accent)
                            .padding(horizontal = HelmSpacing.Sm, vertical = HelmSpacing.Xs),
                    )
                }
            }
            val (active, workers) = FactoryPage.activeWorkers(factory)
            Text(
                text = stringResource(R.string.factory_workers_active, active, workers),
                color = HelmColors.Dim,
                style = MaterialTheme.typography.labelMedium,
            )
            factory.sequences.forEach { SequenceRow(it) }
        }
        factory.asks.forEach { AskCard(it, actions) }
        Hairline(color = HelmColors.Separator)
    }
}

@Composable
private fun SequenceRow(sequence: FactorySequence) {
    Column(verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = sequence.title,
                color = HelmColors.Txt,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = stringResource(R.string.factory_sequences, sequence.done, sequence.total),
                color = HelmColors.Dim,
                style = MaterialTheme.typography.labelMedium,
            )
        }
        Bar(FactoryPage.progress(sequence), HelmColors.Accent)
    }
}

@Composable
private fun Bar(fraction: Float, color: Color) {
    LinearProgressIndicator(
        progress = { fraction },
        modifier = Modifier
            .fillMaxWidth()
            .height(HelmSpacing.Xs)
            .clip(RoundedCornerShape(HelmRadius.Pill)),
        color = color,
        trackColor = HelmColors.Surface2,
        gapSize = 0.dp,
        drawStopIndicator = {},
    )
}

/** One factory's floor: back row, managers, then workers with ETA bars. */
@Composable
private fun FactoryDetail(factory: FactorySummary, actions: FactoryActions, switch: FactoryPage.Switch?, onBack: () -> Unit) {
    val nowMs = rememberMinuteNow()
    LazyColumn(modifier = Modifier.fillMaxSize()) {
        item(key = "back") {
            Text(
                text = "‹ " + stringResource(R.string.factory_back) + " · " + factory.name,
                color = HelmColors.Txt,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onBack)
                    .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Lg),
            )
            PauseRow(factory, switch, onSetPaused = { actions.onSetPaused(factory.factoryId, it) })
            factory.asks.forEach { AskCard(it, actions) }
        }
        items(FactoryPage.managers(factory), key = { it.sessionId }) { member ->
            MemberRow(member, nowMs, actions, showEta = false)
        }
        item(key = "workers") {
            Hairline(color = HelmColors.Separator)
            Text(
                text = stringResource(R.string.factory_workers),
                color = HelmColors.Dim,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
            )
        }
        items(FactoryPage.workers(factory), key = { it.sessionId }) { member ->
            MemberRow(member, nowMs, actions, showEta = true)
        }
    }
}

/** The desktop's "Paused by you" pill: warning tint, no accent. */
@Composable
private fun PausedBadge() {
    Text(
        text = stringResource(R.string.factory_paused),
        color = HelmColors.State.Flash,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.Bold,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(HelmRadius.Pill))
            .background(HelmColors.State.Flash.copy(alpha = 0.18f))
            .padding(horizontal = HelmSpacing.Sm, vertical = HelmSpacing.Xs),
    )
}

/** Paused or not, the switch, and why the last tap did not work. Pausing asks first; resuming is one tap. */
@Composable
private fun PauseRow(factory: FactorySummary, switch: FactoryPage.Switch?, onSetPaused: (Boolean) -> Unit) {
    if (switch == null && factory.paused != true) return
    // Keyed on the switch too: a question the desktop's own pause took away must not return with its resume.
    var confirming by rememberSaveable(factory.factoryId, switch) { mutableStateOf(false) }
    val sending = factory.pauseCall == PauseCall.Sending
    Column(
        modifier = Modifier.fillMaxWidth().padding(start = HelmSpacing.Gutter, end = HelmSpacing.Gutter, bottom = HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            if (factory.paused == true) PausedBadge()
            Spacer(Modifier.weight(1f))
            when (switch) {
                FactoryPage.Switch.Resume -> HelmChip(
                    text = stringResource(if (sending) R.string.factory_resuming else R.string.factory_resume),
                    selected = true,
                    style = ChipStyle.Fill,
                    onClick = if (sending) null else ({ onSetPaused(false) }),
                )
                FactoryPage.Switch.Pause -> HelmChip(
                    text = stringResource(if (sending) R.string.factory_pausing else R.string.factory_pause),
                    selected = false,
                    onClick = if (sending) null else ({ confirming = true }),
                )
                null -> Unit
            }
        }
        val problem = when (val call = factory.pauseCall) {
            PauseCall.Refused -> stringResource(R.string.control_notice_refused)
            is PauseCall.Failed ->
                stringResource(if (call.pausing) R.string.factory_pause_failed else R.string.factory_resume_failed, call.message)
            is PauseCall.Unknown ->
                stringResource(if (call.pausing) R.string.factory_pause_unknown else R.string.factory_resume_unknown)
            PauseCall.Sending, null -> null
        }
        problem?.let { Text(text = it, color = HelmColors.Danger, style = MaterialTheme.typography.bodyMedium) }
    }
    if (confirming && switch == FactoryPage.Switch.Pause) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text(stringResource(R.string.factory_pause_ask)) },
            text = { Text(stringResource(R.string.factory_pause_explain)) },
            confirmButton = {
                TextButton(onClick = { confirming = false; onSetPaused(true) }) { Text(stringResource(R.string.factory_pause)) }
            },
            dismissButton = {
                TextButton(onClick = { confirming = false }) { Text(stringResource(R.string.factory_pause_cancel)) }
            },
        )
    }
}

@Composable
private fun MemberRow(member: FactoryMember, nowMs: Long, actions: FactoryActions, showEta: Boolean) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { actions.onOpenSession(member.sessionId) }
            .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            StateDot(state = member.activity)
            Text(
                text = listOfNotNull(member.planId, member.planTitle ?: member.name).joinToString(" "),
                color = HelmColors.Txt,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            HelmChip(text = member.role.tag, selected = false, onClick = { actions.onOpenSession(member.sessionId) })
        }
        if (showEta) EtaLine(FactoryPage.eta(member, nowMs))
    }
}

@Composable
private fun EtaLine(eta: FactoryPage.Eta) {
    when (eta) {
        is FactoryPage.Eta.Left -> {
            Bar(eta.fraction, HelmColors.Accent)
            Text(stringResource(R.string.factory_eta_left, eta.minutes), color = HelmColors.Dim, style = MaterialTheme.typography.labelSmall)
        }
        is FactoryPage.Eta.Over -> {
            Bar(1f, HelmColors.Danger)
            Text(stringResource(R.string.factory_eta_over, eta.minutes), color = HelmColors.Danger, style = MaterialTheme.typography.labelSmall)
        }
        is FactoryPage.Eta.None -> Text(
            text = eta.idleMinutes?.let { stringResource(R.string.factory_no_eta_idle, it) } ?: stringResource(R.string.factory_no_eta),
            color = HelmColors.Dim,
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

/** Wall clock that ticks on the minute: ETA labels are whole minutes. */
@Composable
private fun rememberMinuteNow(): Long {
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            val current = System.currentTimeMillis()
            delay(60_000L - current % 60_000L)
            nowMs = System.currentTimeMillis()
        }
    }
    return nowMs
}

/** An open ask: full border + tint (never an accent stripe), quick answers inline. */
@Composable
private fun AskCard(ask: FactoryAsk, actions: FactoryActions) {
    val shape = RoundedCornerShape(HelmRadius.Md)
    val yes = stringResource(R.string.factory_answer_yes)
    val no = stringResource(R.string.factory_answer_no)
    Column(
        modifier = Modifier
            .padding(start = HelmSpacing.Md, end = HelmSpacing.Md, bottom = HelmSpacing.Md)
            .fillMaxWidth()
            .clip(shape)
            .background(HelmColors.AccentTint)
            .border(HelmSize.Hairline, HelmColors.Accent, shape)
            .padding(HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        Text(text = ask.fromRole.tag, color = HelmColors.Dim, style = MaterialTheme.typography.labelMedium)
        Text(text = ask.text, color = HelmColors.Txt, style = MaterialTheme.typography.bodyMedium)
        Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            HelmChip(text = yes, selected = true, style = ChipStyle.Fill, onClick = { actions.onAnswer(ask.fromSessionId, yes) })
            HelmChip(text = no, selected = false, onClick = { actions.onAnswer(ask.fromSessionId, no) })
            HelmChip(
                text = stringResource(R.string.factory_answer_reply),
                selected = false,
                onClick = { actions.onOpenSession(ask.fromSessionId) },
            )
        }
    }
}

