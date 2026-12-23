package com.potatomotato.helm.ui.plans

import com.potatomotato.helm.data.HelmPlanMember
import com.potatomotato.helm.data.PlanStatus

/**
 * PlanMembers — what the board and the detail screen say about who is on a plan.
 *
 * PURE KOTLIN, no Compose and no Android, for the reason [PlanFields] is: the
 * decisions are in what gets shown, and a test cannot reach a `@Composable`.
 * An unknown name stays null here so the composable can say it in words; the
 * session id is never offered as a stand-in.
 */
object PlanMembers {

    /** The board row's claim: the lead, and how many others are on the plan with it. */
    data class RowClaim(val leadName: String?, val others: Int)

    /** Null when nobody is on it, or when the plan is done and the claim no longer matters. */
    fun rowClaim(members: List<HelmPlanMember>, status: PlanStatus): RowClaim? {
        if (status == PlanStatus.Done) return null
        val lead = members.firstOrNull() ?: return null
        return RowClaim(leadName = lead.name, others = members.size - 1)
    }

    /** One line of the detail screen's "On this plan". */
    data class DetailLine(val name: String?, val isLead: Boolean)

    /** Everyone, in the desktop's order. Empty unless the plan is shared: one session has no list to show. */
    fun detailLines(members: List<HelmPlanMember>): List<DetailLine> {
        if (members.size < 2) return emptyList()
        return members.mapIndexed { index, member -> DetailLine(member.name, isLead = index == 0) }
    }
}
