package com.potatomotato.helm.ui.walkthrough

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.potatomotato.helm.R
import com.potatomotato.helm.link.WalkthroughClient
import com.potatomotato.helm.ui.chat.Composer
import com.potatomotato.helm.ui.chat.ComposerSwap
import com.potatomotato.helm.ui.components.CircleStyle
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.HelmChip
import com.potatomotato.helm.ui.components.HelmIconButton
import com.potatomotato.helm.ui.components.HelmIcons
import com.potatomotato.helm.ui.components.MarkdownText
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize
import com.potatomotato.helm.ui.theme.HelmSpacing
import com.potatomotato.helm.voice.AndroidTtsEngine
import com.potatomotato.helm.wire.MobileRecord.Walkthrough
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun WalkthroughEntry(view: Walkthrough, open: () -> Unit) {
    GhostButton(stringResource(R.string.walk_open, view.title), open, Modifier.fillMaxWidth(),
        compact = true, contentColor = HelmColors.Accent)
}

internal fun twoPane(widthDp: Float) = widthDp >= 600f

/** Extra-case mode cycles off → wait → queue → off from one composer toggle. */
internal fun nextCaseMode(mode: String?): String? = when (mode) {
    null -> "wait"
    "wait" -> "queue"
    else -> null
}

/** Tapping the active verdict again clears it, so ✓/✗ are toggles rather than a dropdown. */
internal fun verdictFor(current: String?, tapped: String): String = if (current == tapped) "reset" else tapped

