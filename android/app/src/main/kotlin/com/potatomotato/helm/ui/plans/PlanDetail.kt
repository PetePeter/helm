package com.potatomotato.helm.ui.plans

import com.potatomotato.helm.ui.components.HelmIcons
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.ui.res.stringResource
import com.potatomotato.helm.R
import com.potatomotato.helm.data.HelmPlan
import com.potatomotato.helm.data.HelmPlanSequence
import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.PlanStatus
import com.potatomotato.helm.data.PlanWrite
import com.potatomotato.helm.ui.components.ConfirmDelete
import com.potatomotato.helm.ui.components.GlyphButton
import com.potatomotato.helm.ui.components.DetailFieldBlock
import com.potatomotato.helm.ui.components.LoadBody
import com.potatomotato.helm.ui.components.LoadView
import com.potatomotato.helm.ui.components.Pill
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing

/** One plan, in full. Scope-blind like [PlanList], so both surfaces open the same screen. */
@Composable
fun PlanDetail(
    plan: LoadView<HelmPlan>,
    onRefresh: () -> Unit,
    actions: PlanDetailActions,
    modifier: Modifier = Modifier,
) {
    var dialog by rememberSaveable { mutableStateOf<PlanDialog?>(null) }
    val shownPlan = (plan as? LoadView.Ready)?.data
    Box(modifier = modifier) {
        Column(modifier = Modifier.fillMaxSize()) {
            PlanWriteLine(actions.write, actions.onDismissWrite)
            PlanBody(plan, onRefresh, actions, onDialog = { dialog = it }, modifier = Modifier.weight(1f))
        }
        if (shownPlan != null) {
            PlanDialogs(dialog, shownPlan, actions, close = { dialog = null })
        }
    }
}
/**
 * Everything the detail screen can WRITE (P-0812), handed in as one bundle so
 * the screen stays scope-blind: the caller knows the directory and the client,
 * this file knows only which button was pressed.
 */
class PlanDetailActions(
    val lanes: List<HelmPlanSequence>,
    val capabilities: Capabilities,
    val write: PlanWrite,
    val onDismissWrite: () -> Unit,
    val onEdit: (title: String, description: String) -> Unit,
    val onSetState: (PlanStatus) -> Unit,
    val onAcceptSuggestion: () -> Unit,
    val onRejectSuggestion: () -> Unit,
    val onComplete: (documentation: String) -> Unit,
    val onReopen: () -> Unit,
    val onAssign: (sequenceId: String?) -> Unit,
    val onDelete: () -> Unit,
)

/** Which form is open over the plan. Saveable so rotation keeps the user mid-question. */
enum class PlanDialog { Edit, Complete, Assign, Delete, RejectSuggestion }

@Composable
private fun PlanDialogs(dialog: PlanDialog?, plan: HelmPlan, actions: PlanDetailActions, close: () -> Unit) {
    // Each form closes on submit: the verdict is the write line's to say, and a
    // form left open over a refused write would read as "still saving".
    when (dialog) {
        null -> Unit
        PlanDialog.Edit -> EditPlanDialog(
            initialTitle = plan.title,
            initialDescription = plan.description,
            onSave = { title, description -> close(); actions.onEdit(title, description) },
            onCancel = close,
        )
        PlanDialog.Complete -> CompletePlanDialog(
            onComplete = { documentation -> close(); actions.onComplete(documentation) },
            onCancel = close,
        )
        PlanDialog.Assign -> AssignLaneDialog(
            lanes = actions.lanes,
            currentLaneId = plan.sequenceId,
            onPick = { laneId -> close(); if (laneId != plan.sequenceId) actions.onAssign(laneId) },
            onCancel = close,
        )
        PlanDialog.Delete -> ConfirmDelete(
            message = stringResource(R.string.plan_confirm_archive, plan.title),
            confirmText = stringResource(R.string.plan_confirm_archive_yes),
            onConfirm = { close(); actions.onDelete() },
            onCancel = close,
        )
        PlanDialog.RejectSuggestion -> ConfirmDelete(
            message = stringResource(R.string.plan_reject_confirmation, plan.title),
            onConfirm = { close(); actions.onRejectSuggestion() },
            onCancel = close,
            confirmText = stringResource(R.string.plan_reject_confirm_yes),
        )
    }
}

