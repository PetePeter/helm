package com.potatomotato.helm.data

import com.potatomotato.helm.wire.WireShape
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

data class BroadcastRecipient(val sessionId: String, val name: String, val factoryManager: Boolean)

/** Why a session does not get the notice (docs/broadcast.md), in the order the sheet names them. */
enum class BroadcastSkip(val wire: String?) {
    Frozen("frozen"),
    AtPrompt("atPrompt"),
    NotAiChat("notAiChat"),
    FactoryMember("factoryMember"),
    ChildSession("childSession"),
    Helper("helper"),
    Operator("operator"),
    RemotePeer("remotePeer"),
    NotRunning("notRunning"),
    CliExited("cliExited"),
    NotReady("notReady"),

    /** Every reason a newer desktop has and this app does not know, added up. */
    Other(null),
}

data class BroadcastPreview(
    val recipients: List<BroadcastRecipient>,
    val skipped: List<Pair<BroadcastSkip, Int>>,
)

data class BroadcastFailure(val name: String, val error: String)

data class BroadcastResult(
    val sent: List<String>,
    val busy: Int,
    val unconfirmed: Int,
    val stillSending: Int,
    val failed: List<BroadcastFailure>,
) {
    /** Final, and no session has the text: the only case in which it may go out under a new id. */
    val reachedNobody: Boolean get() = sent.isEmpty() && busy + unconfirmed + stillSending == 0

    /** Every session was gone or skipped by the time it went out, so no other line would say anything. */
    val nobodyLeft: Boolean get() = reachedNobody && failed.isEmpty()
}

enum class BroadcastPhase {
    /** Nothing is out: the text can be changed. */
    Edit,

    /** Waiting for an answer, or for sessions that are still sending. */
    Sending,

    /** It may have arrived. The text is locked; only the same id and text may be repeated. */
    Unanswered,

    /** Some session has it and nothing is open any more. */
    Finished,
}

data class BroadcastState(
    /** This desktop answers the broadcast methods, so the action may be shown. */
    val offered: Boolean = false,
    /** This link's desktop refused, as opposed to not having answered yet. */
    val denied: Boolean = false,
    val preview: BroadcastPreview? = null,
    val previewError: String? = null,
    val text: String = "",
    val phase: BroadcastPhase = BroadcastPhase.Edit,
    val result: BroadcastResult? = null,
    val error: String? = null,
) {
    val canSend: Boolean
        get() = phase == BroadcastPhase.Edit && text.isNotBlank() && preview?.recipients?.isNotEmpty() == true
}

/** One notice as it goes over the wire. A retry repeats all of it. */
data class BroadcastAttempt(val requestId: String, val text: String, val desktop: String)

/**
 * The notice being written or sent. Held outside the sheet, so closing it, a rotation or a dead link
 * loses nothing.
 *
 * The desktop never sends one request id twice. That protects the user only while a notice that MAY
 * have arrived keeps its id, which is what [BroadcastPhase.Unanswered] is for.
 */
class BroadcastRepository {
    private val _state = MutableStateFlow(BroadcastState())
    val state: StateFlow<BroadcastState> = _state.asStateFlow()

    private var attempt: BroadcastAttempt? = null

    /** The current attempt may have reached the desktop: an answer was lost, or sessions had it. */
    private var mayHaveArrived = false

    /** The unsent text of each desktop that is not linked now. Whom a notice is for depends on the desktop. */
    private val parked = HashMap<String, String>()

    /** The send error is a refusal. Kept with that error, because later previews fail for reasons of their own. */
    private var errorIsRefusal = false

    /** The notice may have arrived and its fate is not known: it must survive a killed app. */
    @get:Synchronized
    val unsettled: Boolean
        get() = _state.value.phase == BroadcastPhase.Sending || _state.value.phase == BroadcastPhase.Unanswered

    /** A notice left unsettled by a killed app comes back locked. */
    @Synchronized
    fun restore(open: BroadcastAttempt) {
        attempt = open
        mayHaveArrived = true
        _state.value = _state.value.copy(text = open.text, phase = BroadcastPhase.Unanswered)
    }

    @Synchronized
    fun previewArrived(result: Any?): Boolean {
        val preview = parsePreview(result) ?: return false
        _state.value = _state.value.let {
            it.copy(offered = true, denied = false, preview = preview, previewError = null, error = it.errorButRefusal)
        }
        return true
    }

    @Synchronized
    fun previewFailed(message: String, denied: Boolean) {
        _state.value = _state.value.let {
            it.copy(offered = it.offered && !denied, denied = denied, preview = null, previewError = message)
        }
    }

    /** What the link's desktop offered is its own; the notice itself stays. */
    @Synchronized
    fun linkLost() {
        _state.value = _state.value.let {
            it.copy(offered = false, denied = false, preview = null, error = it.errorButRefusal)
        }
    }

    /** Each desktop has its own unsent text; with [to] null [from] was unpaired, and its text goes. A notice whose fate is open keeps its place: it is bound to its desktop by id. */
    @Synchronized
    fun desktopChanged(from: String, to: String?) {
        if (unsettled) return
        val current = _state.value
        if (to != null && current.phase == BroadcastPhase.Edit) parked[from] = current.text
        drop()
        _state.value = _state.value.copy(text = to?.let(parked::remove).orEmpty())
    }

