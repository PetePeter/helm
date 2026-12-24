package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.HuddleRecord
import com.potatomotato.helm.ui.components.SessionState
import kotlin.math.roundToInt

/**
 * What the sessions list renders, decided before Compose gets involved: the
 * project headers, and which sessions survive a collapsed group.
 *
 * Pure and tested because these are decisions, not layout: a collapsed group
 * that still shows rows, or a header count that disagrees with the rows under
 * it, are failures no screenshot review reliably catches.
 */
sealed interface RowEntry {
    /** The row's identity in the lazy list, whatever its position. */
    val listKey: String

    /**
     * A project (or, for Remote rows, machine; or factory) group heading. [count]
     * is the group's size, collapsed or not. [key] is what the collapsed set
     * holds — a factory's is prefixed so it never folds a same-named project.
     */
    data class Header(val label: String, val collapsed: Boolean, val count: Int, val key: String = label) : RowEntry {
        override val listKey get() = "header:$key"
    }

    /** One session row; [depth] and [role] are set only inside a factory group. */
    data class Session(val session: HelmSession, val depth: Int = 0, val role: FactoryRole? = null) : RowEntry {
        override val listKey get() = session.id
    }

    /** One row for a huddle, at its lead's place. [workers]: those listed, the lead first; two or more. */
    data class Huddle(val record: HuddleRecord, val workers: List<HelmSession>, val depth: Int = 0) : RowEntry {
        override val listKey get() = SessionRows.huddleKey(record.planId)

        /** Active as soon as one works. */
        val activity: SessionState
            get() = JOINT_ORDER.firstOrNull { state -> workers.any { it.activity == state } } ?: SessionState.Idle
        val lastActiveAtEpochMs: Long? get() = workers.mapNotNull { it.lastActiveAtEpochMs }.maxOrNull()

        /** An answer in the plan already counts as unread of the worker that gave it, so the sum is all. */
        fun unread(counts: Map<String, Int>): Int = workers.sumOf { counts[it.id] ?: 0 }

        private companion object {
            val JOINT_ORDER = listOf(SessionState.Active, SessionState.Waiting)
        }
    }
}

/** The list filter, mirroring the desktop's: factory members, everything else, or both. */
enum class SessionListFilter { All, Factory, Normal }

/**
 * Where swipes, pickers and keys can go, in drawn order: a session by its id, a huddle by
 * [SessionRows.huddleKey]. Rows of a collapsed group are skipped, as they are off screen.
 */
class ListStops(rows: List<RowEntry>) {
    val ids: List<String> = rows.filterNot { it is RowEntry.Header }.map { it.listKey }
    private val members: Map<String, String> =
        rows.filterIsInstance<RowEntry.Huddle>().flatMap { row -> row.workers.map { it.id to row.listKey } }.toMap()

    /** The stop a session is at: its huddle's while it is in one, else its own. */
    fun of(sessionId: String): String = members[sessionId] ?: sessionId

    /** Unread messages per stop. */
    fun unread(counts: Map<String, Int>): Map<String, Int> =
        counts.entries.groupingBy { of(it.key) }.fold(0) { sum, entry -> sum + entry.value }
}

data class SessionUnreadNeighbors(val earlierSessions: Int, val laterSessions: Int)

object SessionRows {

    /** The swipe begins session selection after a quarter of the chat width. */
    fun swipeThreshold(widthPx: Int): Float {
        require(widthPx > 0) { "widthPx must be positive" }
        return widthPx * 0.25f
    }

