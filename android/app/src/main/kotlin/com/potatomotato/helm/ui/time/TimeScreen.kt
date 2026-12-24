package com.potatomotato.helm.ui.time

import com.potatomotato.helm.ui.components.ChipStyle
import com.potatomotato.helm.ui.components.HelmChip
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.R
import com.potatomotato.helm.data.TimeAnswer
import com.potatomotato.helm.data.TimeAsk
import com.potatomotato.helm.data.TimeChartModel
import com.potatomotato.helm.data.TimePeriod
import com.potatomotato.helm.data.TimeProjectTotal
import com.potatomotato.helm.data.TimeRow
import com.potatomotato.helm.data.TimeSheet
import com.potatomotato.helm.data.TimeTokenSheet
import com.potatomotato.helm.data.TimeTokenRow
import com.potatomotato.helm.data.TimeView
import com.potatomotato.helm.data.FactoryStats
import com.potatomotato.helm.ui.artifacts.ContainedWebView
import com.potatomotato.helm.ui.components.LoadBody
import com.potatomotato.helm.ui.components.LoadView
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSpacing
import java.math.BigDecimal
import java.math.RoundingMode
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The Statistics surface — the user's time per project/folder or tokens per CLI
 * (docs/time-tracking.md). The ask (view, page, project) lives with the
 * caller so it survives leaving the tab; this screen only draws an answer and
 * reports what the user picked. Fetched on arrival, on every change of ask and on every
 * new link ([links]).
 */
@Composable
fun TimeScreen(
    ask: TimeAsk,
    view: LoadView<TimeAnswer>,
    onAsk: (TimeAsk) -> Unit,
    onFetch: (TimeAsk) -> Unit,
    links: Long,
    modifier: Modifier = Modifier,
) {
    LaunchedEffect(ask, links) { onFetch(ask) }
    BackHandler(enabled = ask.view == TimeView.Timesheet && ask.projectKey != null) { onAsk(ask.copy(projectKey = null, projectName = null)) }

    Column(modifier = modifier.fillMaxSize().background(HelmColors.Bg)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(HelmSpacing.Sm),
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Toggle(stringResource(R.string.statistics_view_timesheet), selected = ask.view == TimeView.Timesheet) {
                onAsk(ask.copy(view = TimeView.Timesheet))
            }
            Toggle(stringResource(R.string.statistics_view_tokens), selected = ask.view == TimeView.Tokens) {
                onAsk(ask.copy(view = TimeView.Tokens))
            }
            Toggle(stringResource(R.string.statistics_view_factory), selected = ask.view == TimeView.Factory) {
                onAsk(ask.copy(view = TimeView.Factory))
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(HelmSpacing.Sm),
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TimePeriod.entries.forEach { period ->
                Toggle(stringResource(period.labelRes), selected = period == ask.period) { onAsk(ask.copy(period = period)) }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = HelmSpacing.Sm),
            horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Toggle("◀", selected = false) { onAsk(ask.copy(anchorEpochMs = ask.period.step(ask.anchorEpochMs, -1))) }
            Toggle(rangeLabel(ask), selected = false) { onAsk(ask.copy(anchorEpochMs = System.currentTimeMillis())) }
            Toggle("▶", selected = false) { onAsk(ask.copy(anchorEpochMs = ask.period.step(ask.anchorEpochMs, 1))) }
        }
        if (ask.view == TimeView.Timesheet && ask.projectKey != null) {
            Text(
                text = "‹ " + (ask.projectName ?: ask.projectKey),
                color = HelmColors.Accent,
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { onAsk(ask.copy(projectKey = null, projectName = null)) }
                    .padding(HelmSpacing.Md),
            )
        }
        LoadBody(
            view = view,
            loadingText = stringResource(
                when (ask.view) {
                    TimeView.Timesheet -> R.string.time_loading
                    TimeView.Tokens -> R.string.statistics_tokens_loading
                    TimeView.Factory -> R.string.statistics_factory_loading
                },
            ),
            emptyText = stringResource(
                when (ask.view) {
                    TimeView.Timesheet -> R.string.time_empty
                    TimeView.Tokens -> R.string.statistics_tokens_empty
                    TimeView.Factory -> R.string.statistics_factory_empty
                },
            ),
            isEmpty = { answer -> answer.isEmptyForDisplay() },
            onRefresh = { onFetch(ask) },
        ) { answer ->
            when (answer) {
                is TimeAnswer.Projects -> ProjectTotals(answer.projects, answer.chartModel) {
                    onAsk(ask.copy(projectKey = it.projectKey, projectName = it.projectName))
                }
                is TimeAnswer.Sheet -> FolderSheet(ask.period, answer.sheet, answer.chartModel)
                is TimeAnswer.Tokens -> TokenSheetView(ask.period, answer.sheet, answer.chartModel)
                is TimeAnswer.Factory -> FactoryStatsView(answer.stats, ask.factoryId) { onAsk(ask.copy(factoryId = it)) }
            }
        }
    }
}

