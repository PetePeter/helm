package com.potatomotato.helm.ui.plans

import com.potatomotato.helm.ui.components.HelmIcons
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.ui.theme.HelmRadius
import kotlin.math.roundToInt
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import com.potatomotato.helm.R
import com.potatomotato.helm.data.CleanupState
import com.potatomotato.helm.ui.components.ConfirmDelete
import com.potatomotato.helm.ui.sequences.ClearAction
import com.potatomotato.helm.ui.sequences.LaneTools
import com.potatomotato.helm.data.HelmPlanSummary
import com.potatomotato.helm.data.HelmPlanSequence
import com.potatomotato.helm.data.PlanStatus
import com.potatomotato.helm.data.PlanWrite
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.HelmReferences
import com.potatomotato.helm.ui.components.CopyGlyphButton
import com.potatomotato.helm.ui.components.GlyphButton
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.components.HelmRow
import com.potatomotato.helm.ui.components.LoadBody
import com.potatomotato.helm.ui.components.LoadView
import com.potatomotato.helm.ui.components.Pill
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/**
 * The plan board — every plan of ONE scope, in its sequence lane.
 *
 * IT DOES NOT KNOW WHAT ITS SCOPE IS, and that is the whole design. The top
 * level points it at the selected project's canonical path; an open session
 * points it at its own working directory. Both hand it the same three already-
 * resolved things, so there is one board rather than a top-level one and an
 * in-session one drifting apart.
 *
 * [sequences] arrives as its own [LoadView] because the lanes are a SECOND call:
 * either answer can land first, and lanes that have not arrived must not hold
 * the plans back. A board with no lanes yet is the ungrouped board, which is a
 * correct — if temporary — reading of what is known.
 *
 * THE FRONTIER IS READ OFF THE ROWS, by [PlanStartability], because the rows
 * carry the dependency edges it needs — no second ask, and none of the rules
 * here: this file draws, those files decide.
 *
 * [collapsedLaneIds] and [onToggleLane] keep the folding OUTSIDE this composable.
 * Which lanes are shut is where the user is, like the open tab and the open
 * plan, so the caller holds it across rotation and both plan surfaces fold the
 * same lanes. A folded lane keeps its header — and its count, which is what
 * makes the fold readable rather than a list that lost rows.
 */
@Composable
internal fun PlanList(
    dirPath: String?,
    plans: LoadView<List<HelmPlanSummary>>,
    sequences: LoadView<List<HelmPlanSequence>>,
    collapsedLaneIds: Set<String>,
    onToggleLane: (String) -> Unit,
    onOpen: (HelmPlanSummary) -> Unit,
    onSpawn: (HelmPlanSummary) -> Unit,
    taskLinks: TaskLinks,
    onRefresh: () -> Unit,
    write: PlanWrite,
    onDismissWrite: () -> Unit,
    onCreate: (title: String, description: String, type: String?) -> Unit,
    lanes: LaneTools,
    cleanup: CleanupState,
    /** The form open anywhere; drawn here only when it was opened on this board. */
    openForm: PlanBoardForm?,
    onForm: (PlanBoardForm?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val form = openForm?.takeIf { it.dirPath == dirPath }
    val open = { kind: PlanBoardForm.Kind -> dirPath?.let { onForm(PlanBoardForm(kind, it)) } ?: Unit }
    var confirmingClear by rememberSaveable { mutableStateOf(false) }
    Box(modifier = modifier) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Above the LoadBody, not inside it, so an EMPTY board — exactly
            // where a first plan is wanted — still offers it.
            // One toolbar line: create plan, create sequence, clear — the board below keeps the height.
            Row(
                modifier = Modifier.padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
                horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GhostButton(stringResource(R.string.plans_toolbar_new_plan), { open(PlanBoardForm.Kind.Plan) }, Modifier.weight(1f), compact = true)
                GhostButton(stringResource(R.string.plans_toolbar_new_sequence), { open(PlanBoardForm.Kind.Sequence) }, Modifier.weight(1f), compact = true)
                ClearAction(cleanup, onClear = { confirmingClear = true }, modifier = Modifier.weight(1f))
            }
            PlanWriteLine(write, onDismissWrite)
            PlanBoard(plans, sequences, collapsedLaneIds, onToggleLane, onOpen, onSpawn, taskLinks, onRefresh, lanes.onOpenSequence, lanes.onMovePlan, Modifier.weight(1f))
        }
        if (form?.kind == PlanBoardForm.Kind.Sequence) {
            SequenceFormDialog(
                heading = stringResource(R.string.sequence_new_title),
                title = form.title,
                mission = form.text,
                onTitle = { onForm(form.copy(title = it)) },
                onMission = { onForm(form.copy(text = it)) },
                onSave = { onForm(null); lanes.onCreateSequence(form.title, form.text) },
                onCancel = { onForm(null) },
            )
        }
        val counts = (cleanup as? CleanupState.Ready)?.counts
        if (confirmingClear && counts != null) {
            val finishedPlans = pluralStringResource(
                R.plurals.sequence_clear_finished_plans,
                counts.donePlans,
                counts.donePlans,
            )
            val emptySequences = pluralStringResource(
                R.plurals.sequence_clear_empty_sequences,
                counts.emptySequences,
                counts.emptySequences,
            )
            ConfirmDelete(
                message = stringResource(R.string.sequence_clear_confirm, finishedPlans, emptySequences),
                confirmText = stringResource(R.string.sequence_clear_action),
                onConfirm = { confirmingClear = false; lanes.onClearUnused() },
                onCancel = { confirmingClear = false },
            )
        }
        if (form?.kind == PlanBoardForm.Kind.Plan) {
            NewPlanDialog(
                form = form,
                onChange = onForm,
                onCreate = { onForm(null); onCreate(form.title, form.text, form.type) },
                onCancel = { onForm(null) },
            )
        }
    }
}