    @Synchronized
    fun edit(text: String) {
        val current = _state.value
        if (current.phase != BroadcastPhase.Edit || current.text == text) return
        attempt = null
        _state.value = current.copy(text = text)
    }

    /** The notice to send now, or null when there is nothing to send or it is already on its way. */
    @Synchronized
    fun begin(desktop: String, newRequestId: () -> String): BroadcastAttempt? {
        val current = _state.value
        val next = when {
            current.canSend -> attempt?.takeIf { it.desktop == desktop }
                ?: BroadcastAttempt(newRequestId(), current.text, desktop)
            current.phase == BroadcastPhase.Unanswered -> attempt
            else -> null
        } ?: return null
        attempt = next
        _state.value = current.copy(phase = BroadcastPhase.Sending, error = null, result = current.result.takeIf { mayHaveArrived })
        return next
    }

    @Synchronized
    fun isSending(requestId: String): Boolean =
        attempt?.requestId == requestId && _state.value.phase == BroadcastPhase.Sending

    /**
     * False when the answer cannot be read, which says nothing about whether the notice arrived.
     * One that comes after the phone gave up still settles the notice, but never reopens the sending.
     */
    @Synchronized
    fun answered(requestId: String, result: Any?): Boolean {
        val current = _state.value
        if (attempt?.requestId != requestId || !unsettled) return true
        val parsed = parseResult(result) ?: return false
        val phase = when {
            parsed.stillSending > 0 -> current.phase
            parsed.reachedNobody -> BroadcastPhase.Edit
            else -> BroadcastPhase.Finished
        }
        mayHaveArrived = phase != BroadcastPhase.Edit
        if (phase == BroadcastPhase.Edit) attempt = null
        _state.value = current.copy(phase = phase, result = parsed, error = current.error.takeIf { parsed.stillSending > 0 })
        return true
    }

    /** No answer, or none in time ([message] null): only a repeat of the same id can tell. */
    @Synchronized
    fun unanswered(requestId: String, message: String?) {
        if (!isSending(requestId)) return
        mayHaveArrived = true
        errorIsRefusal = false
        _state.value = _state.value.copy(phase = BroadcastPhase.Unanswered, error = message)
    }

    /** This call sent nothing. An earlier one under the same id still may have. */
    @Synchronized
    fun notSent(requestId: String, message: String, refused: Boolean = false) {
        if (!isSending(requestId)) return
        errorIsRefusal = refused
        val phase = if (mayHaveArrived) BroadcastPhase.Unanswered else BroadcastPhase.Edit
        _state.value = _state.value.copy(phase = phase, error = message)
    }

    /** Forget the notice. What was already delivered stays delivered. */
    @Synchronized
    fun drop() {
        attempt = null
        mayHaveArrived = false
        _state.value = _state.value.copy(text = "", phase = BroadcastPhase.Edit, result = null, error = null)
    }

    /** A refusal is over once the desktop allows it again, or is gone. Any other error is still true. */
    private val BroadcastState.errorButRefusal: String?
        get() = error.takeUnless { errorIsRefusal }

    private fun parsePreview(result: Any?): BroadcastPreview? {
        val json = result as? JSONObject
        val recipients = json?.opt("recipients") as? JSONArray
            ?: return WireShape.undecodable("a broadcast preview", "an object with a recipients array", result)
        val counts = json.optJSONObject("skipped") ?: JSONObject()
        val skipped = counts.keys().asSequence()
            .groupBy { key -> BroadcastSkip.entries.firstOrNull { it.wire == key } ?: BroadcastSkip.Other }
            .map { (skip, keys) -> skip to keys.sumOf { counts.optInt(it) } }
            .filter { it.second > 0 }
            .sortedBy { it.first }
        return BroadcastPreview(
            recipients = recipients.objects().map {
                BroadcastRecipient(it.optString("sessionId"), it.optString("name"), it.optString("kind") == "factoryManager")
            },
            skipped = skipped,
        )
    }

    private fun parseResult(result: Any?): BroadcastResult? {
        val json = result as? JSONObject
        val sent = json?.opt("sent") as? JSONArray
        val queued = json?.opt("queued") as? JSONArray
        val failed = json?.opt("failed") as? JSONArray
        if (sent == null || queued == null || failed == null) {
            return WireShape.undecodable("a broadcast result", "an object with sent, queued and failed arrays", result)
        }
        val reasons = queued.objects().map { it.optString("reason") }
        val sending = reasons.count { it == "sending" }
        val busy = reasons.count { it == "busy" }
        return BroadcastResult(
            sent = sent.objects().map { it.optString("name") },
            busy = busy,
            // A reason this app does not know is one it cannot call delivered.
            unconfirmed = reasons.size - sending - busy,
            stillSending = sending,
            failed = failed.objects().map { BroadcastFailure(it.optString("name"), it.optString("error")) },
        )
    }

    private fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { opt(it) as? JSONObject }
}
