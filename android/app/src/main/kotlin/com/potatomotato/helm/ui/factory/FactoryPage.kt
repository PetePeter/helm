package com.potatomotato.helm.ui.factory

import com.potatomotato.helm.data.FactorySummary

/** The Factory page's pure rules: what the badge counts, which block leads, how full a bar is. */
internal object FactoryPage {
    /** The dropdown badge: every ask still waiting on the user, across all factories. */
    fun openAsks(factories: List<FactorySummary>): Int = factories.sumOf { it.asks.size }

    /** Factories waiting on the user lead, so an ask is never below the fold; then by name. */
    fun ordered(factories: List<FactorySummary>): List<FactorySummary> =
        factories.sortedWith(compareBy<FactorySummary> { it.asks.isEmpty() }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name })

    /** Sequences done over total; a factory with nothing planned reads empty, not full. */
    fun progress(factory: FactorySummary): Float =
        if (factory.sequencesTotal <= 0) 0f else (factory.sequencesDone.toFloat() / factory.sequencesTotal).coerceIn(0f, 1f)
}