@Composable
private fun FactoryStatsView(stats: FactoryStats, factoryId: String?, onPick: (String?) -> Unit) {
    val scrollState = rememberScrollState()
    val dash = "–"
    fun mins(m: Int?): String = if (m == null) dash else formatMinutes(m)
    fun pct(p: Int?): String = if (p == null) dash else "$p%"
    val summary = listOf(
        stringResource(R.string.statistics_factory_done) to stats.done.toString(),
        stringResource(R.string.statistics_factory_avg_cycle) to mins(stats.avgCycleMin),
        stringResource(R.string.statistics_factory_median_cycle) to mins(stats.medianCycleMin),
        stringResource(R.string.statistics_factory_bounces) to (stats.bouncesPerPlan?.let { String.format(Locale.ROOT, "%.1f", it) } ?: dash),
        stringResource(R.string.statistics_factory_eta) to (stats.etaOnTimePct?.let { "$it% (${stats.etaTotal})" } ?: dash),
        stringResource(R.string.statistics_factory_stalled) to mins(stats.stalledMin),
    )
    val cols = stringResource(R.string.statistics_factory_cols).split(',')
    LazyColumn(modifier = Modifier.fillMaxSize().padding(horizontal = HelmSpacing.Md)) {
        if (stats.factories.size > 1 || factoryId != null) {
            item {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = HelmSpacing.Xs),
                    horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Xs),
                ) {
                    Toggle(stringResource(R.string.statistics_factory_all), selected = factoryId == null) { onPick(null) }
                    stats.factories.forEach { (id, name) -> Toggle(name, selected = id == factoryId) { onPick(id) } }
                }
            }
        }
        itemsIndexed(summary) { index, (label, value) ->
            StatisticsTableRow(label, listOf(value), scrollState, stripeIndex = index)
        }
        if (stats.done > 0) {
            item { StatisticsTableRow(stringResource(R.string.statistics_factory_stages), emptyList(), scrollState, header = true) }
            itemsIndexed(stats.stages) { index, (label, minutes) ->
                StatisticsTableRow(label, listOf(formatMinutes(minutes)), scrollState, stripeIndex = index)
            }
            item { StatisticsTableRow(stringResource(R.string.statistics_factory_by_cli), cols, scrollState, header = true) }
            itemsIndexed(stats.byCli) { index, row ->
                StatisticsTableRow(row.label, listOf(
                        row.done.toString(),
                        mins(row.avgCycleMin),
                        mins(row.medianCycleMin),
                        row.bounces.toString(),
                        pct(row.firstPassPct),
                        pct(row.etaOnTimePct),
                    ), scrollState, stripeIndex = index)
            }
        }
    }
}

@Composable
private fun Toggle(text: String, selected: Boolean, onClick: () -> Unit) {
    HelmChip(text = text, selected = selected, onClick = onClick, style = ChipStyle.Fill)
}

@Composable
private fun ProjectTotals(
    projects: List<TimeProjectTotal>,
    chartModel: TimeChartModel?,
    onOpen: (TimeProjectTotal) -> Unit,
) {
    val scrollState = rememberScrollState()
    LazyColumn(modifier = Modifier.fillMaxSize().padding(horizontal = HelmSpacing.Md)) {
        if (chartModel != null) {
            item { TimeChart(chartModel, stackedTokens = false) }
        }
        item { TableHeader(stringResource(R.string.time_col_project), scrollState, includeTokens = true) }
        itemsIndexed(projects, key = { _, project -> project.projectKey }) { index, project ->
            TableRow(
                project.projectName,
                project.userMinutes,
                project.aiMinutes,
                scrollState = scrollState,
                stripeIndex = index,
                onClick = { onOpen(project) },
                tokens = project.tokens,
            )
        }
        item {
            HorizontalDivider(color = HelmColors.Surface2)
            TableRow(
                stringResource(R.string.time_total),
                projects.sumOf { it.userMinutes },
                projects.sumOf { it.aiMinutes },
                scrollState = scrollState,
                bold = true,
                tokens = projects.sumOf { it.tokens },
            )
        }
    }
}

