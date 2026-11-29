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
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.layout.Arrangement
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
                drawArc(
                    color = quotaLevelColor(quotaUsage.fiveHour.usedPercent),
                    startAngle = 180f,
                    sweepAngle = 180f * (1f - quotaUsage.fiveHour.usedPercent / 100f),
                    useCenter = false,
                    topLeft = quotaTopLeft,
                    size = quotaArcSize,
                    style = Stroke(stroke, cap = StrokeCap.Butt),
                )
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
 * shows on hover — tokens, window, the amber/red lines and the recent trend.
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
                    if (history != null) {
                        ContextGraph.summary(history)?.let {
                            Text(text = it, color = HelmColors.Txt, style = MaterialTheme.typography.bodyMedium)
                        }
                        ContextSparkline(
                            samples = history.samples,
                            window = history.window,
                            limits = history.limits,
                            detailed = true,
                            modifier = Modifier.fillMaxWidth().height(POPOVER_GRAPH_HEIGHT).padding(top = HelmSpacing.Sm),
                        )
                    }
                    if (quotaUsage != null) {
                        val now = System.currentTimeMillis()
                        QuotaRow("5h", HelmColors.Quota5h, quotaUsage.fiveHour, QuotaBurns.burn(quotaUsage, QuotaWindowKey.FiveHour, now))
                        QuotaRow("Week", HelmColors.QuotaWeek, quotaUsage.weekly, QuotaBurns.burn(quotaUsage, QuotaWindowKey.Weekly, now))
                        QuotaGraph(quotaUsage)
                    }
                }
            }
        }
    }
}

/** What is LEFT of one quota window: the bar drains right-to-left like the arcs. */
@Composable
private fun QuotaRow(label: String, lineColor: Color, window: SessionQuotaWindow, burn: QuotaBurn?) {
    val left = (100f - window.usedPercent).coerceIn(0f, 100f)
    Column(modifier = Modifier.fillMaxWidth().padding(top = HelmSpacing.Sm)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(text = label, color = lineColor, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall, modifier = Modifier.width(QUOTA_LABEL_WIDTH))
            Box(
                modifier = Modifier.weight(1f).height(QUOTA_BAR_HEIGHT).clip(RoundedCornerShape(50)).background(HelmColors.Line),
            ) {
                Box(modifier = Modifier.fillMaxHeight().fillMaxWidth(left / 100f).background(quotaLevelColor(window.usedPercent, okColor = lineColor)))
            }
            Text(text = "${left.toInt()}%", color = HelmColors.Txt, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = HelmSpacing.Sm))
        }
        formatQuotaResetIn(window.resetsAtEpochMs)?.let {
            Text(text = it, color = HelmColors.Dim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = QUOTA_LABEL_WIDTH))
        }
        QuotaBurns.label(burn)?.let {
            val color = if (burn?.beforeReset == true) HelmColors.Danger else HelmColors.Dim
            Text(text = it, color = color, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = QUOTA_LABEL_WIDTH))
        }
    }
}

/**
 * % LEFT over the last few hours, oldest at the left, with a legend. Hue (not dash style) tells
 * the windows apart: dashes mean limits on the context graph. Same as the desktop card.
 */
@Composable
private fun QuotaGraph(usage: SessionQuotaUsage) {
    if (!QuotaBurns.graphReady(usage)) return
    val points = usage.history.map { Triple(it.at, it.fiveHour, it.weekly) } +
        Triple(usage.measuredAtEpochMs, usage.fiveHour.usedPercent, usage.weekly.usedPercent)
    if (points.size < 2) return
    val end = usage.measuredAtEpochMs
    Canvas(
        modifier = Modifier.fillMaxWidth().height(QUOTA_GRAPH_HEIGHT).padding(top = HelmSpacing.Sm)
            .clip(RoundedCornerShape(4.dp)).background(HelmColors.Line.copy(alpha = 0.3f)),
    ) {
        fun line(used: (Triple<Long, Float, Float>) -> Float): Path = Path().apply {
            points.forEachIndexed { i, p ->
                val x = size.width * (1f - ((end - p.first).toFloat() / QuotaBurns.HISTORY_SPAN_MS).coerceAtMost(1f))
                val y = size.height * (used(p) / 100f)
                if (i == 0) moveTo(x, y) else lineTo(x, y)
            }
        }
        val guide = 1.dp.toPx()
        drawLine(HelmColors.Line, Offset(0f, 0f), Offset(size.width, 0f), guide)
        drawLine(HelmColors.Line, Offset(0f, size.height), Offset(size.width, size.height), guide)
        val stroke = Stroke(2.dp.toPx(), join = StrokeJoin.Round)
        drawPath(line { it.third }, HelmColors.QuotaWeek, style = stroke)
        drawPath(line { it.second }, HelmColors.Quota5h, style = stroke)
    }
    Row(modifier = Modifier.padding(top = HelmSpacing.Xs), horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Md)) {
        QuotaLegendItem("5h", usage.fiveHour, HelmColors.Quota5h)
        QuotaLegendItem("Week", usage.weekly, HelmColors.QuotaWeek)
    }
}

@Composable
private fun QuotaLegendItem(label: String, window: SessionQuotaWindow, color: Color) {
    val left = (100f - window.usedPercent).coerceIn(0f, 100f).toInt()
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(modifier = Modifier.width(12.dp).height(3.dp).clip(RoundedCornerShape(50)).background(color))
        Text(text = "$label $left%", color = HelmColors.Txt, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = HelmSpacing.Xs))
    }
}

private fun quotaLevelColor(usedPercent: Float, okColor: Color = HelmColors.Accent) = when {
    usedPercent >= QUOTA_RED_AT_PERCENT -> HelmColors.Danger
    usedPercent >= QUOTA_AMBER_AT_PERCENT -> HelmColors.CacheWarn
    else -> okColor
}

/** Two quick pulses then a rest, like a pulse — fast enough to catch the eye in a list. */
@Composable
private fun heartbeat(): Float {
    val transition = rememberInfiniteTransition(label = "context-heartbeat")
    val scale by transition.animateFloat(
        initialValue = 1f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = keyframes {
                durationMillis = HEARTBEAT_MS
                1f at 0
                1.2f at 110
                1f at 240
                1.14f at 370
                1f at 520
            },
            repeatMode = RepeatMode.Restart,
        ),
        label = "context-heartbeat-scale",
    )
    return scale
}

internal val CONTEXT_RING_SIZE = 22.dp
private val HEADER_RING_SIZE = 30.dp
private val POPOVER_WIDTH = 260.dp
private val POPOVER_GRAPH_HEIGHT = 80.dp
/** Scales with the ring so the stroke-to-gap proportions match at every size (10dp at the 22dp row ring). */
private const val QUOTA_RING_GUTTER = 10f / 22f
private val QUOTA_LABEL_WIDTH = 40.dp
private val QUOTA_BAR_HEIGHT = 6.dp
private val QUOTA_GRAPH_HEIGHT = 48.dp
private const val QUOTA_AMBER_AT_PERCENT = 75f
private const val QUOTA_RED_AT_PERCENT = 90f
private const val RING_THICKNESS = 0.18f
private const val DOT_RADIUS = 0.18f
private const val HALO_ALPHA = 0.25f
private const val HEARTBEAT_MS = 1100