/**
 * The phone presenter view. The slide is only title, preview and description;
 * every control lives in one bottom bar, the ⋯ sheet, or the composer. Drawing
 * is a mode entered by long-pressing the preview, so the preview can otherwise
 * be tapped to open fullscreen with pinch-zoom.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WalkthroughScreen(
    view: Walkthrough,
    client: WalkthroughClient,
    openPlan: (String) -> Unit,
    onCall: (() -> Unit)?,
    close: () -> Unit,
) {
    BackHandler(onBack = close)
    var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue()) }
    var mode by rememberSaveable { mutableStateOf<String?>(null) }
    var read by rememberSaveable { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var sheet by rememberSaveable { mutableStateOf<String?>(null) }
    var fullscreen by rememberSaveable(view.stepId, view.frame?.id) { mutableStateOf(false) }
    val context = LocalContext.current
    LaunchedEffect(view.undoRefused) {
        if (view.undoRefused) android.widget.Toast.makeText(context, R.string.walk_undo_refused,
            android.widget.Toast.LENGTH_SHORT).show()
    }
    if (read) {
        val voice = remember(context) { AndroidTtsEngine(context) }
        DisposableEffect(voice) { onDispose { voice.release() } }
        val narration = view.caption.ifBlank { view.description }
        LaunchedEffect(view.stepId, narration) {
            voice.stop()
            if (narration.isNotBlank()) voice.speak(narration) {}
        }
    }
    fun act(action: String, value: String = "") {
        failed = !client.command(view, action, value, mode)
    }
    val bitmap = rememberWalkBitmap(view.image)
    var issue by rememberSaveable(view.stepId, view.frame?.id) { mutableStateOf<String?>(null) }
    val editor: @Composable () -> Unit = {
        BackHandler { issue = null }
        if (failed) Text(stringResource(R.string.walk_failed), color = HelmColors.Danger)
        IssueEditor(view, issue.orEmpty(), { issue = it }, { action ->
            val comment = issue.orEmpty().trim()
            failed = if (action == "try") !client.command(view, "case", comment, "queue")
                else !client.command(view, "issue", comment, action)
            if (!failed) issue = null
        }, { issue = null })
    }
    val slide: @Composable () -> Unit = {
        Column(Modifier.fillMaxSize().background(HelmColors.Bg)) {
            Column(Modifier.weight(1f).fillMaxWidth().padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
                verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                Text(view.label.ifBlank { view.title }, color = HelmColors.Txt, maxLines = 2,
                    overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                key(view.walkthroughId, view.stepId, view.frame?.id, view.image) {
                    Preview(view, client, bitmap, Modifier.weight(1f), { fullscreen = true },
                        { failed = it }, { issue = "" })
                }
                val text = listOf(view.description, view.caption, view.note).filter { it.isNotBlank() }
                if (text.isNotEmpty() || view.skipped) Column(Modifier.heightIn(max = 140.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(HelmSpacing.Xs)) {
                    if (view.skipped) Text(stringResource(R.string.walk_skipped), color = HelmColors.Dim)
                    text.forEach { MarkdownText(it) }
                }
            }
            view.question?.let { question ->
                Text(question.prompt, Modifier.padding(horizontal = HelmSpacing.Md), color = HelmColors.Accent)
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(HelmSpacing.Sm),
                    horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                    question.options.forEach { option -> HelmChip(option, false, { act("answer", option) }) }
                }
            }
            if (view.waiting || view.queued) Text(stringResource(if (view.waiting) R.string.walk_waiting else R.string.walk_queued),
                Modifier.padding(horizontal = HelmSpacing.Md), color = HelmColors.Dim, style = MaterialTheme.typography.bodySmall)
            if (failed) Text(stringResource(if (draft.text.length > 4000) R.string.walk_limit else R.string.walk_failed),
                Modifier.padding(horizontal = HelmSpacing.Md), color = HelmColors.Danger)
            WalkBar(view, ::act, steps = { sheet = "steps" }, more = { sheet = "more" })
            Composer(draft, { draft = it }, ComposerSwap(HelmIcons.Chat, R.string.session_tab_chat, close),
                onCall = onCall, onAttach = null,
                placeholderRes = when (mode) {
                    "wait" -> R.string.walk_case_wait
                    "queue" -> R.string.walk_case_queue
                    else -> R.string.walk_comment
                },
                onSend = { text ->
                    act(if (mode == null) "comment" else "case", text.trim())
                    if (!failed) {
                        draft = TextFieldValue()
                        mode = null
                    }
                },
                leading = {
                    HelmIconButton(HelmIcons.Clock, stringResource(R.string.walk_case_mode), { mode = nextCaseMode(mode) },
                        style = if (mode == null) CircleStyle.Surface else CircleStyle.Accent,
                        enabled = view.stepId != null)
                })
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds().background(HelmColors.Bg)) {
        if (twoPane(maxWidth.value)) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f)) { slide() }
                Column(Modifier.width((this@BoxWithConstraints.maxWidth * 0.36f).coerceAtMost(360.dp)).fillMaxHeight()
                    .background(HelmColors.Surface)) {
                    if (issue != null) Column(Modifier.weight(1f)) { editor() }
                    StepList(view, Modifier.weight(1f)) { act("select", it) }
                }
            }
        } else if (issue != null) {
            Column(Modifier.fillMaxSize()) { editor() }
        } else slide()
    }
    if (sheet != null) ModalBottomSheet({ sheet = null }, containerColor = HelmColors.Surface) {
        if (sheet == "steps") StepList(view, Modifier.fillMaxHeight(0.65f)) {
            act("select", it)
            if (!failed) sheet = null
        } else MoreSheet(view, read, { read = !read }, ::act, openPlan) { sheet = null }
    }
    if (fullscreen && bitmap != null) FullscreenPreview(bitmap, view.label) { fullscreen = false }
}

@Composable
private fun WalkBar(view: Walkthrough, act: (String, String) -> Unit, steps: () -> Unit, more: () -> Unit) {
    val paused = view.status == "paused"
    Row(Modifier.fillMaxWidth().background(HelmColors.Surface).padding(horizontal = HelmSpacing.Sm),
        verticalAlignment = Alignment.CenterVertically) {
        BarIcon(HelmIcons.ChevronLeft, stringResource(R.string.walk_back), view.index > 1) { act("back", "") }
        BarIcon(if (paused) HelmIcons.Play else HelmIcons.Pause,
            stringResource(if (paused) R.string.walk_resume else R.string.walk_pause), !view.waiting) {
            act(if (paused) "resume" else "pause", "")
        }
        BarIcon(HelmIcons.ChevronRight, stringResource(R.string.walk_next), view.index in 1 until view.count) { act("next", "") }
        Spacer(Modifier.weight(1f))
        HelmChip(stringResource(R.string.walk_counter, view.index, view.count), true, steps,
            contentPadding = PaddingValues(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Xs))
        Spacer(Modifier.weight(1f))
        val verdict = view.verdict
        val canJudge = view.stepId != null
        BarIcon(HelmIcons.Check, stringResource(R.string.walk_pass), canJudge,
            tint = HelmColors.Success, selected = verdict == "pass") { act("verdict", verdictFor(verdict, "pass")) }
        BarIcon(HelmIcons.Close, stringResource(R.string.walk_fail), canJudge,
            tint = HelmColors.Danger, selected = verdict == "fail") { act("verdict", verdictFor(verdict, "fail")) }
        BarIcon(HelmIcons.More, stringResource(R.string.walk_more), true, onClick = more)
    }
}

@Composable
private fun BarIcon(
    icon: ImageVector,
    label: String,
    enabled: Boolean,
    tint: Color = HelmColors.Txt,
    selected: Boolean = false,
    onClick: () -> Unit,
) {
    IconButton(onClick, enabled = enabled,
        modifier = if (selected) Modifier.clip(RoundedCornerShape(50)).background(tint.copy(alpha = 0.16f)) else Modifier) {
        Icon(icon, label, tint = if (enabled) tint else HelmColors.Faint)
    }
}

@Composable
private fun MoreSheet(
    view: Walkthrough,
    read: Boolean,
    toggleRead: () -> Unit,
    act: (String, String) -> Unit,
    openPlan: (String) -> Unit,
    dismiss: () -> Unit,
) {
    fun run(action: String, value: String = "") { act(action, value); dismiss() }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = HelmSpacing.Lg)) {
        SheetRow(HelmIcons.Speaker, stringResource(R.string.walk_voice),
            stringResource(if (read) R.string.walk_on else R.string.walk_off), onClick = toggleRead)
        if (view.following == false && (view.liveIndex ?: 0) > 0)
            SheetRow(HelmIcons.ArrowDown, stringResource(R.string.walk_jump),
                stringResource(R.string.walk_live_step, view.liveIndex ?: 0)) { run("jump") }
        view.before?.let { SheetRow(HelmIcons.Split, stringResource(R.string.walk_before)) { run("select", it) } }
        view.after?.let { SheetRow(HelmIcons.Split, stringResource(R.string.walk_after)) { run("select", it) } }
        if (view.frames.size > 1) {
            SheetRow(HelmIcons.Image, stringResource(R.string.walk_frames), null, null)
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = HelmSpacing.Lg),
                horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                view.frames.forEachIndexed { i, frame ->
                    HelmChip("${i + 1} ${frame.label}".trim(), view.frame?.id == frame.id, { run("frame", frame.id) })
                }
            }
        }
        if (view.canSkip) SheetRow(HelmIcons.SkipForward, stringResource(R.string.walk_skip)) { run("skip") }
        view.issues.forEach { issue ->
            SheetRow(HelmIcons.File, issue.label) { dismiss(); openPlan(issue.planId) }
        }
        if (view.stepId != null)
            SheetRow(HelmIcons.Spark, stringResource(R.string.walk_outcome, view.outcome), null, null)
    }
}

@Composable
private fun SheetRow(icon: ImageVector, label: String, trailing: String? = null, onClick: (() -> Unit)?) {
    Row(Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        .padding(horizontal = HelmSpacing.Lg, vertical = HelmSpacing.Md),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Md)) {
        Icon(icon, null, tint = HelmColors.Dim)
        Text(label, Modifier.weight(1f), color = HelmColors.Txt)
        if (trailing != null) Text(trailing, color = HelmColors.Dim, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun StepList(view: Walkthrough, modifier: Modifier, select: (String) -> Unit) {
    val list = rememberLazyListState()
    LaunchedEffect(view.stepId, view.steps.size) {
        val index = view.steps.indexOfFirst { it.id == view.stepId }
        if (index >= 0) list.scrollToItem(index)
    }
    LazyColumn(modifier.padding(horizontal = HelmSpacing.Sm), state = list) {
        items(view.steps) { step ->
            val selected = step.id == view.stepId
            GhostButton("${step.number}. ${step.label} · ${step.status}", { select(step.id) },
                contentColor = if (selected) HelmColors.Accent else HelmColors.Txt)
        }
    }
}

@Composable
private fun rememberWalkBitmap(encoded: String?): ImageBitmap? {
    val bitmap by produceState<ImageBitmap?>(null, encoded) {
        val data = encoded ?: return@produceState
        value = withContext(Dispatchers.Default) {
            val bytes = try { Base64.decode(data, Base64.DEFAULT) } catch (_: IllegalArgumentException) { return@withContext null }
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth !in 1..1600 || bounds.outHeight !in 1..1600) return@withContext null
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }
    }
    return bitmap
}

/**
 * Fills the space the slide gives it. Tap opens fullscreen; long-press starts
 * drawing on an inkable frame, or opens the "just try this" editor when there
 * is no frame to draw on. While drawing, only the Undo / Done / ✕ pill shows.
 */