@Composable
private fun FolderSheet(period: TimePeriod, sheet: TimeSheet, chartModel: TimeChartModel?) {
    LazyColumn(modifier = Modifier.fillMaxSize().padding(horizontal = HelmSpacing.Md)) {
        if (chartModel != null) {
            item { TimeChart(chartModel, stackedTokens = false) }
        }
        item { Folder(stringResource(R.string.time_total), TimeRow("", sheet.totalUser, sheet.totalAi, sheet.totalTokens), sheet.columns, period) }
        items(sheet.rows, key = { it.dir }) { row -> Folder(row.dir, row, sheet.columns, period) }
    }
}

@Composable
private fun TokenSheetView(period: TimePeriod, sheet: TimeTokenSheet, chartModel: TimeChartModel?) {
    val rows = visibleTokenRows(sheet)
    LazyColumn(modifier = Modifier.fillMaxSize().padding(horizontal = HelmSpacing.Md)) {
        if (chartModel != null) {
            item { TimeChart(chartModel, stackedTokens = true) }
        }
        item { TokenTable(period, sheet, rows, chartModel) }
    }
}

@Composable
private fun TimeChart(model: TimeChartModel, stackedTokens: Boolean) {
    val context = LocalContext.current
    val chartBundle = remember(context) {
        context.assets.open(CHART_ASSET).bufferedReader().use { it.readText() }
    }
    val theme = TimeChartTheme(
        text = HelmColors.Txt.toCssHex(),
        textMuted = HelmColors.Dim.toCssHex(),
        grid = HelmColors.Line.toCssHex(),
        tooltip = HelmColors.Surface2.toCssHex(),
        surface = HelmColors.Surface.toCssHex(),
    )
    val html = remember(model, chartBundle, theme, stackedTokens) {
        TimeChartDocument.build(model, chartBundle, theme, stackedTokens)
    }
    BoxWithConstraints(modifier = Modifier.fillMaxWidth().padding(vertical = HelmSpacing.Sm)) {
        ContainedWebView(
            html = html,
            modifier = Modifier.fillMaxWidth().height(chartHeightDp(maxWidth.value).dp),
        )
    }
}

internal fun chartHeightDp(widthDp: Float): Float =
    widthDp.coerceAtLeast(0f) * CHART_HEIGHT / CHART_WIDTH +
        CHART_LEGEND_ROW_HEIGHT +
        CHART_LEGEND_GAP

internal fun visibleTokenRows(sheet: TimeTokenSheet): List<TimeTokenRow> =
    sheet.rows.filter { it.tokens.sum() != 0L }

internal fun TimeAnswer.isEmptyForDisplay(): Boolean = when (this) {
    is TimeAnswer.Projects -> projects.isEmpty()
    is TimeAnswer.Sheet -> sheet.rows.isEmpty()
    is TimeAnswer.Tokens -> visibleTokenRows(sheet).isEmpty()
    // The factory picker and summary still show with nothing done.
    is TimeAnswer.Factory -> false
}

internal fun tokenChartSeriesColor(model: TimeChartModel?, cliType: String): String? =
    model?.series?.firstOrNull { it.key == "cli:$cliType" }?.color?.takeIf(HEX_CHART_COLOR::matches)

private fun Color.toCssHex(): String = String.format(Locale.ROOT, "#%06X", toArgb() and 0x00FFFFFF)

private fun parseChartColor(value: String): Color? {
    if (!HEX_CHART_COLOR.matches(value)) return null
    val rgb = value.substring(1).toLongOrNull(16) ?: return null
    return Color(
        red = ((rgb shr 16) and 0xFF).toFloat() / 255,
        green = ((rgb shr 8) and 0xFF).toFloat() / 255,
        blue = (rgb and 0xFF).toFloat() / 255,
    )
}

private const val CHART_WIDTH = 700f
private const val CHART_HEIGHT = 290f
private const val CHART_LEGEND_ROW_HEIGHT = 48f
private const val CHART_LEGEND_GAP = 8f
private const val CHART_ASSET = "chartjs/chart.umd.min.js"
private val HEX_CHART_COLOR = Regex("^#[0-9a-fA-F]{6}$")