    /**
     * Start at the horizontal swipe's adjacent session, then apply vertical
     * drag distance. At a list end, keep the current row as the starting point
     * so the picker still permits vertical navigation.
     */
    fun verticalDragTargetIndex(sessionIds: List<String>, currentSessionId: String, step: Int, verticalDeltaPx: Float, rowHeightPx: Float): Int? {
        require(rowHeightPx > 0f) { "rowHeightPx must be positive" }
        val currentIndex = sessionIds.indexOf(currentSessionId)
        if (currentIndex < 0 || step !in -1..1 || step == 0) return null
        val startingIndex = (currentIndex + step).coerceIn(sessionIds.indices)
        val verticalRows = (verticalDeltaPx / rowHeightPx).roundToInt()
        return (startingIndex + verticalRows).coerceIn(sessionIds.indices)
    }

    /** The neighboring session in list order, or null at either end. */
    fun adjacentSessionId(sessionIds: List<String>, currentSessionId: String, step: Int): String? {
        require(step == -1 || step == 1) { "step must be -1 (previous) or 1 (next)" }
        val index = sessionIds.indexOf(currentSessionId)
        if (index < 0) return null
        return sessionIds.getOrNull(index + step)
    }

    /** Swiping right moves backward; swiping left moves toward later sessions. */
    fun swipeStep(horizontalDragPx: Float, thresholdPx: Float): Int {
        require(thresholdPx > 0f) { "thresholdPx must be positive" }
        return when {
            horizontalDragPx > thresholdPx -> -1
            horizontalDragPx < -thresholdPx -> 1
            else -> 0
        }
    }

    /**
     * The sessions a left/right swipe cycles through: only those with a message waiting for the user,
     * plus the open one (so the step has a starting point). None unread: the swipe goes nowhere.
     */
    fun swipeOrder(sessionIds: List<String>, currentSessionId: String?, unreadCounts: Map<String, Int>): List<String> =
        sessionIds.filter { it == currentSessionId || (unreadCounts[it] ?: 0) > 0 }

    /** Pending unread sessions on either side of the current session in list order. */
    fun unreadNeighbors(
        sessionIds: List<String>,
        currentSessionId: String,
        unreadCounts: Map<String, Int>,
    ): SessionUnreadNeighbors {
        val index = sessionIds.indexOf(currentSessionId)
        if (index < 0) return SessionUnreadNeighbors(earlierSessions = 0, laterSessions = 0)
        return SessionUnreadNeighbors(
            earlierSessions = sessionIds.take(index).count { (unreadCounts[it] ?: 0) > 0 },
            laterSessions = sessionIds.drop(index + 1).count { (unreadCounts[it] ?: 0) > 0 },
        )
    }

    /** A huddle's row and stop id; prefixed so it is never taken for a session id. */
    fun huddleKey(planId: String): String = HUDDLE_PREFIX + planId

    /** The plan of a huddle's stop id, or null when the stop is a session. */
    fun huddlePlanId(stopId: String): String? = stopId.takeIf { it.startsWith(HUDDLE_PREFIX) }?.removePrefix(HUDDLE_PREFIX)

    /** Collapse key of a factory group; prefixed so it can never collide with a project label. */
    fun factoryKey(factoryId: String): String = "factory:$factoryId"

    fun filter(sessions: List<HelmSession>, filter: SessionListFilter): List<HelmSession> = when (filter) {
        SessionListFilter.All -> sessions
        SessionListFilter.Factory -> sessions.filter { it.factory != null }
        SessionListFilter.Normal -> sessions.filter { it.factory == null }
    }

    /** The one source for prev/next swipes, the picker drag and keyboard selection. */
    fun stops(sessions: List<HelmSession>, collapsed: Set<String>): ListStops = ListStops(build(sessions, collapsed))

    /** The chips earn their row only when there is a factory to filter on, or a filter to undo. */
    fun showFilter(sessions: List<HelmSession>, filter: SessionListFilter): Boolean =
        filter != SessionListFilter.All || sessions.any { it.factory != null }