@Composable
private fun Preview(
    view: Walkthrough,
    client: WalkthroughClient,
    bitmap: ImageBitmap?,
    modifier: Modifier,
    expand: () -> Unit,
    failure: (Boolean) -> Unit,
    raise: () -> Unit,
) {
    var drawing by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(12.dp)
    BoxWithConstraints(modifier.fillMaxWidth().clip(shape).background(HelmColors.Surface2)
        .border(HelmSize.Hairline, if (drawing) HelmColors.Accent else HelmColors.Line, shape),
        contentAlignment = Alignment.Center) {
        val image = bitmap
        val aspect = view.imageAspect ?: image?.let { it.width.toFloat() / it.height }
        if (image == null || aspect == null) {
            Text(stringResource(R.string.walk_no_image), Modifier.padding(HelmSpacing.Xl), color = HelmColors.Dim)
            return@BoxWithConstraints
        }
        // Image and ink share one fitted rectangle so stroke points map to source pixels.
        val width = minOf(maxWidth, maxHeight * aspect)
        Box(Modifier.size(width, width / aspect)) {
            Image(image, view.label, Modifier.fillMaxSize(), contentScale = ContentScale.FillBounds)
            val frame = view.frame
            if (drawing && frame != null) InkPad(view, frame, client, failure)
            else Box(Modifier.fillMaxSize().pointerInput(frame?.id) {
                detectTapGestures(onTap = { expand() }, onLongPress = { if (frame != null) drawing = true else raise() })
            })
        }
        if (drawing && view.frame != null) {
            BackHandler { drawing = false }
            DrawPill(view, client, failure, done = { drawing = false; raise() }, cancel = {
                failure(!client.command(view, "clear"))
                drawing = false
            }, modifier = Modifier.align(Alignment.TopCenter).padding(top = HelmSpacing.Sm))
        } else Icon(HelmIcons.Expand, stringResource(R.string.walk_fullscreen), tint = HelmColors.Dim,
            modifier = Modifier.align(Alignment.BottomEnd).padding(HelmSpacing.Sm).size(18.dp))
    }
}

