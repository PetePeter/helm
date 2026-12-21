package com.potatomotato.helm.link

import com.potatomotato.helm.wire.MAX_ISSUE_TITLE_LENGTH
import com.potatomotato.helm.wire.MAX_INK_BATCH_POINTS
import com.potatomotato.helm.wire.MobileEnvelope
import com.potatomotato.helm.wire.MobileRecord.Walkthrough
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import com.potatomotato.helm.wire.InkBatch
import org.json.JSONArray
import org.json.JSONObject

/** The desktop owns the shared cursor. Never predict a seek locally. */
class WalkthroughClient(private val send: (ByteArray) -> Boolean) {
    internal var negotiatedProtocol: () -> Int = { 0 }
    private val state = MutableStateFlow<Walkthrough?>(null)
    val active = state.asStateFlow()

    internal fun clear() { state.value = null }

    internal fun receive(view: Walkthrough) {
        if (negotiatedProtocol() < 6) return
        if (view.status != "ended") state.value = view
        else if (state.value?.walkthroughId == view.walkthroughId) clear()
    }

    private fun transmit(command: JSONObject): Boolean {
        val bytes = command.toString().toByteArray()
        return bytes.size < MobileEnvelope.MAX_ENVELOPE_BYTES && send(bytes)
    }

    private fun target(view: Walkthrough, action: String) = JSONObject()
        .put("v", MobileEnvelope.VERSION).put("t", "walkthrough_command")
        .put("walkthroughId", view.walkthroughId).put("stepId", view.stepId ?: JSONObject.NULL)
        .put("action", action)

    internal fun stroke(view: Walkthrough, batch: InkBatch): Boolean {
        val current = state.value ?: return false
        val frame = view.frame ?: return false
        // A mirrored batch updates the view while the finger is still down. The first one on an
        // HTML/MD snapshot (addressed by its step id) also renames the frame; Helm maps the old id.
        val sameFrame = frame.id == view.stepId || frame.id == current.frame?.id
        if (negotiatedProtocol() < 6 || view.walkthroughId != current.walkthroughId ||
            view.stepId != current.stepId || !sameFrame ||
            batch.points.size !in 1..MAX_INK_BATCH_POINTS) return false
        val points = JSONArray()
        batch.points.forEach { points.put(JSONObject().put("x", it.x).put("y", it.y)) }
        return transmit(target(view, "stroke").put("frameId", frame.id).put("color", frame.color)
            .put("strokeId", batch.id).put("offset", batch.offset)
            .put("stroke", JSONObject().put("tool", "pen").put("points", points)))
    }

    fun command(view: Walkthrough, action: String, text: String = "", mode: String? = null): Boolean {
        if (negotiatedProtocol() < 6 || state.value != view) return false
        if (!view.reviewActions && action in listOf("answer", "frame", "skip", "select")) return false
        val command = target(view, action)
        when (action) {
            "answer" -> {
                val question = view.question ?: return false
                if (text !in question.options) return false
                command.put("questionId", question.id).put("text", text)
            }
            "frame" -> {
                if (view.frames.none { it.id == text }) return false
                command.put("frameId", text)
            }
            "skip" -> if (!view.canSkip) return false
            "select" -> {
                if (view.steps.none { it.id == text }) return false
                command.put("targetId", text)
            }
            "verdict" -> {
                if (view.stepId == null || text !in listOf("pass", "fail", "reset")) return false
                command.put("text", text)
            }
            "clear", "undo", "issue" -> {
                val frame = view.frame ?: return false
                if ((action == "undo" || (action == "issue" && mode == null)) &&
                    (!frame.frozen || frame.strokes.isEmpty())) return false
                command.put("frameId", frame.id)
                if (action == "issue" && mode != null) {
                    if (mode !in listOf("wait", "queue") || text.isBlank() || text.length > 4000) return false
                    command.put("title", text.trim().replace('\n', ' ').replace('\r', ' ').take(MAX_ISSUE_TITLE_LENGTH))
                        .put("text", text).put("mode", mode)
                } else if (action == "issue") {
                    if (text.isBlank() || text.length > MAX_ISSUE_TITLE_LENGTH || '\n' in text || '\r' in text) return false
                    command.put("title", text).put("text", "")
                }
            }
            "layout" -> command.put("layout", text)
            "comment", "case" -> {
                if (text.isBlank() || text.length > 4000) return false
                command.put("text", text)
                if (action == "case") command.put("mode", mode ?: return false)
            }
            "back", "next", "pause", "resume", "jump" -> Unit
            else -> return false
        }
        return transmit(command)
    }
}
