package com.potatomotato.helm.ui.walkthrough

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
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
    Column(Modifier.fillMaxSize().background(HelmColors.Bg)) {
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(HelmSpacing.Md),
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
            Text(stringResource(R.string.walk_position, view.index, view.count, view.liveIndex?.toString() ?: "—"),
                color = HelmColors.Accent, style = MaterialTheme.typography.labelLarge)
            Text(view.label.ifBlank { view.title }, color = HelmColors.Txt, maxLines = 2,
                overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
            if (view.description.isNotBlank()) MarkdownText(view.description)
            key(view.walkthroughId, view.stepId, view.frame?.id, view.image) {
                Preview(view, client) { failed = it }
            }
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

@Composable
private fun Preview(view: Walkthrough, client: WalkthroughClient, failure: (Boolean) -> Unit) {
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
    val size = if (aspect != null) Modifier.aspectRatio(aspect) else Modifier.padding(HelmSpacing.Xl)
    Box(Modifier.fillMaxWidth().background(HelmColors.Surface).then(size), contentAlignment = Alignment.Center) {
        bitmap?.let {
            Image(it, view.label, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.FillBounds)
            view.frame?.let { frame -> InkPad(view, frame, client, failure) }
        }
            ?: Text(stringResource(R.string.walk_no_image), color = HelmColors.Dim)
    }
    if (bitmap != null && view.frame != null) InkActions(view, client, failure)
}
