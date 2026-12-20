package com.potatomotato.helm.ui.walkthrough

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.BottomSheetScaffold
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.rememberBottomSheetScaffoldState
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import com.potatomotato.helm.R
import com.potatomotato.helm.link.WalkthroughClient
import com.potatomotato.helm.ui.chat.Composer
import com.potatomotato.helm.ui.chat.ComposerSwap
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.HelmChip
import com.potatomotato.helm.ui.components.HelmIcons
import com.potatomotato.helm.ui.components.MarkdownText
import com.potatomotato.helm.ui.theme.HelmColors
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WalkthroughScreen(view: Walkthrough, client: WalkthroughClient, openPlan: (String) -> Unit, close: () -> Unit) {
    BackHandler(onBack = close)
    var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue()) }
    var mode by rememberSaveable { mutableStateOf<String?>(null) }
    var read by rememberSaveable { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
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
    val slide: @Composable (Dp) -> Unit = { height ->
        Column(Modifier.fillMaxSize().background(HelmColors.Bg)) {
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(HelmSpacing.Md),
                verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                Text(stringResource(R.string.walk_position, view.index, view.count, view.liveIndex?.toString() ?: "—"),
                    color = HelmColors.Accent, style = MaterialTheme.typography.labelLarge)
                Text(view.label.ifBlank { view.title }, color = HelmColors.Txt, maxLines = 2,
                    overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                if (view.description.isNotBlank()) MarkdownText(view.description)
                view.question?.let { question ->
                    Text(question.prompt, color = HelmColors.Accent)
                    question.options.forEach { option -> GhostButton(option, { act("answer", option) }) }
                }
                if (view.frames.size > 1) {
                    view.frames.forEachIndexed { i, frame ->
                        HelmChip("${i + 1} / ${view.frames.size} ${frame.label}", view.frame?.id == frame.id,
                            { act("frame", frame.id) })
                    }
                }
                key(view.walkthroughId, view.stepId, view.frame?.id, view.image) {
                    Preview(view, client, height * 0.42f, { failed = it }, { issue = "" })
                }
                if (view.stepId != null && view.frame == null)
                    GhostButton(stringResource(R.string.walk_try), { issue = "" })
                view.before?.let { GhostButton(stringResource(R.string.walk_before), { act("select", it) }) }
                view.after?.let { GhostButton(stringResource(R.string.walk_after), { act("select", it) }) }
                if (view.canSkip) GhostButton(stringResource(R.string.walk_skip), { act("skip") })
                if (view.skipped) Text(stringResource(R.string.walk_skipped), color = HelmColors.Dim)
                if (view.stepId != null) Box {
                    var expanded by remember(view.stepId) { mutableStateOf(false) }
                    GhostButton(stringResource(R.string.walk_status, view.verdict ?: view.outcome, view.outcome),
                        { expanded = true }, compact = true)
                    androidx.compose.material3.DropdownMenu(expanded, { expanded = false }) {
                        listOf("pass", "fail", "reset").forEach { value ->
                            androidx.compose.material3.DropdownMenuItem(text = { Text(value) }, onClick = {
                                expanded = false
                                act("verdict", value)
                            })
                        }
                    }
                }
                if (view.note.isNotBlank()) Text(view.note, color = HelmColors.Txt, style = MaterialTheme.typography.bodyMedium)
                view.issues.forEach { issue ->
                    GhostButton(issue.label, { openPlan(issue.planId) }, contentColor = HelmColors.Accent)
                }
                if (view.caption.isNotBlank()) Text(view.caption, color = HelmColors.Txt,
                    style = MaterialTheme.typography.bodyMedium, modifier = Modifier.heightIn(max = HelmSpacing.Xl * 4).verticalScroll(rememberScrollState()))
                Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                    GhostButton(stringResource(R.string.walk_back), { act("back") }, Modifier.weight(1f), view.index > 1, compact = true)
                    val paused = view.status == "paused"
                    GhostButton(stringResource(if (paused) R.string.walk_resume else R.string.walk_pause),
                        { act(if (paused) "resume" else "pause") }, Modifier.weight(1f), !view.waiting,
                        contentColor = HelmColors.Accent, compact = true)
                    GhostButton(stringResource(R.string.walk_next), { act("next") }, Modifier.weight(1f),
                        view.index in 1 until view.count, compact = true)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                    listOf("frame" to R.string.walk_frame, "slides" to R.string.walk_slides, "sidebar" to R.string.walk_sidebar)
                        .forEach { (layout, label) ->
                            HelmChip(stringResource(label), view.layout == layout, { act("layout", layout) }, Modifier.weight(1f))
                        }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    GhostButton(stringResource(R.string.walk_jump), { act("jump") }, Modifier.weight(1f),
                        view.following == false && (view.liveIndex ?: 0) > 0, compact = true)
                    HelmChip(stringResource(R.string.walk_voice), read, { read = !read })
                }
            }
            Row(Modifier.fillMaxWidth().padding(HelmSpacing.Sm), horizontalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
                listOf("wait" to R.string.walk_wait, "queue" to R.string.walk_queue).forEach { (option, label) ->
                    val pending = if (option == "wait") view.waiting else view.queued
                    HelmChip(stringResource(label) + if (pending) " •" else "", mode == option,
                        if (view.stepId == null) null else ({ mode = option.takeUnless { it == mode } }), Modifier.weight(1f))
                }
            }
            if (failed) Text(stringResource(if (draft.text.length > 4000) R.string.walk_limit else R.string.walk_failed),
                color = HelmColors.Danger)
            Composer(draft, { draft = it }, ComposerSwap(HelmIcons.Chat, R.string.session_tab_chat, close),
                onCall = null, onAttach = null, placeholderRes = if (mode == null) R.string.walk_comment else R.string.walk_case,
                onSend = { text ->
                    act(if (mode == null) "comment" else "case", text.trim())
                    if (!failed) {
                        draft = TextFieldValue()
                        mode = null
                    }
                })
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds().background(HelmColors.Bg)) {
        val height = maxHeight
        if (twoPane(maxWidth.value)) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f)) { slide(height) }
                Column(Modifier.width((this@BoxWithConstraints.maxWidth * 0.36f).coerceAtMost(360.dp)).fillMaxHeight()
                    .background(HelmColors.Surface)) {
                    if (issue != null) Column(Modifier.weight(1f)) { editor() }
                    StepList(view, Modifier.weight(1f)) { act("select", it) }
                }
            }
        } else if (issue != null) {
            Column(Modifier.fillMaxSize()) { editor() }
        } else if (view.steps.isEmpty()) {
            slide(height)
        } else {
            val scaffold = rememberBottomSheetScaffoldState()
            val sheet = scaffold.bottomSheetState
            val scope = rememberCoroutineScope()
            fun collapse() { scope.launch { sheet.partialExpand() } }
            BackHandler(sheet.currentValue == androidx.compose.material3.SheetValue.Expanded) { collapse() }
            BottomSheetScaffold(scaffoldState = scaffold, sheetPeekHeight = 56.dp,
                sheetContainerColor = HelmColors.Surface, sheetDragHandle = null,
                sheetContent = {
                    GhostButton(stringResource(R.string.walk_steps, view.count), {
                        if (sheet.currentValue == androidx.compose.material3.SheetValue.Expanded) collapse()
                        else scope.launch { sheet.expand() }
                    }, Modifier.height(56.dp), contentColor = HelmColors.Accent)
                    StepList(view, Modifier.fillMaxHeight(0.65f)) {
                        act("select", it)
                        if (!failed) collapse()
                    }
                }) { padding -> Box(Modifier.padding(padding)) { slide(height) } }
        }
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
private fun Preview(view: Walkthrough, client: WalkthroughClient, maxHeight: Dp, failure: (Boolean) -> Unit, raise: () -> Unit) {
    val bitmap by produceState<ImageBitmap?>(null, view.image) {
        val encoded = view.image ?: return@produceState
        value = withContext(Dispatchers.Default) {
            val bytes = try { Base64.decode(encoded, Base64.DEFAULT) } catch (_: IllegalArgumentException) { return@withContext null }
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth !in 1..1600 || bounds.outHeight !in 1..1600) return@withContext null
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }
    }
    val aspect = view.imageAspect ?: bitmap?.let { it.width.toFloat() / it.height }
    // Keep scrollable space outside the ink surface even in landscape. The image
    // and canvas must use the same fitted rectangle for source-pixel mapping.
    Box(Modifier.fillMaxWidth().background(HelmColors.Surface), contentAlignment = Alignment.Center) {
        val image = bitmap
        if (image != null && aspect != null) {
            Box(Modifier.heightIn(max = maxHeight).aspectRatio(aspect)) {
                Image(image, view.label, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.FillBounds)
                view.frame?.let { frame -> InkPad(view, frame, client, failure) }
            }
        } else Text(stringResource(R.string.walk_no_image), Modifier.padding(HelmSpacing.Xl), color = HelmColors.Dim)
    }
    if (bitmap != null && view.frame != null) InkActions(view, client, failure, raise)
}
