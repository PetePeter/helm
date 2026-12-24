package com.potatomotato.helm.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * SessionRepository — the phone's picture of what Helm is running.
 *
 * It is kept current by Helm's session change feed, not by polling: the first
 * `session_list` returns the whole list and a [cursor], Helm then sends one
 * `changes` notice when the list moves, and the fetch that follows asks only
 * for what changed since that cursor. See [applyChanges] and HelmClient.
 *
 * Whole lists are still merged BY ID, and an entry that has not changed keeps
 * the instance it already had. Compose then skips every row a refresh did not
 * actually touch, so a list of thirty sessions where one dot went green
 * recomposes one row.
 *
 * Ordering is imposed here too, so the list cannot flicker when Helm happens to
 * enumerate sessions in a different order between two fetches.
 */
class SessionRepository(
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val _sessions = MutableStateFlow<List<HelmSession>>(emptyList())
    val sessions: StateFlow<List<HelmSession>> = _sessions.asStateFlow()

    private val _contextObservations = MutableStateFlow<Map<String, List<ContextSample>>>(emptyMap())
    val contextObservations: StateFlow<Map<String, List<ContextSample>>> = _contextObservations.asStateFlow()

    private val _reach = MutableStateFlow(Reach.Never)

    /**
     * Why the list looks the way it does. Owned here because this class already
     * owns the world it describes, and a second holder would be a second truth.
     *
     * A StateFlow of an enum is load-bearing, not incidental: it CONFLATES equal
     * values, so the poll refusing forty times in a row is one state change and
     * one calm screen rather than forty notices. That is the anti-spam property,
     * and it comes from the type rather than from a debounce.
     */
    val reach: StateFlow<Reach> = _reach.asStateFlow()

    private val _current = MutableStateFlow(false)

    /** The list is what this link's Helm has now: only then does a missing session prove anything. */
    val current: StateFlow<Boolean> = _current.asStateFlow()

    fun upToDate() {
        _current.value = true
    }

    fun outdated() {
        _current.value = false
    }

    /** Another desktop is linked: none of this is its. */
    fun clear() {
        outdated()
        cursor = null
        _sessions.value = emptyList()
        _contextObservations.value = emptyMap()
        _reach.value = Reach.Never
    }

    /**
     * Replace the world with [incoming], preserving untouched entries.
     *
     * A snapshot is authoritative: a session missing from it has gone, so it goes
     * here too. There is no tombstone and no grace period — the alternative is a
     * list that accumulates sessions the user closed hours ago.
     */
    fun applySnapshot(incoming: List<HelmSession>) {
        applySnapshot(incoming, now())
    }

    private fun applySnapshot(incoming: List<HelmSession>, receivedAt: Long) {
        val known = _sessions.value.associateBy { it.id }
        _sessions.value = incoming
            .map { fresh -> known[fresh.id]?.takeIf { it == fresh } ?: fresh }
            .sortedWith(ORDER)
        recordContextObservations(incoming, _sessions.value.mapTo(HashSet()) { it.id }, receivedAt)
        // An empty snapshot is an ANSWER, and the only thing that earns the
        // right to tell the user no sessions are running.
        _reach.value = Reach.Delivered
    }

    /**
     * Where the held list has got to in Helm's change feed — what the next
     * fetch passes as `since`. Null until a reply names one, which makes that
     * fetch ask for everything.
     */
    var cursor: SessionCursor? = null
        private set

    /**
     * Take one `session_list` answer: the whole list, or only what moved.
     *
     * A delta is merged BY ID over what is held, so the instance-preserving
     * property [applySnapshot] documents holds here for free — an untouched row
     * is not in the reply at all.
     */
    fun applyChanges(changes: SessionChanges) {
        val receivedAt = now()
        if (changes.full) {
            applySnapshot(changes.sessions, receivedAt)
        } else {
            val gone = changes.removed.toSet()
            val moved = changes.sessions.associateBy { it.id }
            val kept = _sessions.value.filter { it.id !in gone && it.id !in moved }
            _sessions.value = (kept + changes.sessions).sortedWith(ORDER)
            recordContextObservations(changes.sessions, _sessions.value.mapTo(HashSet()) { it.id }, receivedAt)
            _reach.value = Reach.Delivered
        }
        cursor = changes.cursor
    }

    /**
     * The gate refused. The list is left alone deliberately: losing permission
     * says nothing about sessions the user was already shown.
     */
    fun denied() {
        _reach.value = Reach.Denied
    }

    /** An answer arrived that this app could not read. Never silent, never blamed elsewhere. */
    fun undecodable() {
        _reach.value = Reach.Undecodable
    }

    /**
     * The link went. Whatever we learned about permissions belonged to that
     * link and must not be asserted about the next one.
     */
    fun forget() {
        _reach.value = Reach.Never
    }

    /** The thread for one session, or null once it is gone. */
    fun find(sessionId: String): HelmSession? = _sessions.value.firstOrNull { it.id == sessionId }

    /** Keep only feed observations received within the row graph's rolling window. */
    private fun recordContextObservations(
        incoming: List<HelmSession>,
        currentSessionIds: Set<String>,
        receivedAt: Long,
    ) {
        val cutoff = receivedAt - ContextGraph.ROW_SPAN_MS
        val next = _contextObservations.value
            .filterKeys { it in currentSessionIds }
            .mapValues { (_, samples) -> samples.filter { it.at in cutoff..receivedAt } }
            .toMutableMap()

        incoming.forEach { session ->
            val context = session.context?.takeIf { it.tokens > 0 } ?: return@forEach
            next[session.id] = next[session.id].orEmpty() + ContextSample(receivedAt, context.tokens, context.level)
        }

        _contextObservations.value = next.filterValues { it.isNotEmpty() }
    }

    private companion object {
        /**
         * This desktop's own sessions by project, then Remote rows by machine;
         * alphabetical within a group, with the id breaking ties so two
         * identically named sessions never swap places between polls.
         */
        val ORDER: Comparator<HelmSession> =
            compareBy({ it.machineName != null }, { it.groupLabel }, { it.name }, { it.id })
    }
}