@Composable
private fun TokenTable(period: TimePeriod, sheet: TimeTokenSheet, rows: List<TimeTokenRow>, chartModel: TimeChartModel?) {
    val scrollState = rememberScrollState()
    Column(modifier = Modifier.fillMaxWidth()) {
        StatisticsTableRow(
            label = "CLI",
            metrics = sheet.columns.map { columnLabel(period, it) } + stringResource(R.string.time_total),
            scrollState = scrollState,
            header = true,
        )
        HorizontalDivider(color = HelmColors.Surface2)
        rows.forEachIndexed { index, row ->
            val seriesColor = tokenChartSeriesColor(chartModel, row.cliType)
                ?.let(::parseChartColor)
                ?: HelmColors.Statistics.Series[index % HelmColors.Statistics.Series.size]
            StatisticsTableRow(
                label = row.label,
                metrics = sheet.columns.indices.map { i -> formatTokens(row.tokens.getOrElse(i) { 0L }) } +
                    formatTokens(row.tokens.sum()),
                scrollState = scrollState,
                leadingColor = seriesColor,
                stripeIndex = index,
            )
        }
        HorizontalDivider(color = HelmColors.Surface2)
        StatisticsTableRow(
            label = stringResource(R.string.time_total),
            metrics = sheet.totals.map(::formatTokens) + formatTokens(sheet.totals.sum()),
            scrollState = scrollState,
            bold = true,
        )
    }
}

