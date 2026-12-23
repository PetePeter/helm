package com.potatomotato.helm.ui.components

import android.provider.Settings
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.data.ContextGraph
import com.potatomotato.helm.data.ContextHistory
import com.potatomotato.helm.data.ContextRing
import com.potatomotato.helm.data.SessionQuotaUsage
import com.potatomotato.helm.data.SessionQuotaWindow
import com.potatomotato.helm.data.QuotaBurn
import com.potatomotato.helm.data.QuotaBurns
import com.potatomotato.helm.data.QuotaWindowKey
import com.potatomotato.helm.data.ContextLevel
import com.potatomotato.helm.data.UsageChart
import com.potatomotato.helm.data.UsageChartModel
import com.potatomotato.helm.data.UsageChartPoint
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.text.font.FontWeight
import com.potatomotato.helm.data.formatQuotaResetIn
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing

/**
 * The session dot with its context fill around it: the dot says what the session
 * is doing, the ring says how full its context is. Without a ring (no reading or
 * no limits yet) it is the plain [StateDot], in the same footprint, so a row's
 * columns never shift when the first reading arrives.
 *
 * Past the circle the ring heartbeats; with system animations off it holds still
 * and wears a static halo instead — a moving indicator is what reduce-motion stops.
 */
@Composable
fun ContextRing(
    state: SessionState,
    ring: ContextRing?,
    quotaUsage: SessionQuotaUsage? = null,
    modifier: Modifier = Modifier,
    size: Dp = CONTEXT_RING_SIZE,
) {
    val indicatorSize = if (quotaUsage != null) size + size * QUOTA_RING_GUTTER else size
    Box(modifier = modifier.size(indicatorSize), contentAlignment = Alignment.Center) {
        if (ring == null && quotaUsage == null) {
            StateDot(state = state)
            return@Box
        }
        val context = LocalContext.current
        val animate = remember {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) != 0f
        }
        val scale = if (ring?.overflow == true && animate) heartbeat() else 1f
        val levelColor = ring?.level?.color() ?: HelmColors.State.Active
        val dotColor = state.color
        Canvas(modifier = Modifier.size(indicatorSize).graphicsLayer(scaleX = scale, scaleY = scale)) {
            val stroke = size.toPx() * RING_THICKNESS
            if (quotaUsage != null) {
                val quotaArcSize = Size(this.size.width - stroke, this.size.height - stroke)
                val quotaTopLeft = Offset(stroke / 2f, stroke / 2f)
                drawArc(HelmColors.Line, 180f, 180f, useCenter = false, topLeft = quotaTopLeft, size = quotaArcSize, style = Stroke(stroke, cap = StrokeCap.Butt))
                drawArc(HelmColors.Line, 0f, 180f, useCenter = false, topLeft = quotaTopLeft, size = quotaArcSize, style = Stroke(stroke, cap = StrokeCap.Butt))
                quotaUsage.fiveHour?.let { fiveHour ->
                    drawArc(
                        color = quotaLevelColor(fiveHour.usedPercent),
                        startAngle = 180f,
                        sweepAngle = 180f * (1f - fiveHour.usedPercent / 100f),
                        useCenter = false,
                        topLeft = quotaTopLeft,
                        size = quotaArcSize,
                        style = Stroke(stroke, cap = StrokeCap.Butt),
                    )
                }
                drawArc(
                    color = quotaLevelColor(quotaUsage.weekly.usedPercent),
                    startAngle = 0f,
                    sweepAngle = 180f * (1f - quotaUsage.weekly.usedPercent / 100f),
                    useCenter = false,
                    topLeft = quotaTopLeft,
                    size = quotaArcSize,
                    style = Stroke(stroke, cap = StrokeCap.Butt),
                )
            }
            if (ring != null) {
                val innerDiameter = size.toPx()
                val innerStroke = innerDiameter * RING_THICKNESS
                val innerTopLeft = Offset((this.size.width - innerDiameter) / 2f + innerStroke / 2f, (this.size.height - innerDiameter) / 2f + innerStroke / 2f)
                val innerArcSize = Size(innerDiameter - innerStroke, innerDiameter - innerStroke)
                if (ring.overflow && !animate) {
                    drawCircle(levelColor.copy(alpha = HALO_ALPHA), radius = innerDiameter / 2f, center = Offset(this.size.width / 2f, this.size.height / 2f))
                }
                drawArc(HelmColors.Line, 0f, 360f, useCenter = false, topLeft = innerTopLeft, size = innerArcSize, style = Stroke(innerStroke))
                drawArc(
                    color = levelColor,
                    startAngle = -90f,
                    sweepAngle = 360f * ring.fill,
                    useCenter = false,
                    topLeft = innerTopLeft,
                    size = innerArcSize,
                    style = Stroke(innerStroke),
                )
                drawCircle(dotColor, radius = innerDiameter * DOT_RADIUS, center = Offset(this.size.width / 2f, this.size.height / 2f))
            }
        }
        if (ring == null) StateDot(state = state)
    }
}

