package com.potatomotato.helm.link

import com.potatomotato.helm.data.PlanChatRepository
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanChatWire
import com.potatomotato.helm.data.PlanSend
import java.util.UUID

/**
 * The user's conversation with a plan (docs/plan-chat.md).
 *
 * Helm's notices carry no content and cover every plan, so one costs a read only
 * while its plan is on screen, and never more than one read at a time: a burst
 * becomes the read under way plus one more.
 */
class PlanChatClient internal constructor(
    private val core: HelmClient,
    val state: PlanChatRepository,
) {
    enum class Surface { Chat, Notebook }

    private data class Read(val planId: String, val surface: Surface)

    private val lock = Any()
    private var shown: Read? = null
    private val underWay = HashSet<Read>()
    private val owed = HashSet<Read>()

    /** This part of the plan is in front of the user from now on, so it is read and kept current. */
    fun show(planId: String, surface: Surface) {
        synchronized(lock) { shown = Read(planId, surface) }
        refresh(planId, surface)
    }

    fun hide() = synchronized(lock) { shown = null }

    /** The plan on screen was another desktop's: its id means nothing to the next one. */
    internal fun clear() {
        synchronized(lock) {
            shown = null
            owed.clear()
        }
        state.clear()
    }

    internal fun onChanged() {
        synchronized(lock) { shown }?.let { refresh(it.planId, it.surface) }
    }

    fun refresh(planId: String, surface: Surface) {
        val read = Read(planId, surface)
        synchronized(lock) {
            if (!underWay.add(read)) {
                owed += read
                return
            }
        }
        when (surface) {
            Surface.Chat -> readChat(read)
            Surface.Notebook -> readNotebook(read)
        }
    }

    private fun done(read: Read) {
        val again = synchronized(lock) {
            underWay -= read
            owed.remove(read)
        }
        if (again) refresh(read.planId, read.surface)
    }

    private fun readChat(read: Read) {
        val planId = read.planId
        val accepted = state.asked(planId)
        core.call(METHOD_READ, linkedMapOf("planId" to planId, "limit" to PAGE)) { outcome ->
            when (outcome) {
                is HelmClient.Outcome.Ok -> {
                    val view = PlanChatWire.view(outcome.result)
                    if (view != null) state.arrived(planId, view, accepted) else state.readFailed(planId, UNREADABLE)
                }
                is HelmClient.Outcome.Failed ->
                    if (outcome.message == HelmClient.MOBILE_DENY_MESSAGE) state.unsupported()
                    else state.readFailed(planId, outcome.message)
            }
            done(read)
        }
    }

    private fun readNotebook(read: Read) {
        val planId = read.planId
        core.call(METHOD_NOTEBOOK, linkedMapOf("planId" to planId)) { outcome ->
            when (outcome) {
                is HelmClient.Outcome.Ok -> {
                    val notebook = PlanChatWire.notebook(outcome.result)
                    if (notebook != null) state.notebookArrived(planId, notebook) else state.notebookFailed(planId, UNREADABLE)
                }
                is HelmClient.Outcome.Failed ->
                    if (outcome.message == HelmClient.MOBILE_DENY_MESSAGE) state.unsupported()
                    else state.notebookFailed(planId, outcome.message)
            }
            done(read)
        }
    }

    fun readOlder(planId: String) {
        val held = state.of(planId)
        val before = held.view?.takeIf { it.more }?.entries?.firstOrNull()?.id ?: return
        if (held.loadingOlder) return
        state.olderAsked(planId)
        core.call(METHOD_READ, linkedMapOf("planId" to planId, "before" to before, "limit" to PAGE)) { outcome ->
            state.olderArrived(planId, before, (outcome as? HelmClient.Outcome.Ok)?.let { PlanChatWire.view(it.result) })
        }
    }

    /**
     * Sends only while [target] is still the plan's pick. The picked session can leave
     * while the user speaks or taps; the pick is then Everyone, which nobody agreed to.
     */
    fun sendAsPicked(planId: String, target: PlanChatTarget, targetName: String?, text: String): Boolean {
        if (state.of(planId).target != target) return false
        send(planId, target, targetName, text)
        return true
    }

    /** [onFailed] runs when the message did not arrive, or when nobody can say whether it did. */
    fun send(
        planId: String,
        target: PlanChatTarget,
        targetName: String?,
        text: String,
        onFailed: () -> Unit = {},
    ): Boolean = issue(planId, PlanSend(UUID.randomUUID().toString(), target, targetName, text, core.now()), onFailed)

    /** The same message again, under the same id: if Helm has it already, nothing is sent twice. */
    fun retry(planId: String, requestId: String): Boolean {
        val send = state.of(planId).sends.firstOrNull { it.requestId == requestId } ?: return false
        if (send.state !is PlanSend.State.Failed) return false
        return issue(planId, send.copy(state = PlanSend.State.Sending)) {}
    }

    private fun issue(planId: String, send: PlanSend, onFailed: () -> Unit): Boolean {
        state.sending(planId, send)
        val params = linkedMapOf(
            "requestId" to send.requestId,
            "planId" to planId,
            "target" to PlanChatWire.target(send.target),
            "text" to send.text,
        )
        return core.call(METHOD_SEND, params) { outcome ->
            when (outcome) {
                is HelmClient.Outcome.Ok -> {
                    state.settled(planId, send.requestId, PlanSend.State.Accepted)
                    refresh(planId, Surface.Chat)
                    if (send.target == PlanChatTarget.Question) refresh(planId, Surface.Notebook)
                }
                is HelmClient.Outcome.Failed -> {
                    val refused = outcome.message !in FATE_UNKNOWN
                    state.settled(planId, send.requestId, PlanSend.State.Failed(outcome.message, refused))
                    if (outcome.message == HelmClient.MOBILE_DENY_MESSAGE) state.sendForbidden()
                    onFailed()
                }
            }
        }
    }

    private companion object {
        const val METHOD_READ = "__plan_chat_read__"
        const val METHOD_NOTEBOOK = "__plan_notebook__"
        const val METHOD_SEND = "__plan_chat_send__"

        /** Small on purpose: one message can be 4,000 characters, and Bluetooth is slow. */
        const val PAGE = 30
        const val UNREADABLE = "Helm sent an answer this app cannot read"

        /** The link's own failures. Anything else is Helm's answer: a no. */
        val FATE_UNKNOWN = setOf(
            HelmClient.NOT_LINKED, HelmClient.LINK_LOST, HelmClient.ABANDONED, HelmClient.REQUEST_TIMED_OUT,
        )
    }
}
