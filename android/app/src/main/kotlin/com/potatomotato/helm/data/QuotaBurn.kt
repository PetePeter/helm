package com.potatomotato.helm.data

/**
 * How fast a subscription quota is being used, from the coarse history the
 * desktop sends with each session's quota. Mirrors src/session/quota-burn.ts:
 * the slope across the last hour of readings, ignoring readings from before a
 * window reset (a drop in used %).
 */
data class QuotaHistoryPoint(val at: Long, val fiveHour: Float?, val weekly: Float)

data class QuotaBurn(
    /** Percent of the window used per hour; 0 when not rising. */
    val perHour: Float,
    /** Time until 100% at that rate; null when not rising. */
    val outInMs: Long?,
    /** It runs out before the window resets. */
    val beforeReset: Boolean,
    /** Reset time minus run-out time: positive = runs out that long before the reset, negative = lasts that long past it; null when not rising. */
    val marginMs: Long?,
)

enum class QuotaWindowKey { FiveHour, Weekly }

object QuotaBurns {
    const val HISTORY_SPAN_MS = 5 * 60 * 60_000L
    /** The graph needs this much history to be a line rather than a dot at the edge. */
    const val GRAPH_MIN_SPAN_MS = 30 * 60_000L
    /** Weekly % barely moves in an hour, so it reads its slope over the whole history. */
    private fun rateLookbackMs(key: QuotaWindowKey) = if (key == QuotaWindowKey.FiveHour) 60 * 60_000L else HISTORY_SPAN_MS
    private const val MIN_RATE_SPAN_MS = 10 * 60_000L
    private const val HOUR_MS = 60 * 60_000.0

    fun graphReady(usage: SessionQuotaUsage): Boolean {
        val first = usage.history.firstOrNull() ?: return false
        return usage.measuredAtEpochMs - first.at >= GRAPH_MIN_SPAN_MS
    }

    fun burn(usage: SessionQuotaUsage, key: QuotaWindowKey, now: Long): QuotaBurn? {
        val window = usage.window(key) ?: return null
        val points = usage.history.mapNotNull { p -> p.used(key)?.let { p.at to it } } + (usage.measuredAtEpochMs to window.usedPercent)

        // Only the run since the last reset (a drop in used %) is this window.
        var start = points.lastIndex
        while (start > 0 && points[start - 1].second <= points[start].second) start--
        val run = points.subList(start, points.size)

        val from = run.firstOrNull { now - it.first <= rateLookbackMs(key) } ?: run.last()
        val spanMs = usage.measuredAtEpochMs - from.first
        if (spanMs < MIN_RATE_SPAN_MS) return null

        val perHour = ((window.usedPercent - from.second) / (spanMs / HOUR_MS)).toFloat()
        if (perHour <= 0f) return QuotaBurn(0f, null, false, null)
        val outInMs = Math.round((100f - window.usedPercent) / perHour * HOUR_MS)
        val marginMs = window.resetsAtEpochMs - (now + outInMs)
        return QuotaBurn(perHour, outInMs, marginMs > 0, marginMs)
    }

    /** Mirrors formatQuotaBurn: "runs out X before reset" / "lasts X past reset" / "lasts past reset" (flat). */
    fun label(burn: QuotaBurn?): String? {
        burn ?: return null
        val marginMs = burn.marginMs ?: return "lasts past reset"
        val gap = formatSpan(Math.abs(marginMs))
        return if (burn.beforeReset) "runs out $gap before reset" else "lasts $gap past reset"
    }

    private fun SessionQuotaUsage.window(key: QuotaWindowKey) = if (key == QuotaWindowKey.FiveHour) fiveHour else weekly
    private fun QuotaHistoryPoint.used(key: QuotaWindowKey): Float? = if (key == QuotaWindowKey.FiveHour) fiveHour else weekly
}

/** "3h 20m", "2d 4h", "12m", "<1m" — the desktop card's spans. */
internal fun formatSpan(ms: Long): String {
    val minutes = ms / 60_000L
    if (minutes < 1) return "<1m"
    val days = minutes / 1440
    val hours = (minutes % 1440) / 60
    return when {
        days > 0 -> "${days}d ${hours}h"
        hours > 0 -> "${hours}h ${minutes % 60}m"
        else -> "${minutes}m"
    }
}