/**
 * The open session's ring, tappable: the tap opens the same graph the desktop
 * shows on hover — one chart of context, 5h and Week % used, plus their rows.
 */
@Composable
fun ContextRingButton(
    state: SessionState,
    history: ContextHistory?,
    quotaUsage: SessionQuotaUsage? = null,
    modifier: Modifier = Modifier,
    size: Dp = HEADER_RING_SIZE,
) {
    var open by remember { mutableStateOf(false) }
    Box(modifier = modifier) {
        ContextRing(
            state = state,
            ring = history?.let { ContextGraph.ring(it) },
            quotaUsage = quotaUsage,
            size = size,
            modifier = if (history != null || quotaUsage != null) Modifier.clickable { open = true } else Modifier,
        )
        if (history != null || quotaUsage != null) {
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                Column(modifier = Modifier.width(POPOVER_WIDTH).padding(HelmSpacing.Md)) {
                    val now = System.currentTimeMillis()
                    history?.let { ContextGraph.summary(it) }?.let {
                        Text(text = it, color = HelmColors.Txt, style = MaterialTheme.typography.bodyMedium)
                    }
                    UsageChart.build(history, quotaUsage, now)?.let { UsageChartCanvas(it) }
                    val limits = history?.limits
                    history?.samples?.lastOrNull()?.let { last ->
                        UsageChart.contextPercent(last.tokens, limits)?.let { pct ->
                            val level = ContextGraph.level(last.tokens, limits)
                            UsageRow("Context", HelmColors.Accent, pct, if (level == ContextLevel.Ok) HelmColors.Accent else level.color())
                        }
                    }
                    if (quotaUsage != null) {
                        quotaUsage.fiveHour?.let { QuotaRow("5h", HelmColors.Quota5h, it, QuotaBurns.burn(quotaUsage, QuotaWindowKey.FiveHour, now)) }
                        QuotaRow("Week", HelmColors.QuotaWeek, quotaUsage.weekly, QuotaBurns.burn(quotaUsage, QuotaWindowKey.Weekly, now))
                    }
                }
            }
        }
    }
}

/** One chart line's legend row, % USED; the bar warns amber/red, the label keeps the line's hue. */
@Composable
private fun UsageRow(label: String, lineColor: Color, usedPercent: Float, barColor: Color) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(top = HelmSpacing.Sm)) {
        Text(text = label, color = lineColor, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall, modifier = Modifier.width(USAGE_LABEL_WIDTH))
        Box(modifier = Modifier.weight(1f).height(USAGE_BAR_HEIGHT).clip(RoundedCornerShape(50)).background(HelmColors.Line)) {
            Box(modifier = Modifier.fillMaxHeight().fillMaxWidth((usedPercent / 100f).coerceIn(0f, 1f)).background(barColor))
        }
        Text(text = "${Math.round(usedPercent)}%", color = HelmColors.Txt, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = HelmSpacing.Sm))
    }
}

