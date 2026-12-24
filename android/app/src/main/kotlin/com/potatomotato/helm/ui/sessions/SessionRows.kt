package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.HelmSession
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
}

/** The list filter, mirroring the desktop's: factory members, everything else, or both. */
enum class SessionListFilter { All, Factory, Normal }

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

    /** Collapse key of a factory group; prefixed so it can never collide with a project label. */
    fun factoryKey(factoryId: String): String = "factory:$factoryId"

    fun filter(sessions: List<HelmSession>, filter: SessionListFilter): List<HelmSession> = when (filter) {
        SessionListFilter.All -> sessions
        SessionListFilter.Factory -> sessions.filter { it.factory != null }
        SessionListFilter.Normal -> sessions.filter { it.factory == null }
    }

    /**
     * Session ids in the order the list draws them — the one source for
     * prev/next swipes, the picker drag and keyboard selection. Sessions in a
     * collapsed group are skipped, as they are off screen.
     */
    fun navigationOrder(sessions: List<HelmSession>, collapsed: Set<String>): List<String> =
        build(sessions, collapsed).mapNotNull { (it as? RowEntry.Session)?.session?.id }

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
     * because unvisited members are promoted to roots at the end.
     */
    private fun factoryTree(group: List<HelmSession>): List<RowEntry.Session> {
        val ids = group.mapTo(HashSet()) { it.id }
        val children = group.groupBy { it.factory!!.parentSessionId?.takeIf { p -> p in ids && p != it.id } }
        val out = mutableListOf<RowEntry.Session>()
        val seen = HashSet<String>()
        fun visit(session: HelmSession, depth: Int) {
            if (!seen.add(session.id)) return
            out += RowEntry.Session(session, depth, session.factory!!.role)
            children[session.id]?.forEach { visit(it, depth + 1) }
        }
        children[null]?.forEach { visit(it, 0) }
        group.forEach { visit(it, 0) }
        return out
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
}