    /**
     * Factory groups first (desktop order), each member at its tree depth;
     * then the remaining [HelmSession.groupLabel]-sorted sessions under
     * project headers. A collapsed group contributes its header only — the
     * header keeps the group's existence and size on screen.
     */
    fun build(sessions: List<HelmSession>, collapsed: Set<String>): List<RowEntry> {
        val (members, normal) = sessions.partition { it.factory != null }
        val rows = mutableListOf<RowEntry>()
        for ((factoryId, group) in members.groupBy { it.factory!!.factoryId }) {
            val key = factoryKey(factoryId)
            val name = group.firstNotNullOfOrNull { it.factory!!.factoryName } ?: factoryId
            rows += RowEntry.Header("\uD83C\uDFED $name", key in collapsed, group.size, key)
            if (key !in collapsed) rows += factoryTree(group)
        }
        val counts = normal.groupingBy { it.groupLabel }.eachCount()
        var lastLabel: String? = null
        for (session in normal) {
            if (session.groupLabel != lastLabel) {
                lastLabel = session.groupLabel
                rows += RowEntry.Header(
                    label = session.groupLabel,
                    collapsed = session.groupLabel in collapsed,
                    count = counts[session.groupLabel] ?: 0,
                )
            }
            if (session.groupLabel !in collapsed) rows += RowEntry.Session(session)
        }
        return rows
    }

    /**
     * Depth-first over same-factory parents, siblings in list order. A member
     * whose parent is not listed is a root; a parent cycle cannot hide anyone
     * because unvisited members are promoted to roots at the end. A huddle takes
     * its lead's place, and whoever its workers spawned sits under it.
     */
    private fun factoryTree(group: List<HelmSession>): List<RowEntry> {
        val huddles = huddlesIn(group)
        val ids = group.mapTo(HashSet()) { it.id }
        val children = group.groupBy { it.factory!!.parentSessionId?.takeIf { p -> p in ids && p != it.id } }
        val out = mutableListOf<RowEntry>()
        val seen = HashSet<String>()
        fun visit(session: HelmSession, depth: Int) {
            if (session.id in seen) return
            val huddle = huddles[session.id]
            if (huddle != null) {
                // The lead's visit draws them all; it always comes, at the latest as a root.
                if (huddle.workers.first().id != session.id) return
                huddle.workers.mapTo(seen) { it.id }
                out += huddle.copy(depth = depth)
                huddle.workers.forEach { worker -> children[worker.id]?.forEach { visit(it, depth + 1) } }
                return
            }
            seen += session.id
            out += RowEntry.Session(session, depth, session.factory!!.role)
            children[session.id]?.forEach { visit(it, depth + 1) }
        }
        children[null]?.forEach { visit(it, 0) }
        group.forEach { visit(it, 0) }
        return out
    }

    /** Each huddle with two or more of its workers in [group], by worker. The desktop says who is in one; nothing here guesses it. */
    private fun huddlesIn(group: List<HelmSession>): Map<String, RowEntry.Huddle> {
        val byId = group.associateBy { it.id }
        return group.mapNotNull { it.huddle }.distinctBy { it.planId }.flatMap { record ->
            val workers = record.sessionIds.distinct().mapNotNull(byId::get).filter { it.huddle?.planId == record.planId }
            if (workers.size < 2) emptyList() else RowEntry.Huddle(record, workers).let { row -> workers.map { it.id to row } }
        }.toMap()
    }

    /** The label set with one label flipped. */
    fun toggle(collapsed: Set<String>, label: String): Set<String> =
        if (label in collapsed) collapsed - label else collapsed + label

    /**
     * The words an unread badge shows, or null when there is no badge.
     *
     * A two-digit count breaks the pill's rhythm and buys nothing: past nine
     * the row only has to say "more than you have read".
     */
    fun unreadBadgeLabel(count: Int): String? = when {
        count <= 0 -> null
        count > UNREAD_BADGE_CAP -> "$UNREAD_BADGE_CAP+"
        else -> count.toString()
    }

    private const val UNREAD_BADGE_CAP = 9
    private const val HUDDLE_PREFIX = "huddle:"
}