@Composable
private fun PlanBoard(
    plans: LoadView<List<HelmPlanSummary>>,
    sequences: LoadView<List<HelmPlanSequence>>,
    collapsedLaneIds: Set<String>,
    onToggleLane: (String) -> Unit,
    onOpen: (HelmPlanSummary) -> Unit,
    onSpawn: (HelmPlanSummary) -> Unit,
    taskLinks: TaskLinks,
    onRefresh: () -> Unit,
    onEditLane: (HelmPlanSequence) -> Unit,
    onMovePlan: (HelmPlanSummary, String?) -> Unit,
    modifier: Modifier,
) {
    LoadBody(
        view = plans,
        loadingText = stringResource(R.string.plans_loading),
        emptyText = stringResource(R.string.plans_empty),
        isEmpty = { it.isEmpty() },
        onRefresh = onRefresh,
        modifier = modifier,
        refreshStrip = false,
    ) { rows ->
        val lanes = (sequences as? LoadView.Ready)?.data.orEmpty()
        val startableIds = PlanStartability.of(rows)
        PlanBuckets(
            buckets = PlanGrouping.group(rows, lanes, startableIds, keepEmptyLanes = true),
            startableIds = startableIds,
            collapsedLaneIds = collapsedLaneIds,
            onToggleLane = onToggleLane,
            onOpen = onOpen,
            onSpawn = onSpawn,
            taskLinks = taskLinks,
            onEditLane = onEditLane,
            onMovePlan = onMovePlan,
        )
    }
}

/**
 * The lanes and their rows. Long-press a row to lift it; the lane section under
 * the finger lights up and the drop reassigns the plan ([LaneDrop] decides where).
 */
