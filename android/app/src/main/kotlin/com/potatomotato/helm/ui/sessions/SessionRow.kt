@file:OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)

package com.potatomotato.helm.ui.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.basicMarquee
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.ContextHistory
import com.potatomotato.helm.data.FactoryMembership
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.ui.components.CONTEXT_RING_SIZE
import com.potatomotato.helm.ui.components.ContextRingButton
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

@Composable
fun SessionRow(
    session: HelmSession,
    unreadCount: Int,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    nowMs: Long,
    selected: Boolean = false,
    context: ContextHistory? = null,
    compact: Boolean = false,
    /** Tree depth inside a factory group; 0 everywhere else. */
    depth: Int = 0,
    /** The factory role badge; null outside a factory group. */
    role: FactoryRole? = null,
    /** The row's bar (SessionProgress.of); null = none. */
    progress: SessionProgress? = null,
) {
    val badge = SessionRows.unreadBadgeLabel(unreadCount)

    Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = HelmSize.TouchTarget)
                .background(if (selected) HelmColors.Surface2 else HelmColors.Bg)
                // Long-press opens the control sheet without entering the thread —
                // close and compact are list-level questions, not thread-level ones.
                .combinedClickable(onClick = onClick, onLongClick = onLongClick)
                .padding(horizontal = if (compact) COMPACT_GUTTER else HelmSpacing.Gutter, vertical = HelmSpacing.Md)
                .padding(start = (if (compact) COMPACT_DEPTH_INDENT else DEPTH_INDENT) * depth),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(if (compact) HelmSpacing.Xs else HelmSpacing.Md),
        ) {
            ContextRingButton(
                state = session.activity,
                history = context,
                quotaUsage = session.quotaUsage,
                size = if (compact) COMPACT_RING_SIZE else CONTEXT_RING_SIZE,
            )
            if (compact) {
                // At 320dp, the 58% picker is 186dp; this layout leaves about 122dp for the name with a badge.
                role?.let { FactoryRolePill(it) }
                Text(
                    text = session.name,
                    color = HelmColors.Txt,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                badge?.let { SessionUnreadBadge(it, compact = true) }
            } else {
                val labels = SessionRowText.Labels(
                    working = stringResource(R.string.sessions_sub_working),
                    waiting = stringResource(R.string.sessions_sub_waiting),
                    idle = stringResource(R.string.sessions_sub_idle),
                )
                val age = SessionRowText.relativeTime(session.lastActiveAtEpochMs, nowMs)
                val eta = SessionRowText.etaLabel(session.eta, nowMs)
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
                    ) {
                        role?.let { FactoryRolePill(it) }
                        Text(
                            text = session.name,
                            color = HelmColors.Txt,
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            // Never wrap: a two-line row breaks the list's rhythm. A name too
                            // long for the row tickers instead of clipping.
                            modifier = Modifier.weight(1f).basicMarquee(),
                        )
                        // Optional extras take room only when present; the name gets the rest.
                        eta?.takeIf { progress !is SessionProgress.EtaLeft && progress !is SessionProgress.EtaOver }?.let {
                            Text(
                                text = stringResource(
                                    if (it.overdue) R.string.sessions_eta_row_overdue else R.string.sessions_eta_row_remaining,
                                    it.minutes,
                                ),
                                color = if (it.overdue) HelmColors.CacheWarn else HelmColors.Accent,
                                style = MaterialTheme.typography.labelMedium,
                                maxLines = 1,
                            )
                        }
                        session.statusIcons(nowMs).takeIf { it.isNotEmpty() }?.let {
                            Text(text = it, style = MaterialTheme.typography.labelMedium, maxLines = 1)
                        }
                        session.factory?.let { FactoryMarkers(it) }
                        if (session.retiring) {
                            Text(
                                text = stringResource(R.string.session_retiring_glyph),
                                color = HelmColors.Danger,
                                style = MaterialTheme.typography.labelMedium,
                                maxLines = 1,
                            )
                        }
                        // Age keeps a fixed width so times line up down the list.
                        Text(
                            text = age.orEmpty(),
                            color = HelmColors.Faint,
                            style = MaterialTheme.typography.labelMedium,
                            maxLines = 1,
                            textAlign = TextAlign.End,
                            modifier = Modifier.width(AGE_SLOT),
                        )
                    }
                    Text(
                        text = SessionRowText.detailLine(
                            status = SessionRowText.subLine(
                                activity = session.activity,
                                cliTypeName = session.cliTypeName,
                                // The age has its own column; repeating it here said it twice.
                                age = null,
                                labels = labels,
                            ),
                            branch = session.gitBranch?.let { stringResource(R.string.sessions_git_branch, it) },
                            mission = session.mission,
                        ),
                        color = HelmColors.Faint,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    progress?.let { ProgressLine(it) }
                }
                // Unread chat is a count badge, not a sub-line word: findable without
                // reading anything. Takes no room when there is nothing unread.
                badge?.let { SessionUnreadBadge(it) }
            }
        }
        Hairline(color = HelmColors.Separator)
    }
}