@Composable
private fun QuotaRow(label: String, lineColor: Color, window: SessionQuotaWindow, burn: QuotaBurn?) {
    UsageRow(label, lineColor, window.usedPercent, quotaLevelColor(window.usedPercent, okColor = lineColor))
    formatQuotaResetIn(window.resetsAtEpochMs)?.let {
        Text(text = it, color = HelmColors.Dim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = USAGE_LABEL_WIDTH))
    }
    QuotaBurns.label(burn)?.let {
        val color = if (burn?.beforeReset == true) HelmColors.Danger else HelmColors.Dim
        Text(text = it, color = color, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = USAGE_LABEL_WIDTH))
    }
}

/** Context, 5h and Week overlaid as % used; dashes mark the context amber/red limits. Same as the desktop card. */
@Composable
private fun UsageChartCanvas(chart: UsageChartModel) {
    Canvas(
        modifier = Modifier.fillMaxWidth().height(USAGE_CHART_HEIGHT).padding(top = HelmSpacing.Sm)
            .clip(RoundedCornerShape(4.dp)).background(HelmColors.Line.copy(alpha = 0.3f)),
    ) {
        fun y(pct: Float) = size.height * (1f - pct.coerceAtMost(chart.ceiling) / chart.ceiling)
        fun line(points: List<UsageChartPoint>) = Path().apply {
            points.forEachIndexed { i, p -> if (i == 0) moveTo(p.x * size.width, y(p.pct)) else lineTo(p.x * size.width, y(p.pct)) }
        }
        val guide = 1.dp.toPx()
        drawLine(HelmColors.Line, Offset(0f, 0f), Offset(size.width, 0f), guide)
        drawLine(HelmColors.Line, Offset(0f, size.height), Offset(size.width, size.height), guide)
        val dash = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))
        listOfNotNull(
            chart.amberPct?.let { it to HelmColors.CacheWarn },
            chart.redPct?.let { it to HelmColors.Danger },
            (100f to HelmColors.Dim).takeIf { chart.ceiling > 100f },
        ).forEach { (pct, color) ->
            drawLine(color.copy(alpha = 0.7f), Offset(0f, y(pct)), Offset(size.width, y(pct)), guide, pathEffect = dash)
        }
        val stroke = Stroke(2.dp.toPx(), join = StrokeJoin.Round)
        drawPath(line(chart.weekly), HelmColors.QuotaWeek, style = stroke)
        drawPath(line(chart.fiveHour), HelmColors.Quota5h, style = stroke)
        drawPath(line(chart.context), HelmColors.Accent, style = stroke)
    }
}

private fun quotaLevelColor(usedPercent: Float, okColor: Color = HelmColors.Accent) = when {
    usedPercent >= QUOTA_RED_AT_PERCENT -> HelmColors.Danger
    usedPercent >= QUOTA_AMBER_AT_PERCENT -> HelmColors.CacheWarn
    else -> okColor
}

/** The one rhythm of every heartbeat in the app: a scale from 1 to 1.2. */
internal val heartbeatKeyframes = keyframes {
    durationMillis = HEARTBEAT_MS
    1f at 0
    1.2f at 110
    1f at 240
    1.14f at 370
    1f at 520
}

/** Two quick pulses then a rest, like a pulse — fast enough to catch the eye in a list. */
@Composable
private fun heartbeat(): Float {
    val transition = rememberInfiniteTransition(label = "context-heartbeat")
    val scale by transition.animateFloat(
        initialValue = 1f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = heartbeatKeyframes,
            repeatMode = RepeatMode.Restart,
        ),
        label = "context-heartbeat-scale",
    )
    return scale
}

internal val CONTEXT_RING_SIZE = 22.dp
private val HEADER_RING_SIZE = 30.dp
private val POPOVER_WIDTH = 260.dp
/** Scales with the ring so the stroke-to-gap proportions match at every size (10dp at the 22dp row ring). */
private const val QUOTA_RING_GUTTER = 10f / 22f
private val USAGE_LABEL_WIDTH = 56.dp
private val USAGE_BAR_HEIGHT = 6.dp
private val USAGE_CHART_HEIGHT = 90.dp
private const val QUOTA_AMBER_AT_PERCENT = 75f
private const val QUOTA_RED_AT_PERCENT = 90f
private const val RING_THICKNESS = 0.18f
private const val DOT_RADIUS = 0.18f
private const val HALO_ALPHA = 0.25f
private const val HEARTBEAT_MS = 1100