@Composable
private fun PlanBuckets(
    buckets: List<PlanBucket>,
    startableIds: Set<String>,
    collapsedLaneIds: Set<String>,
    onToggleLane: (String) -> Unit,
    onOpen: (HelmPlanSummary) -> Unit,
    onSpawn: (HelmPlanSummary) -> Unit,
    taskLinks: TaskLinks,
    onEditLane: (HelmPlanSequence) -> Unit,
    onMovePlan: (HelmPlanSummary, String?) -> Unit,
) {
    val listState = rememberLazyListState()
    var dragging by remember { mutableStateOf<HelmPlanSummary?>(null) }
    var dragY by remember { mutableFloatStateOf(0f) }
    val edge = with(LocalDensity.current) { DRAG_EDGE.toPx() }
    fun visible() = listState.layoutInfo.visibleItemsInfo.map { LaneDrop.Item(it.key.toString(), it.offset, it.size) }
    val hoverLane = dragging?.let { LaneDrop.laneAt(visible(), dragY) }

    Box(modifier = Modifier.fillMaxSize()) {
        LazyColumn(state = listState, modifier = Modifier.fillMaxSize()) {
            for (bucket in buckets) {
                // The ungrouped bucket's header says so rather than being unlabelled:
                // an unheaded run of rows under the last lane reads as part of it.
                // It folds like any other, under a key no lane can collide with.
                val laneKey = bucket.sequence?.id ?: LaneDrop.UNGROUPED
                val collapsed = laneKey in collapsedLaneIds
                item(key = LaneDrop.HEADER_PREFIX + laneKey) {
                    LaneHeader(
                        sequence = bucket.sequence,
                        count = bucket.plans.size,
                        collapsed = collapsed,
                        onToggle = { onToggleLane(laneKey) },
                        onEdit = bucket.sequence?.let { lane -> { onEditLane(lane) } },
                        dropTarget = hoverLane == laneKey,
                    )
                }
                if (collapsed) continue
                for (plan in bucket.plans) {
                    item(key = plan.id) {
                        Box(
                            modifier = Modifier
                                .alpha(if (dragging?.id == plan.id) DRAGGED_ALPHA else 1f)
                                .pointerInput(plan.id) {
                                    detectDragGesturesAfterLongPress(
                                        onDragStart = { touch ->
                                            val top = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == plan.id }?.offset ?: 0
                                            dragY = top + touch.y
                                            dragging = plan
                                        },
                                        onDrag = { change, amount ->
                                            change.consume()
                                            dragY += amount.y
                                            // Near an edge the board scrolls under the still finger.
                                            val height = listState.layoutInfo.viewportSize.height
                                            when {
                                                dragY < edge -> listState.dispatchRawDelta(-AUTOSCROLL_STEP)
                                                dragY > height - edge -> listState.dispatchRawDelta(AUTOSCROLL_STEP)
                                            }
                                        },
                                        onDragEnd = {
                                            val target = LaneDrop.laneAt(visible(), dragY)
                                            if (target != null && LaneDrop.isMove(plan.sequenceId, target)) {
                                                onMovePlan(plan, LaneDrop.sequenceIdOf(target))
                                            }
                                            dragging = null
                                        },
                                        onDragCancel = { dragging = null },
                                    )
                                },
                        ) {
                            PlanRow(
                                plan = plan,
                                // Suggestions are outside the frontier while awaiting triage,
                                // so only ordinary unfinished plans get the blocked indicator.
                                blocked = shouldShowBlockedIndicator(plan.status, plan.id, startableIds),
                                onClick = { onOpen(plan) },
                                onSpawn = { onSpawn(plan) },
                                taskLinks = taskLinks,
                            )
                        }
                    }
                }
            }
        }
        // The lifted row's title follows the finger.
        dragging?.let { plan ->
            Text(
                text = plan.title,
                color = HelmColors.Txt,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .offset { IntOffset(0, dragY.roundToInt()) }
                    .padding(horizontal = HelmSpacing.Gutter)
                    .fillMaxWidth()
                    .background(HelmColors.Surface2, RoundedCornerShape(HelmRadius.Sm))
                    .border(HelmSize.Hairline, HelmColors.Accent, RoundedCornerShape(HelmRadius.Sm))
                    .padding(HelmSpacing.Md),
            )
        }
    }
}

/**
 * A lane's name, or the ungrouped tail's. [sequence] null means the tail.
 *
 * The WHOLE header is the control, not a small chevron beside it: a fold is a
 * coarse gesture and a thumb-sized target is the difference between tidying the
 * board and missing. The count stays visible while folded so a shut lane reads
 * as "eight plans hidden here" rather than as a lane that emptied.
 */
@Composable
private fun LaneHeader(
    sequence: HelmPlanSequence?,
    count: Int,
    collapsed: Boolean,
    onToggle: () -> Unit,
    onEdit: (() -> Unit)?,
    dropTarget: Boolean,
) {
    Column {
        Hairline(color = HelmColors.Separator)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (dropTarget) Modifier.background(HelmColors.Surface2) else Modifier)
                .heightIn(min = HelmSize.TouchTarget)
                .clickable(
                    // The label is what a screen reader announces for the tap,
                    // which is the only place the fold names itself.
                    onClickLabel = stringResource(
                        if (collapsed) R.string.plans_lane_expand else R.string.plans_lane_collapse,
                    ),
                    onClick = onToggle,
                )
                .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
        ) {
            Text(
                text = if (collapsed) CARET_CLOSED else CARET_OPEN,
                color = HelmColors.Faint,
                style = MaterialTheme.typography.labelMedium,
            )
            Text(
                text = (sequence?.title ?: stringResource(R.string.plans_ungrouped)).uppercase(),
                color = HelmColors.Faint,
                style = MaterialTheme.typography.labelSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = count.toString(),
                color = HelmColors.Faint,
                style = MaterialTheme.typography.labelMedium,
            )
            // Opens the lane's detail (mission, edit, archive) — the old Sequences tab's row.
            onEdit?.let {
                Text(
                    text = stringResource(R.string.plans_lane_edit_glyph),
                    color = HelmColors.Dim,
                    style = MaterialTheme.typography.labelLarge,
                    modifier = Modifier.clickable(onClick = it).padding(HelmSpacing.Sm),
                )
            }
        }
    }
}

