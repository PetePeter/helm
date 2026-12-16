package com.potatomotato.helm.data

/** One point of the usage chart: [x] is 0..1 across the span (1 = now), [pct] is percent used. */
data class UsageChartPoint(val x: Float, val pct: Float)

data class UsageChartModel(
    /** The top edge in percent: 100, or higher when context overflows the circle. */
    val ceiling: Float,
    val amberPct: Float?,
    val redPct: Float?,
    val context: List<UsageChartPoint>,
    val fiveHour: List<UsageChartPoint>,
    val weekly: List<UsageChartPoint>,
)

/**
 * Context, 5h and weekly quota as % USED over one span. Context % is against the
 * ring's circle (red at [ContextGraph.RING_RED_AT]), so the guides land where the
 * ring turns and overflow reads above 100. Mirrors src/session/usage-chart.ts.
 */
object UsageChart {
    const val SPAN_MS = QuotaBurns.HISTORY_SPAN_MS

    fun contextPercent(tokens: Long, limits: ContextLimits?): Float? {
        if (limits == null || limits.red <= 0) return null
        return (tokens / (limits.red / ContextGraph.RING_RED_AT.toDouble()) * 100).toFloat()
    }

    fun build(history: ContextHistory?, quota: SessionQuotaUsage?, now: Long): UsageChartModel? {
        val start = now - SPAN_MS
        fun x(at: Long) = ((at - start).toFloat() / SPAN_MS).coerceIn(0f, 1f)
        fun inSpan(at: Long) = at in start..now
        val limits = history?.limits
        val context = if (limits == null) emptyList() else
            history.samples.filter { inSpan(it.at) }.map { UsageChartPoint(x(it.at), contextPercent(it.tokens, limits)!!) }
        val quotaPoints = quota?.let { q ->
            (q.history.map { Triple(it.at, it.fiveHour, it.weekly) } +
                Triple(q.measuredAtEpochMs, q.fiveHour?.usedPercent, q.weekly.usedPercent)).filter { inSpan(it.first) }
        } ?: emptyList()
        // A weekly-only plan has no 5h line.
        val fiveHour = quotaPoints.mapNotNull { p -> p.second?.let { UsageChartPoint(x(p.first), it) } }
        val weekly = quotaPoints.map { UsageChartPoint(x(it.first), it.third) }
        if (context.isEmpty() && fiveHour.isEmpty() && weekly.isEmpty()) return null
        val peak = maxOf(100f, context.maxOfOrNull { it.pct } ?: 0f)
        return UsageChartModel(
            ceiling = if (peak > 100f) peak * 1.05f else 100f,
            amberPct = limits?.let { contextPercent(it.amber, it) },
            redPct = limits?.let { ContextGraph.RING_RED_AT * 100f },
            context = context,
            fiveHour = fiveHour,
            weekly = weekly,
        )
    }
}