/** Managers talk to the user, so their pill wears the accent; everyone else stays quiet. */
@Composable
private fun FactoryRolePill(role: FactoryRole) {
    val shape = RoundedCornerShape(HelmRadius.Pill)
    Text(
        text = role.tag,
        color = if (role.opensChat) HelmColors.Accent else HelmColors.Dim,
        style = MaterialTheme.typography.labelSmall,
        maxLines = 1,
        modifier = Modifier
            .clip(shape)
            .background(if (role.opensChat) HelmColors.AccentTint else HelmColors.Surface2)
            .border(HelmSize.Hairline, if (role.opensChat) HelmColors.Accent else HelmColors.Line, shape)
            .padding(horizontal = HelmSpacing.Sm, vertical = HelmSpacing.Xs),
    )
}

/** An open question to the user, and a role the CLI does not fully enforce. */
@Composable
private fun FactoryMarkers(membership: FactoryMembership) {
    if (membership.surfaced) {
        val label = stringResource(R.string.factory_surfaced)
        Text(
            text = stringResource(R.string.factory_surfaced_glyph),
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            modifier = Modifier.semantics { contentDescription = label },
        )
    }
    val warning = when (membership.roleEnforcement) {
        "partial" -> R.string.factory_enforcement_partial
        "none" -> R.string.factory_enforcement_none
        else -> null
    }
    warning?.let {
        val label = stringResource(it)
        Text(
            text = stringResource(R.string.factory_enforcement_warning_glyph),
            color = HelmColors.CacheWarn,
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            modifier = Modifier.semantics { contentDescription = label },
        )
    }
}

@Composable
private fun SessionUnreadBadge(label: String, compact: Boolean = false) {
    Text(
        text = label,
        color = HelmColors.OnAccent,
        style = MaterialTheme.typography.labelSmall,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = (if (compact) Modifier.widthIn(max = COMPACT_BADGE_MAX_WIDTH) else Modifier)
            .clip(RoundedCornerShape(HelmRadius.Pill))
            .background(HelmColors.Accent)
            .padding(
                horizontal = if (compact) COMPACT_BADGE_GUTTER else HelmSpacing.Sm,
                vertical = HelmSpacing.Xs,
            ),
    )
}

private val AGE_SLOT = 32.dp
private val COMPACT_GUTTER = 4.dp
private val DEPTH_INDENT = 16.dp
private val COMPACT_DEPTH_INDENT = 8.dp
private val COMPACT_RING_SIZE = 20.dp
private val COMPACT_BADGE_GUTTER = 2.dp
private val COMPACT_BADGE_MAX_WIDTH = 28.dp

/** Thin bar plus its label under the row's sub-line: accent, or danger once an ETA is overrun. */
@Composable
private fun ProgressLine(progress: SessionProgress) {
    val over = progress is SessionProgress.EtaOver
    val label = when (progress) {
        is SessionProgress.Sequences -> stringResource(R.string.sessions_progress_sequences, progress.done, progress.total)
        is SessionProgress.Plans -> stringResource(R.string.factory_sequences, progress.done, progress.total)
        is SessionProgress.EtaLeft -> stringResource(R.string.factory_eta_left, progress.minutes)
        is SessionProgress.EtaOver -> stringResource(R.string.factory_eta_over, progress.minutes)
    }
    Row(
        modifier = Modifier.padding(top = HelmSpacing.Xs),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        androidx.compose.material3.LinearProgressIndicator(
            progress = { progress.fraction },
            modifier = Modifier
                .weight(1f)
                .height(HelmSpacing.Xs)
                .clip(androidx.compose.foundation.shape.RoundedCornerShape(com.potatomotato.helm.ui.theme.HelmRadius.Pill)),
            color = if (over) HelmColors.Danger else HelmColors.Accent,
            trackColor = HelmColors.Surface2,
            gapSize = 0.dp,
            drawStopIndicator = {},
        )
        Text(
            text = label,
            color = if (over) HelmColors.Danger else HelmColors.Dim,
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
        )
    }
}