@Composable
private fun PlanRow(
    plan: HelmPlanSummary,
    blocked: Boolean,
    onClick: () -> Unit,
    onSpawn: () -> Unit,
    taskLinks: TaskLinks,
) {
    HelmRow(
        title = plan.title,
        onClick = onClick,
        // The row's actions ride on line 2, not the right edge: on a phone the
        // right edge is where the title needs its width.
        subtitle = {
            Column {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
                ) {
                    // A plan with no P-00xx name yet shows none: the human id is
                    // the desktop's to mint, and inventing one here would put a
                    // label on screen no other surface would agree with.
                    plan.humanId?.takeIf { it.isNotBlank() }?.let { humanId ->
                        Text(
                            text = humanId,
                            color = HelmColors.Dim,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    // T-shirt size, read-only: sizing is set on the desktop or by an AI.
                    plan.size?.takeIf { it.isNotBlank() }?.let { size ->
                        Text(
                            text = size,
                            color = HelmColors.Dim,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    // The plan's own state, always. "Ready to start" (no unmet
                    // prerequisites) read as a state and hid the real one.
                    Pill(text = stringResource(plan.status.labelRes), color = plan.status.pillColor)
                    if (blocked) {
                        Text(
                            text = stringResource(R.string.plans_blocked),
                            color = HelmColors.Danger,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    // Who is on it. Once a plan is done, the claim no longer matters.
                    val claim = PlanMembers.rowClaim(plan.members, plan.status)
                    val shared = claim != null && claim.others > 0
                    if (claim != null) ClaimText(claim, modifier = Modifier.weight(1f, fill = shared))
                    // A shared claim takes the spacer's share too: name and count need the width.
                    if (!shared) Spacer(modifier = Modifier.weight(1f))
                    CopyGlyphButton(text = HelmReferences.plan(plan))
                    // Its own target, beside copy: spawning is not opening the plan.
                    GlyphButton(
                        icon = HelmIcons.Terminal,
                        description = stringResource(R.string.plans_spawn_description),
                        onClick = onSpawn,
                    )
                }
                // An operator task says who is on it, what it waits on, and when
                // the operator looks again — the row IS the follow-up.
                plan.task?.let { TaskLine(it, taskLinks) }
            }
        },
    )
}

/** The lead's name, and "+2" for the others. Two texts, so a long name shortens and the count stays. */
@Composable
private fun ClaimText(claim: PlanMembers.RowClaim, modifier: Modifier) {
    val unnamed = if (claim.others == 0) R.string.plans_claimed else R.string.plan_member_unknown
    Row(modifier = modifier, horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs)) {
        Text(
            text = claim.leadName ?: stringResource(unnamed),
            color = HelmColors.State.Active,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        if (claim.others > 0) {
            Text(
                text = stringResource(R.string.plans_claimed_others, claim.others),
                color = HelmColors.State.Active,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
            )
        }
    }
}

/** Suggested plans wait for triage; being off the startable frontier does not mean they are blocked. */
internal fun shouldShowBlockedIndicator(
    status: PlanStatus,
    planId: String,
    startableIds: Set<String>,
): Boolean = status != PlanStatus.Done &&
    status != PlanStatus.Suggested &&
    planId !in startableIds

/** The fold's own marker: pointing right is shut, pointing down is open. */
private const val CARET_CLOSED = "›"
private const val CARET_OPEN = "⌄"

/** The ungrouped bucket has no id, so the list key needs one that is not a lane's. */
private val DRAG_EDGE = 56.dp
private const val AUTOSCROLL_STEP = 24f
private const val DRAGGED_ALPHA = 0.4f
