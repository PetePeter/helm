package com.potatomotato.helm.ui.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import com.potatomotato.helm.R
import com.potatomotato.helm.data.ContextHistory
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.ui.rememberEtaNow
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/** One grouped row renderer for the session list and tablet session picker. */
@Composable
internal fun SessionRowsContent(
    sessions: List<HelmSession>,
    unread: Map<String, Int>,
    contextHistories: Map<String, ContextHistory>,
    collapsedGroups: Set<String>,
    selectedId: String?,
    onToggleGroup: (String) -> Unit,
    /** A session's id, or a huddle's stop id ([SessionRows.huddleKey]). */
    onOpen: (String) -> Unit,
    onLongPress: (HelmSession) -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
    /** The desktop's factory summaries: the FM and SM rows' progress bars. */
    factories: List<FactorySummary> = emptyList(),
    /** What scrolls above the first row, if anything. */
    top: (@Composable () -> Unit)? = null,
    /** Pass one that outlives this list to come back to the same place. */
    listState: LazyListState = rememberLazyListState(),
) {
    val rows = remember(sessions, collapsedGroups) { SessionRows.build(sessions, collapsedGroups) }
    // The rows' places in the lazy list count what is above them.
    val before = if (top == null) 0 else 1
    val etas = remember(rows) { rows.mapNotNull { (it as? RowEntry.Session)?.session?.eta } }
    val nowMs = rememberEtaNow(etas)
    // Before the next measure, while the layout info still tells what was on
    // screen: also when the list returns after its rows changed out of sight.
    SideEffect {
        val visible = listState.layoutInfo.visibleItemsInfo.map { SessionListPlace.VisibleRow(it.index, it.key) }
        val keys = List(before) { TOP_KEY } + rows.map { it.listKey }
        val offset = listState.firstVisibleItemScrollOffset
        SessionListPlace.correction(visible, offset, keys)
            ?.let { listState.requestScrollToItem(it, offset) }
    }
    LaunchedEffect(selectedId, rows, before) {
        rows.indexOfFirst { it.isAt(selectedId) }
            .takeIf { it >= 0 }
            ?.let { listState.animateScrollToItem(it + before) }
    }

    LazyColumn(state = listState, modifier = modifier.fillMaxSize().background(HelmColors.Bg)) {
        top?.let { item(key = TOP_KEY) { Column { it() } } }
        for (entry in rows) {
            when (entry) {
                is RowEntry.Header -> item(key = entry.listKey) {
                    ProjectHeader(entry.label, entry.collapsed, entry.count) { onToggleGroup(entry.key) }
                }

                is RowEntry.Session -> item(key = entry.listKey) {
                    SessionRow(
                        session = entry.session,
                        unreadCount = unread[entry.session.id] ?: 0,
                        context = if (compact) null else contextHistories[entry.session.id],
                        nowMs = nowMs,
                        selected = entry.isAt(selectedId),
                        compact = compact,
                        depth = entry.depth,
                        role = entry.role,
                        progress = if (compact) null else SessionProgress.of(entry.session, factories, nowMs),
                        onClick = { onOpen(entry.listKey) },
                        onLongClick = { onLongPress(entry.session) },
                    )
                }

                is RowEntry.Huddle -> item(key = entry.listKey) {
                    HuddleRow(
                        row = entry,
                        unreadCount = entry.unread(unread),
                        nowMs = nowMs,
                        selected = entry.isAt(selectedId),
                        compact = compact,
                        onOpen = { onOpen(entry.listKey) },
                    )
                }
            }
        }
    }
}

private const val TOP_KEY = "top"

/** Whether [selectedId], a session or a stop, is this row. */
private fun RowEntry.isAt(selectedId: String?): Boolean = when (this) {
    is RowEntry.Header -> false
    is RowEntry.Session -> listKey == selectedId
    is RowEntry.Huddle -> listKey == selectedId || workers.any { it.id == selectedId }
}

@Composable
private fun ProjectHeader(label: String, collapsed: Boolean, count: Int, onToggle: () -> Unit) {
    Column {
        Hairline(color = HelmColors.Separator)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = HelmSize.TouchTarget)
                .clickable(onClick = onToggle)
                .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
        ) {
            Text(
                text = label.uppercase(),
                color = HelmColors.Faint,
                style = MaterialTheme.typography.labelSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (collapsed) {
                Text(
                    text = pluralStringResource(R.plurals.sessions_group_count, count, count),
                    color = HelmColors.Faint,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
            Text(
                text = stringResource(if (collapsed) R.string.group_collapsed_glyph else R.string.group_expanded_glyph),
                color = HelmColors.Faint,
                style = MaterialTheme.typography.labelMedium,
            )
        }
    }
}