/** One folder: a table of only the columns that have time — a phone has no room for empty cells — then its total. */
@Composable
private fun Folder(title: String, row: TimeRow, columns: List<Long>, period: TimePeriod) {
    val scrollState = rememberScrollState()
    Column(modifier = Modifier.fillMaxWidth().padding(vertical = HelmSpacing.Sm)) {
        Text(text = title, color = HelmColors.Txt, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        TableHeader(stringResource(R.string.time_col_when), scrollState, includeTokens = true)
        var visibleIndex = 0
        columns.forEachIndexed { i, start ->
            val user = row.user.getOrElse(i) { 0 }
            val ai = row.ai.getOrElse(i) { 0 }
            val tokens = row.tokens.getOrElse(i) { 0 }
            if (user != 0 || ai != 0 || tokens != 0L) {
                TableRow(
                    columnLabel(period, start),
                    user,
                    ai,
                    scrollState = scrollState,
                    stripeIndex = visibleIndex++,
                    tokens = tokens,
                )
            }
        }
        HorizontalDivider(color = HelmColors.Surface2)
        TableRow(
            stringResource(R.string.time_total),
            row.user.sum(),
            row.ai.sum(),
            scrollState = scrollState,
            bold = true,
            tokens = row.tokens.sum(),
        )
    }
}

@Composable
private fun TableHeader(first: String, scrollState: ScrollState, includeTokens: Boolean = false) {
    StatisticsTableRow(
        label = first,
        metrics = listOf(
            stringResource(R.string.time_col_you),
            stringResource(R.string.time_col_ai),
            stringResource(R.string.time_col_multiplier),
        ) + listOfNotNull(if (includeTokens) stringResource(R.string.statistics_col_tokens) else null),
        scrollState = scrollState,
        header = true,
    )
    HorizontalDivider(color = HelmColors.Surface2)
}

@Composable
private fun TableRow(
    label: String,
    user: Int,
    ai: Int,
    scrollState: ScrollState,
    bold: Boolean = false,
    stripeIndex: Int? = null,
    onClick: (() -> Unit)? = null,
    tokens: Long? = null,
) {
    StatisticsTableRow(
        label = label,
        metrics = listOf(
            formatMinutes(user),
            formatMinutes(ai),
            formatMultiplier(ai, user),
        ) + listOfNotNull(tokens?.let { if (it == 0L) "–" else formatTokens(it) }),
        scrollState = scrollState,
        bold = bold,
        stripeIndex = stripeIndex,
        labelColor = if (onClick != null) HelmColors.Accent else HelmColors.Txt,
        onClick = onClick,
    )
}

@Composable
private fun StatisticsTableRow(
    label: String,
    metrics: List<String>,
    scrollState: ScrollState,
    header: Boolean = false,
    bold: Boolean = false,
    stripeIndex: Int? = null,
    labelColor: Color = if (header) HelmColors.Dim else HelmColors.Txt,
    leadingColor: Color? = null,
    onClick: (() -> Unit)? = null,
) {
    val baseStyle = if (header) MaterialTheme.typography.labelMedium else MaterialTheme.typography.bodyMedium
    val rowStyle = if (bold) baseStyle.copy(fontWeight = FontWeight.Bold) else baseStyle
    val rowModifier = Modifier
        .fillMaxWidth()
        .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        .then(stripeIndex?.let { Modifier.background(statisticsRowBackground(it)) } ?: Modifier)
        .padding(vertical = HelmSpacing.Sm)
    Row(modifier = rowModifier, verticalAlignment = Alignment.CenterVertically) {
        Row(
            modifier = Modifier
                .width(StatisticsLabelColumn)
                .padding(end = HelmSpacing.Sm),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (leadingColor != null) {
                Spacer(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(RoundedCornerShape(2.dp))
                        .background(leadingColor),
                )
                Spacer(modifier = Modifier.width(HelmSpacing.Xs))
            }
            Text(
                text = label,
                color = labelColor,
                style = rowStyle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        Row(
            modifier = Modifier.weight(1f).horizontalScroll(scrollState),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            metrics.forEachIndexed { index, metric ->
                Text(
                    text = metric,
                    color = if (header) HelmColors.Dim else HelmColors.Txt,
                    style = rowStyle.copy(fontFeatureSettings = "tnum"),
                    textAlign = TextAlign.End,
                    maxLines = 1,
                    modifier = Modifier
                        .width(StatisticsMetricColumn)
                        .padding(end = if (index < metrics.lastIndex) HelmSpacing.Sm else 0.dp),
                )
            }
        }
    }
}

internal fun statisticsRowBackground(index: Int): Color =
    if (index % 2 == 0) HelmColors.Surface else HelmColors.Surface2

private val StatisticsLabelColumn = 136.dp
private val StatisticsMetricColumn = 76.dp

private val TimePeriod.labelRes: Int
    get() = when (this) {
        TimePeriod.Hour -> R.string.time_period_hour
        TimePeriod.Day -> R.string.time_period_day
        TimePeriod.Week -> R.string.time_period_week
        TimePeriod.Month -> R.string.time_period_month
    }

/** Minutes as "3h05"; zero as an en dash, like the desktop pane. */
internal fun formatMinutes(minutes: Int): String =
    if (minutes == 0) "–" else "${minutes / 60}h${(minutes % 60).toString().padStart(2, '0')}"

/** AI minutes per human minute as "2.5×"; an en dash with no human time, like the desktop pane. */
internal fun formatMultiplier(ai: Int, user: Int): String =
    if (user <= 0) "–" else String.format(Locale.ROOT, "%.1f", ai.toDouble() / user).removeSuffix(".0") + "×"

private fun formatTokens(tokens: Long): String = when {
    tokens >= 1_000_000 -> compactTokens(tokens, 1_000_000, 2) + "M"
    tokens >= 1_000 -> compactTokens(tokens, 1_000, 1) + "k"
    else -> tokens.toString()
}

private fun compactTokens(tokens: Long, divisor: Long, scale: Int): String =
    BigDecimal.valueOf(tokens).divide(BigDecimal.valueOf(divisor), scale, RoundingMode.HALF_UP)
        .stripTrailingZeros().toPlainString()

private fun columnLabel(period: TimePeriod, startEpochMs: Long): String {
    val at = Instant.ofEpochMilli(startEpochMs).atZone(ZoneId.systemDefault())
    val pattern = when (period) {
        TimePeriod.Hour -> "HH:00"
        TimePeriod.Day -> "EEE d"
        TimePeriod.Week -> "'w/c' d MMM"
        TimePeriod.Month -> "MMMM"
    }
    return at.format(DateTimeFormatter.ofPattern(pattern))
}

private fun rangeLabel(ask: TimeAsk): String {
    val at = Instant.ofEpochMilli(ask.anchorEpochMs).atZone(ZoneId.systemDefault())
    val pattern = when (ask.period) {
        TimePeriod.Hour -> "EEE d MMM"
        TimePeriod.Day -> "'week of' d MMM"
        TimePeriod.Week -> "MMMM yyyy"
        TimePeriod.Month -> "yyyy"
    }
    return at.format(DateTimeFormatter.ofPattern(pattern))
}
