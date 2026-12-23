package com.potatomotato.helm.ui.factory

import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.FactoryMember
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.FactorySequence
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.ui.components.SessionState
import com.potatomotato.helm.ui.sessions.SessionProgress

/** The Factory page's pure rules: what the badge counts, which block leads, how full a bar is. */
internal object FactoryPage {
    /** The dropdown badge: every ask still waiting on the user, across all factories. */
    fun openAsks(factories: List<FactorySummary>): Int = factories.sumOf { it.asks.size }

    /** Factories waiting on the user lead, so an ask is never below the fold; then by name. */
    fun ordered(factories: List<FactorySummary>): List<FactorySummary> =
        factories.sortedWith(compareBy<FactorySummary> { it.asks.isEmpty() }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name })

    /** A sequence's plans done over total; a sequence with no plans reads empty, not full. */
    fun progress(sequence: FactorySequence): Float =
        if (sequence.total <= 0) 0f else (sequence.done.toFloat() / sequence.total).coerceIn(0f, 1f)

    /** Managers (FM, then SMs) for the detail's top rows. */
    fun managers(factory: FactorySummary): List<FactoryMember> =
        factory.members.filter { it.role == FactoryRole.FactoryManager } +
            factory.members.filter { it.role == FactoryRole.SequenceManager }

    /** Everyone else: workers, reviewers, ad-hoc members, by plan id so a plan's worker and reviewer sit together. */
    fun workers(factory: FactorySummary): List<FactoryMember> =
        factory.members.filter { it.role != FactoryRole.FactoryManager && it.role != FactoryRole.SequenceManager }
            .sortedWith(compareBy(nullsLast()) { it.planId })

    /** The factory row's one-line activity: busy workers over all workers. */
    fun activeWorkers(factory: FactorySummary): Pair<Int, Int> =
        workers(factory).let { all -> all.count { it.activity == SessionState.Active } to all.size }

    /** What the header's switch does when tapped. */
    enum class Switch { Pause, Resume }

    /**
     * The switch to offer, or null for none: an older desktop does not say whether the factory is
     * paused, and a phone whose list lacks the tool would only be refused. An unanswered permission
     * is no reason to hide it; a refusal is then said in words.
     */
    fun switch(factory: FactorySummary, capabilities: Capabilities): Switch? = when {
        factory.paused == null -> null
        capabilities is Capabilities.Known && SET_PAUSED_TOOL !in capabilities.tools -> null
        factory.paused -> Switch.Resume
        else -> Switch.Pause
    }

    private const val SET_PAUSED_TOOL = "factory_set_paused"

    /** Where a member stands against its estimate. */
    sealed interface Eta {
        /** [fraction] of the window used; [minutes] left (rounded up). */
        data class Left(val fraction: Float, val minutes: Long) : Eta
        /** Past the estimate by [minutes] (at least 1). */
        data class Over(val minutes: Long) : Eta
        /** No estimate; idle for [idleMinutes] when the last activity is known. */
        data class None(val idleMinutes: Long?) : Eta
    }

    fun eta(member: FactoryMember, nowMs: Long): Eta =
        when (val p = SessionProgress.eta(member.etaStartedAtEpochMs, member.etaAtEpochMs, nowMs)) {
            is SessionProgress.EtaLeft -> Eta.Left(p.fraction, p.minutes)
            is SessionProgress.EtaOver -> Eta.Over(p.minutes)
            else -> Eta.None(member.lastActiveAtEpochMs?.let { ((nowMs - it).coerceAtLeast(0L)) / MINUTE })
        }

    private const val MINUTE = 60_000L
}