@Composable
private fun PlanBody(
    plan: LoadView<HelmPlan>,
    onRefresh: () -> Unit,
    actions: PlanDetailActions,
    onDialog: (PlanDialog) -> Unit,
    modifier: Modifier,
) {
    LoadBody(
        view = plan,
        loadingText = stringResource(R.string.plan_detail_loading),
        emptyText = stringResource(R.string.plan_detail_loading),
        // A plan that arrived is never empty — it has at least a title. The
        // empty branch exists for the list surfaces; here it cannot be reached.
        isEmpty = { false },
        onRefresh = onRefresh,
        modifier = modifier,
    ) { shown ->
        val fields = PlanFields.of(shown)
        val members = PlanMembers.detailLines(shown.members)
        LazyColumn(modifier = Modifier.fillMaxSize()) {
            item(key = "head") { PlanHead(shown) }
            item(key = "actions") { PlanActionRow(shown.status, actions, onDialog) }
            if (members.isNotEmpty()) item(key = "members") { PlanMembersBlock(members) }
            items(fields.size) { index -> DetailFieldBlock(fields[index]) }
        }
    }
}

/**
 * The plan's write affordances, under its heading. State moves come from
 * [PlanStateActions] so only moves the desktop accepts are offered; the ones
 * that need no input fire at once, Done opens the documentation form.
 * Wrapping because a phone cannot fit every move and every glyph on one line.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PlanActionRow(status: PlanStatus, actions: PlanDetailActions, onDialog: (PlanDialog) -> Unit) {
    FlowRow(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = HelmSpacing.Gutter),
        horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
        verticalArrangement = Arrangement.Center,
    ) {
        for (move in PlanStateActions.available(status, actions.capabilities)) {
            StateMoveChip(move) {
                when (move) {
                    PlanStateAction.Accept -> actions.onAcceptSuggestion()
                    PlanStateAction.Reject -> onDialog(PlanDialog.RejectSuggestion)
                    PlanStateAction.Planning -> actions.onSetState(PlanStatus.Planning)
                    PlanStateAction.Ready -> actions.onSetState(PlanStatus.Ready)
                    PlanStateAction.Done -> onDialog(PlanDialog.Complete)
                    PlanStateAction.Reopen -> actions.onReopen()
                }
            }
        }
        GlyphButton(
            icon = HelmIcons.Pencil,
            description = stringResource(R.string.plan_action_edit),
            onClick = { onDialog(PlanDialog.Edit) },
        )
        GlyphButton(
            icon = HelmIcons.Person,
            description = stringResource(R.string.plan_assign_title),
            onClick = { onDialog(PlanDialog.Assign) },
        )
        if (status != PlanStatus.Suggested) {
            GlyphButton(
                icon = HelmIcons.Archive,
                description = stringResource(R.string.plan_action_archive),
                onClick = { onDialog(PlanDialog.Delete) },
            )
        }
    }
}

/** A state move, worn as the pill of the state it moves TO so the target is recognisable at a glance. */
@Composable
private fun StateMoveChip(move: PlanStateAction, onClick: () -> Unit) {
    val (label, color) = when (move) {
        PlanStateAction.Accept -> stringResource(R.string.plan_accept_suggestion) to HelmColors.Accent
        PlanStateAction.Reject -> stringResource(R.string.plan_reject_suggestion) to HelmColors.Danger
        PlanStateAction.Planning -> stringResource(R.string.plan_move_to, stringResource(PlanStatus.Planning.labelRes)) to PlanStatus.Planning.pillColor
        PlanStateAction.Ready -> stringResource(R.string.plan_move_to, stringResource(PlanStatus.Ready.labelRes)) to PlanStatus.Ready.pillColor
        PlanStateAction.Done -> stringResource(R.string.plan_move_to, stringResource(PlanStatus.Done.labelRes)) to HelmColors.Accent
        PlanStateAction.Reopen -> stringResource(R.string.plan_action_reopen) to HelmColors.Accent
    }
    Box(
        modifier = Modifier
            .heightIn(min = HelmSize.TouchTarget)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Pill(text = label, color = color)
    }
}

/** Everyone on a shared plan, laid out as [DetailFieldBlock] lays out a field. */
@Composable
private fun PlanMembersBlock(members: List<PlanMembers.DetailLine>) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
    ) {
        Text(
            text = stringResource(R.string.plan_members_title),
            color = HelmColors.Faint,
            style = MaterialTheme.typography.labelSmall,
        )
        for (member in members) {
            Row(
                modifier = Modifier.padding(top = HelmSpacing.Xs),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
            ) {
                Text(
                    text = member.name ?: stringResource(R.string.plan_member_unknown),
                    color = HelmColors.Txt,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (member.isLead) {
                    Pill(text = stringResource(R.string.plan_member_lead), color = HelmColors.State.Active)
                }
            }
        }
    }
}

/** The heading: the title, with the status pill that the list row also wears. */
@Composable
private fun PlanHead(plan: HelmPlan) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Md),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
    ) {
        Text(
            text = plan.title,
            color = HelmColors.Txt,
            style = MaterialTheme.typography.titleLarge,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            Pill(text = stringResource(plan.status.labelRes), color = plan.status.pillColor)
        }
    }
}
