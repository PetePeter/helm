package com.potatomotato.helm.ui.factory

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
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.FactoryAsk
import com.potatomotato.helm.data.FactorySummary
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
)

/**
 * The reduced Factory page: one block per factory (name, sequences done, bar),
 * with that factory's open asks directly beneath it.
 */
@Composable
internal fun FactoryScreen(factories: List<FactorySummary>, actions: FactoryActions, focusFactoryId: String? = null) {
    if (factories.isEmpty()) {
        LoadNote(stringResource(R.string.factory_empty))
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
            FactoryBlock(factory, actions)
        }
    }
}

@Composable
private fun FactoryBlock(factory: FactorySummary, actions: FactoryActions) {
    val fm = factory.fmSessionId
    Column(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (fm != null) Modifier.clickable { actions.onOpenSession(fm) } else Modifier)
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
                Text(
                    text = stringResource(R.string.factory_sequences, factory.sequencesDone, factory.sequencesTotal),
                    color = HelmColors.Dim,
                    style = MaterialTheme.typography.labelMedium,
                )
                Spacer(Modifier.weight(1f))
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
            LinearProgressIndicator(
                progress = { FactoryPage.progress(factory) },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(HelmSpacing.Xs)
                    .clip(RoundedCornerShape(HelmRadius.Pill)),
                color = HelmColors.Accent,
                trackColor = HelmColors.Surface2,
                gapSize = 0.dp,
                drawStopIndicator = {},
            )
        }
        factory.asks.forEach { AskCard(it, actions) }
        Hairline(color = HelmColors.Separator)
    }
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

