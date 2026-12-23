package com.potatomotato.helm.ui.plans

import com.potatomotato.helm.data.HelmPlanMember
import com.potatomotato.helm.data.PlanStatus
import com.potatomotato.helm.ui.plans.PlanMembers.DetailLine
import com.potatomotato.helm.ui.plans.PlanMembers.RowClaim
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlanMembersTest {
    private val lead = HelmPlanMember("s1", "lead")
    private val second = HelmPlanMember("s2", "second")
    private val unnamed = HelmPlanMember("s3", null)

    @Test
    fun `one session is named alone on the row and gets no list in the detail`() {
        assertEquals(RowClaim("lead", others = 0), PlanMembers.rowClaim(listOf(lead), PlanStatus.Coding))
        assertEquals(emptyList<DetailLine>(), PlanMembers.detailLines(listOf(lead)))
    }

    @Test
    fun `three sessions show the lead and two others, and all three in order`() {
        val members = listOf(lead, unnamed, second)

        assertEquals(RowClaim("lead", others = 2), PlanMembers.rowClaim(members, PlanStatus.Coding))
        assertEquals(
            listOf(DetailLine("lead", true), DetailLine(null, false), DetailLine("second", false)),
            PlanMembers.detailLines(members),
        )
    }

    @Test
    fun `an unknown lead stays the lead and is not replaced by a named member`() {
        val members = listOf(unnamed, lead, second)

        assertEquals(RowClaim(null, others = 2), PlanMembers.rowClaim(members, PlanStatus.Review))
        assertEquals(DetailLine(null, true), PlanMembers.detailLines(members).first())
    }

    @Test
    fun `the row says nothing when nobody is on the plan or it is done`() {
        assertNull(PlanMembers.rowClaim(emptyList(), PlanStatus.Ready))
        assertNull(PlanMembers.rowClaim(listOf(lead, second), PlanStatus.Done))
    }
}
