package com.potatomotato.helm.ui.sessions

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.potatomotato.helm.R
import com.potatomotato.helm.data.PcMeter
import com.potatomotato.helm.data.PcStats
import com.potatomotato.helm.link.PcStatsClient
import com.potatomotato.helm.ui.components.Hairline
import com.potatomotato.helm.ui.components.heartbeatKeyframes
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing
import kotlinx.coroutines.withContext

/**
 * How busy the linked PC is, under the Sessions header. Composing it is what reads the
 * stats, so leaving the screen or the app stops the reads.
 *
 * @param mayBeOffered false without a link or when the desktop said it has no stats.
 * @param offered the desktop listed them; a change reads at once instead of at the next turn.
 * @param paused a file is crossing the link, which a read must not slow down.
 */
@Composable
internal fun PcStatsPanel(client: PcStatsClient, mayBeOffered: Boolean, offered: Boolean, paused: Boolean) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val isPaused by rememberUpdatedState(paused)
    LaunchedEffect(client, lifecycle, mayBeOffered, offered) {
        if (!mayBeOffered) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { client.watch(mayRead = { !isPaused }) }
    }
    val stats by client.stats.collectAsState()
    stats?.takeIf { offered && !it.isEmpty }?.let { PcStatsRow(it) }
}

@Composable
private fun PcStatsRow(stats: PcStats) {
    // One beat for every item, so two alerts never beat against each other.
    val beat = alertBeat(active = stats.hasAlert)
    Column {
        PcStatsLayout(
            graphs = {
                stats.cpu?.let { MeterCell(stringResource(R.string.pc_stats_cpu), it, beat) }
                stats.ram?.let { MeterCell(stringResource(R.string.pc_stats_ram), it, beat) }
            },
            disks = {
                for (disk in stats.disks) {
                    StatCell(stringResource(R.string.pc_stats_disk, disk.name), disk.percent, disk.alert, beat) {
                        StatText(disk.name, disk.percent, disk.alert)
                    }
                }
            },
            modifier = Modifier.fillMaxWidth().padding(horizontal = HelmSpacing.Gutter, vertical = HelmSpacing.Sm),
        )
        Hairline(color = HelmColors.Separator)
    }
}

/**
 * The context circle's beat for the alerts. Unlike the circle it also beats with system
 * animations off, which would end the animation at once: the user wants this alert seen.
 */
@Composable
private fun alertBeat(active: Boolean): State<Float> {
    val beat = remember { Animatable(1f) }
    LaunchedEffect(active) {
        if (!active) {
            beat.snapTo(1f)
            return@LaunchedEffect
        }
        withContext(FullSpeedMotion) { beat.animateTo(1f, infiniteRepeatable(heartbeatKeyframes)) }
    }
    return beat.asState()
}

private object FullSpeedMotion : MotionDurationScale {
    override val scaleFactor = 1f
}

@Composable
private fun MeterCell(name: String, meter: PcMeter, beat: State<Float>) {
    StatCell(name, meter.percent, meter.alert, beat) {
        StatText(name, meter.percent, meter.alert)
        HistoryGraph(meter.history)
    }
}

/** One item's box. The beat scales what is drawn, not the layout, so nothing beside it moves. */
@Composable
private fun StatCell(spokenName: String, percent: Int, alert: Boolean, beat: State<Float>, content: @Composable () -> Unit) {
    val spoken = stringResource(
        if (alert) R.string.pc_stats_spoken_alert else R.string.pc_stats_spoken,
        spokenName,
        percent,
    )
    val shape = RoundedCornerShape(HelmRadius.Sm)
    val frame = if (alert) {
        Modifier.graphicsLayer {
            val scale = 1f + (beat.value - 1f) * BEAT_WIDTH.toPx() / size.width
            scaleX = scale
            scaleY = scale
        }.background(HelmColors.DangerTint, shape).border(HelmSize.Hairline, HelmColors.Danger, shape)
    } else {
        Modifier
    }
    Column(
        // One label for the item, so the beat is never announced.
        modifier = Modifier
            .clearAndSetSemantics { contentDescription = spoken }
            .then(frame)
            .padding(horizontal = HelmSpacing.Sm, vertical = HelmSpacing.Xs),
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
    ) { content() }
}