@Composable
private fun DrawPill(
    view: Walkthrough,
    client: WalkthroughClient,
    failure: (Boolean) -> Unit,
    done: () -> Unit,
    cancel: () -> Unit,
    modifier: Modifier,
) {
    val frame = view.frame ?: return
    val pill = RoundedCornerShape(50)
    Row(modifier.clip(pill).background(HelmColors.Surface).border(HelmSize.Hairline, HelmColors.Line, pill)
        .padding(horizontal = HelmSpacing.Sm), verticalAlignment = Alignment.CenterVertically) {
        Icon(HelmIcons.Pencil, null, tint = HelmColors.Accent, modifier = Modifier.padding(horizontal = HelmSpacing.Xs).size(20.dp))
        BarIcon(HelmIcons.Undo, stringResource(R.string.walk_undo), frame.frozen && frame.strokes.isNotEmpty()) {
            failure(!client.command(view, "undo"))
        }
        Text(stringResource(R.string.walk_done), Modifier.clip(pill).clickable(onClick = done)
            .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm), color = HelmColors.Accent,
            style = MaterialTheme.typography.labelLarge)
        BarIcon(HelmIcons.Close, stringResource(R.string.walk_cancel), true, onClick = cancel)
    }
}

@Composable
private fun FullscreenPreview(image: ImageBitmap, label: String, dismiss: () -> Unit) {
    Dialog(dismiss, DialogProperties(usePlatformDefaultWidth = false)) {
        var scale by remember { mutableFloatStateOf(1f) }
        var offset by remember { mutableStateOf(Offset.Zero) }
        Box(Modifier.fillMaxSize().background(HelmColors.Bg)
            .pointerInput(Unit) {
                detectTransformGestures { _, pan, zoom, _ ->
                    scale = (scale * zoom).coerceIn(1f, 6f)
                    offset = if (scale == 1f) Offset.Zero else offset + pan
                }
            }
            .pointerInput(Unit) {
                detectTapGestures(onDoubleTap = {
                    scale = if (scale > 1f) 1f else 2.5f
                    offset = Offset.Zero
                })
            }) {
            Image(image, label, Modifier.fillMaxSize().graphicsLayer {
                scaleX = scale
                scaleY = scale
                translationX = offset.x
                translationY = offset.y
            }, contentScale = ContentScale.Fit)
            HelmIconButton(HelmIcons.Close, stringResource(R.string.walk_cancel), dismiss,
                Modifier.align(Alignment.TopEnd).padding(HelmSpacing.Md), style = CircleStyle.Surface)
        }
    }
}
