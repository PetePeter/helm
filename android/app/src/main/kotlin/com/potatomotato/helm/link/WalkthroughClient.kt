package com.potatomotato.helm.link

import com.potatomotato.helm.wire.MobileEnvelope
import com.potatomotato.helm.wire.MobileRecord.Walkthrough
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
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

    fun command(view: Walkthrough, action: String, text: String = "", mode: String? = null): Boolean {
        if (negotiatedProtocol() < 6 || state.value != view) return false
        val command = JSONObject()
            .put("v", MobileEnvelope.VERSION).put("t", "walkthrough_command")
            .put("walkthroughId", view.walkthroughId).put("stepId", view.stepId ?: JSONObject.NULL)
            .put("action", action)
        when (action) {
            "layout" -> command.put("layout", text)
            "comment", "case" -> {
                if (text.isBlank() || text.length > 4000) return false
                command.put("text", text)
                if (action == "case") command.put("mode", mode ?: return false)
            }
            "back", "next", "pause", "resume", "jump" -> Unit
            else -> return false
        }
        return send(command.toString().toByteArray())
    }
}