@Composable
private fun StatText(name: String, percent: Int, alert: Boolean) {
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(
            text = name,
            color = if (alert) HelmColors.Danger else HelmColors.Dim,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
            modifier = Modifier.padding(end = HelmSpacing.Xs),
        )
        Text(
            text = stringResource(R.string.pc_stats_percent, percent),
            color = if (alert) HelmColors.Danger else HelmColors.Txt,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
        )
    }
}

/** Five-minute averages, oldest left, on a fixed scale of 0 to 100. */
@Composable
private fun HistoryGraph(history: List<Int?>) {
    Canvas(modifier = Modifier.fillMaxWidth().height(GRAPH_HEIGHT)) {
        if (history.isEmpty()) return@Canvas
        val line = HelmSize.Hairline.toPx()
        val base = size.height - line
        val slot = size.width / history.size
        val bar = slot * BAR_SHARE
        history.forEachIndexed { index, percent ->
            // A missing slot stays empty; a real 0 still gets a sliver.
            if (percent == null) return@forEachIndexed
            val height = (base * percent / 100f).coerceAtLeast(line)
            drawRect(HelmColors.Dim, Offset(index * slot, base - height), Size(bar, height))
        }
        drawRect(HelmColors.Line, Offset(0f, base), Size(size.width, line))
    }
}

/**
 * Everything on one line when it fits; otherwise the graphs share the first line and the
 * disks wrap below in equal columns. Nothing is ever cut off, so no alert can hide.
 */
@Composable
private fun PcStatsLayout(graphs: @Composable () -> Unit, disks: @Composable () -> Unit, modifier: Modifier = Modifier) {
    Layout(contents = listOf(graphs, disks), modifier = modifier) { (graphItems, diskItems), constraints ->
        val width = constraints.maxWidth
        val gap = CELL_GAP.roundToPx()
        val graphMin = maxOf(GRAPH_CELL_MIN.roundToPx(), graphItems.maxOfOrNull { it.maxIntrinsicWidth(Constraints.Infinity) } ?: 0)
        val diskMin = diskItems.maxOfOrNull { it.maxIntrinsicWidth(Constraints.Infinity) } ?: 0
        val count = graphItems.size + diskItems.size
        val spare = width - graphItems.size * graphMin - diskItems.size * diskMin - gap * (count - 1)

        val lines: List<List<Placeable>> = if (spare >= 0) {
            val share = spare / (graphItems.size * GRAPH_WEIGHT + diskItems.size)
            listOf(
                graphItems.map { it.measure(Constraints.fixedWidth((graphMin + share * GRAPH_WEIGHT).toInt())) } +
                    diskItems.map { it.measure(Constraints.fixedWidth((diskMin + share).toInt())) },
            )
        } else {
            val columns = ((width + gap) / (diskMin + gap)).coerceIn(1, maxOf(1, diskItems.size))
            val graphWidth = (width - gap * (graphItems.size - 1)) / maxOf(1, graphItems.size)
            val diskWidth = (width - gap * (columns - 1)) / columns
            listOf(graphItems.map { it.measure(Constraints.fixedWidth(graphWidth)) }) +
                diskItems.map { it.measure(Constraints.fixedWidth(diskWidth)) }.chunked(columns)
        }.filter { it.isNotEmpty() }

        val heights = lines.map { line -> line.maxOf { it.height } }
        layout(width, heights.sum() + gap * (lines.size - 1)) {
            var top = 0
            lines.forEachIndexed { index, line ->
                var left = 0
                for (item in line) {
                    item.placeRelative(left, top + (heights[index] - item.height) / 2)
                    left += item.width + gap
                }
                top += heights[index] + gap
            }
        }
    }
}

/**
 * Every item beats as if it were this wide, so a small disk is as visible as a wide graph. At the
 * peak (1.2) that is 2.5dp a side: two alerts next to each other still fit in [CELL_GAP].
 */
private val BEAT_WIDTH = 25.dp
private val GRAPH_HEIGHT = 18.dp
private const val BAR_SHARE = 0.75f
private val CELL_GAP = 6.dp

/** 24 bars need this much to stay readable as bars. */
private val GRAPH_CELL_MIN = 88.dp
private const val GRAPH_WEIGHT = 1.4f
