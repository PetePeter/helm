@file:OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)

package com.potatomotato.helm.ui.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.basicMarquee
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import com.potatomotato.helm.R
import com.potatomotato.helm.data.SessionAlert
import com.potatomotato.helm.data.nameBesideTitle
import com.potatomotato.helm.ui.components.CONTEXT_RING_SIZE
import com.potatomotato.helm.ui.components.ContextRingButton
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/**
 * A huddle's workers as one row. It stands for several sessions, so a long press opens the shared
 * chat like a tap: one worker's actions here would be a guess at which one is meant.
 */
@Composable
internal fun HuddleRow(
    row: RowEntry.Huddle,
    unreadCount: Int,
    nowMs: Long,
    selected: Boolean,
    compact: Boolean,
    onOpen: () -> Unit,
) {
    val badge = SessionRows.unreadBadgeLabel(unreadCount)
    Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = HelmSize.TouchTarget)
                .background(if (selected) HelmColors.Surface2 else HelmColors.Bg)
                .combinedClickable(onClick = onOpen, onLongClick = onOpen)
                .padding(horizontal = if (compact) COMPACT_GUTTER else HelmSpacing.Gutter, vertical = HelmSpacing.Md)
                .padding(start = (if (compact) COMPACT_DEPTH_INDENT else DEPTH_INDENT) * row.depth),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(if (compact) HelmSpacing.Xs else HelmSpacing.Md),
        ) {
            ContextRingButton(state = row.activity, history = null, size = if (compact) COMPACT_RING_SIZE else CONTEXT_RING_SIZE)
            Column(modifier = Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = row.record.title,
                        color = HelmColors.Txt,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = if (compact) Modifier.weight(1f) else Modifier.weight(1f).basicMarquee(),
                    )
                    if (!compact) {
                        Text(
                            text = SessionRowText.relativeTime(row.lastActiveAtEpochMs, nowMs).orEmpty(),
                            color = HelmColors.Faint,
                            style = MaterialTheme.typography.labelMedium,
                            maxLines = 1,
                            textAlign = TextAlign.End,
                            modifier = Modifier.width(AGE_SLOT),
                        )
                    }
                }
                Text(
                    text = stringResource(R.string.plan_chat_huddle, row.workers.size),
                    color = HelmColors.Faint,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                // On its own line: a long title must not hide who needs a look.
                val alerts = row.workers.mapNotNull { worker ->
                    worker.alerts(nowMs).firstOrNull()?.let { stringResource(it.sentence, nameBesideTitle(worker.name, row.record.title)) }
                }
                if (alerts.isNotEmpty()) {
                    Text(
                        text = alerts.joinToString(" · "),
                        color = HelmColors.CacheWarn,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            badge?.let { SessionUnreadBadge(it, compact = compact) }
        }
        Hairline(color = HelmColors.Separator)
    }
}

private val SessionAlert.sentence: Int
    get() = when (this) {
        SessionAlert.AwaitsAnswer -> R.string.huddle_awaits_answer
        SessionAlert.OutOfQuota -> R.string.huddle_out_of_quota
        SessionAlert.Frozen -> R.string.huddle_frozen
    }
