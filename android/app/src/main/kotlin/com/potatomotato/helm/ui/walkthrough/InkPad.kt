package com.potatomotato.helm.ui.walkthrough

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.potatomotato.helm.R
import com.potatomotato.helm.link.InkGesture
import com.potatomotato.helm.link.WalkthroughClient
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing
import com.potatomotato.helm.wire.MAX_ISSUE_TITLE_LENGTH
import com.potatomotato.helm.wire.InkFrame
import com.potatomotato.helm.wire.InkPoint
import com.potatomotato.helm.wire.MobileRecord.Walkthrough
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs

@Composable
internal fun InkPad(view: Walkthrough, frame: InkFrame, client: WalkthroughClient, failure: (Boolean) -> Unit) {
    val draft = remember { mutableStateListOf<InkPoint>() }
    val label = stringResource(R.string.walk_ink)
    val color = remember(frame.color) { Color(android.graphics.Color.parseColor(frame.color)) }
    Canvas(Modifier.fillMaxSize().clipToBounds().semantics { contentDescription = label }
        .pointerInput(frame.id) {
            coroutineScope {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    val gesture = InkGesture()
                    var failed = false
                    fun flush() {
                        while (!failed) {
                            val batch = gesture.flush() ?: break
                            failed = !client.stroke(view, batch)
                            failure(failed)
                        }
                    }
                    fun add(p: Offset) {
                        if (draft.size >= 5000) return
                        val point = frame.point(p.x, p.y, size.width, size.height)
                        if (point != draft.lastOrNull()) {
                            draft.add(point)
                            gesture.add(point)
                        }
                    }
                    add(down.position)
                    val ticker = launch {
                        while (!failed) {
                            delay(50)
                            flush()
                        }
                    }
                    try {
                        while (true) {
                            val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            change.consume()
                            add(change.position)
                            if (!change.pressed) break
                        }
                        flush()
                    } finally {
                        ticker.cancel()
                        draft.clear()
                    }
                }
            }
        }) {
        val sx = size.width / frame.width
        val sy = size.height / frame.height
        val width = maxOf(2f, frame.width / 220f) * sx
        val style = Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round)
        fun paint(points: List<InkPoint>, box: Boolean) {
            val first = points.firstOrNull() ?: return
            val start = Offset(first.x * sx, first.y * sy)
            if (box) {
                val end = points.last()
                val top = Offset(minOf(first.x, end.x) * sx, minOf(first.y, end.y) * sy)
                drawRect(color, top, Size(abs(first.x - end.x) * sx, abs(first.y - end.y) * sy), style = style)
            } else if (points.size == 1) {
                drawCircle(color, width / 2, start)
            } else {
                val path = Path()
                path.moveTo(start.x, start.y)
                points.forEach { path.lineTo(it.x * sx, it.y * sy) }
                drawPath(path, color, style = style)
            }
        }
        frame.strokes.forEach { paint(it.points, it.box) }
        paint(draft, false)
    }
}

@Composable
internal fun InkActions(view: Walkthrough, client: WalkthroughClient, failure: (Boolean) -> Unit) {
    val frame = view.frame ?: return
    var title by remember { mutableStateOf<String?>(null) }
    val enabled = frame.frozen && frame.strokes.isNotEmpty()
    if (title != null && enabled) {
        OutlinedTextField(title.orEmpty(), { if (it.length <= MAX_ISSUE_TITLE_LENGTH) title = it }, Modifier.fillMaxWidth(),
            singleLine = true, label = { Text(stringResource(R.string.walk_issue_title)) })
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
        if (title == null || !enabled) {
            GhostButton(stringResource(R.string.walk_undo), { failure(!client.command(view, "undo")) },
                Modifier.weight(1f), enabled, compact = true)
        } else {
            GhostButton(stringResource(R.string.pairing_cancel), { title = null }, Modifier.weight(1f), compact = true)
        }
        GhostButton(stringResource(R.string.walk_issue), {
            if (title == null) title = ""
            else {
                val sent = client.command(view, "issue", title.orEmpty().trim())
                failure(!sent)
                if (sent) title = null
            }
        }, Modifier.weight(1f), enabled && (title == null || !title.isNullOrBlank()),
            contentColor = HelmColors.Accent, compact = true)
    }
}
