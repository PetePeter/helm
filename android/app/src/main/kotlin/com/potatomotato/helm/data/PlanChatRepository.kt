package com.potatomotato.helm.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** One plan's conversation as this phone holds it. */
data class PlanConversation(
    val view: PlanChatView? = null,
    val notebook: PlanNotebook? = null,
    /** Why the last read failed; the last good answer stays. */
    val viewError: String? = null,
    val notebookError: String? = null,
    val loadingOlder: Boolean = false,
    val memory: PlanChatMemory = PlanChatMemory(),
) {
    val target: PlanChatTarget get() = memory.target
    val sends: List<PlanSend> get() = memory.sends

    /** The picked session, while it is on the plan. */
    val picked: PlanChatMember?
        get() = (target as? PlanChatTarget.Session)?.let { to -> view?.members?.firstOrNull { it.person.sessionId == to.sessionId } }
}

/** Every plan conversation this phone has opened. Answers come from several threads, so writes are synchronized. */
class PlanChatRepository(private var store: PlanChatStore = MemoryPlanChatStore()) {
    private val _plans = MutableStateFlow<Map<String, PlanConversation>>(emptyMap())
    val plans: StateFlow<Map<String, PlanConversation>> = _plans.asStateFlow()

    private val _supported = MutableStateFlow<Boolean?>(null)

    /** Whether Helm has plan conversations for this phone. Null: not known on this link. */
    val supported: StateFlow<Boolean?> = _supported.asStateFlow()

    private val _maySend = MutableStateFlow(true)

    /** False once Helm refused a message because this phone lacks the grant. */
    val maySend: StateFlow<Boolean> = _maySend.asStateFlow()

    /** Attached once the app has a Context, before anything is opened. */
    @Synchronized
    fun useStore(store: PlanChatStore) {
        this.store = store
        _plans.value = emptyMap()
    }

    /** A refusal belonged to the link that carried it. */
    @Synchronized
    fun linkLost() {
        if (_supported.value == false) _supported.value = null
        _maySend.value = true
    }

    /** Another desktop is linked. What was picked or not sent stays in the store, under its plan. */
    @Synchronized
    fun clear() {
        _plans.value = emptyMap()
        _supported.value = null
    }

    fun of(planId: String): PlanConversation =
        _plans.value[planId] ?: PlanConversation(memory = store.load(planId))

    @Synchronized
    fun pick(planId: String, target: PlanChatTarget) = remember(planId) { it.copy(target = target) }

    // ------------------------------------------------------------- reading

    /** Which accepted messages a read asked now must show. Hand the result to [arrived]. */
    @Synchronized
    fun asked(planId: String): Set<String> =
        of(planId).sends.filter { it.state == PlanSend.State.Accepted }.map { it.requestId }.toSet()

    @Synchronized
    fun arrived(planId: String, page: PlanChatView, accepted: Set<String>) {
        _supported.value = true
        val shown = page.entries.map { it.id }.toSet() + accepted
        // One step: a message must never be on screen as its own bubble and as the entry at once.
        remember(planId, { it.copy(view = merge(it.view, page), viewError = null) }) { memory ->
            val picked = memory.target as? PlanChatTarget.Session
            memory.copy(
                // The picked session left: back to Everyone, for good. The draft is not touched.
                target = if (picked != null && page.members.none { it.person.sessionId == picked.sessionId }) {
                    PlanChatTarget.Everyone
                } else {
                    memory.target
                },
                sends = memory.sends.filterNot { it.requestId in shown },
            )
        }
    }

    @Synchronized
    fun readFailed(planId: String, message: String) = update(planId) { it.copy(viewError = message) }

    /** Helm is too old, or this phone may not read plans. */
    @Synchronized
    fun unsupported() {
        _supported.value = false
    }

    @Synchronized
    fun olderAsked(planId: String) = update(planId) { it.copy(loadingOlder = true) }

    /** [page] is what comes before [before]; null when it could not be read. */
    @Synchronized
    fun olderArrived(planId: String, before: String, page: PlanChatView?) {
        val view = of(planId).view
        // A newer read may have replaced what this page was asked for.
        if (page == null || view == null || view.entries.firstOrNull()?.id != before) {
            return update(planId) { it.copy(loadingOlder = false) }
        }
        val known = view.entries.map { it.id }.toSet()
        val entries = page.entries.filterNot { it.id in known } + view.entries
        val shown = entries.map { it.id }.toSet()
        remember(planId, { it.copy(view = view.copy(entries = entries, more = page.more), loadingOlder = false) }) { memory ->
            memory.copy(sends = memory.sends.filterNot { it.requestId in shown })
        }
    }

    @Synchronized
    fun notebookArrived(planId: String, notebook: PlanNotebook) =
        update(planId) { it.copy(notebook = notebook, notebookError = null) }

    @Synchronized
    fun notebookFailed(planId: String, message: String) = update(planId) { it.copy(notebookError = message) }

    // ------------------------------------------------------------- sending

    @Synchronized
    fun sending(planId: String, send: PlanSend) = remember(planId) { memory ->
        memory.copy(sends = memory.sends.filterNot { it.requestId == send.requestId } + send)
    }

    @Synchronized
    fun settled(planId: String, requestId: String, state: PlanSend.State) = remember(planId) { memory ->
        memory.copy(sends = memory.sends.map { if (it.requestId == requestId) it.copy(state = state) else it })
    }

    @Synchronized
    fun sendForbidden() {
        _maySend.value = false
    }

    @Synchronized
    fun dropSend(planId: String, requestId: String) = remember(planId) { memory ->
        memory.copy(sends = memory.sends.filterNot { it.requestId == requestId })
    }

    // ------------------------------------------------------------- plumbing

    private fun update(planId: String, change: (PlanConversation) -> PlanConversation) {
        _plans.value = _plans.value + (planId to change(of(planId)))
    }

    private fun remember(
        planId: String,
        also: (PlanConversation) -> PlanConversation = { it },
        change: (PlanChatMemory) -> PlanChatMemory,
    ) {
        val before = of(planId).memory
        val after = change(before)
        if (after != before) store.save(planId, after)
        update(planId) { also(it).copy(memory = after) }
    }

    /**
     * The newest [page] over what is held. Older pages stay as long as the two
     * meet; after a long time away they do not, and a conversation with a hole
     * in it is worse than reading the older part again.
     */
    private fun merge(held: PlanChatView?, page: PlanChatView): PlanChatView {
        val first = page.entries.firstOrNull()?.id
        if (held == null || first == null || !page.more) return page
        val older = held.entries.takeWhile { it.id != first }
        val meets = older.size < held.entries.size && older.isNotEmpty()
        return if (meets) page.copy(entries = older + page.entries, more = held.more) else page
    }
}
