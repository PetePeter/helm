package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.data.FactoryMembership
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.HuddleRecord
import com.potatomotato.helm.ui.components.SessionState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the sessions list renders: group headers, and which sessions survive a
 * collapsed group. Pure on purpose — the failure modes (a collapsed group still
 * showing rows, a toggle that collapses a different project, a count that
 * disagrees with the rows) are logic, not layout.
 */
class SessionRowsTest {

    @Test
    fun `nothing collapsed renders every session under its project header`() {
        // Arrives already sorted by project — SessionRepository owns that order.
        val rows = SessionRows.build(
            listOf(s("a1", "/repo/alpha"), s("a2", "/repo/alpha"), s("b1", "/repo/beta")),
            collapsed = emptySet(),
        )

        val labels = rows.mapNotNull { (it as? RowEntry.Header)?.label }
        assertEquals(listOf("alpha", "beta"), labels)
        assertEquals(5, rows.size)
    }

    @Test
    fun `Remote rows from several projects share one machine header`() {
        val rows = SessionRows.build(
            listOf(
                s("a1", "/repo/alpha"),
                s("r1", "/there/one").copy(machineName = "Box"),
                s("r2", "/there/two").copy(machineName = "Box"),
            ),
            collapsed = emptySet(),
        )

        assertEquals(
            listOf("alpha", "🖥 Box"),
            rows.mapNotNull { (it as? RowEntry.Header)?.label },
        )
        assertEquals(2, rows.filterIsInstance<RowEntry.Header>().last().count)
    }

    @Test
    fun `a collapsed group shows its header with the count, and no rows`() {
        val rows = SessionRows.build(
            listOf(s("a1", "/repo/alpha"), s("a2", "/repo/alpha"), s("b1", "/repo/beta")),
            collapsed = setOf("alpha"),
        )

        val header = rows.filterIsInstance<RowEntry.Header>().first()
        assertTrue(header.collapsed)
        assertEquals(2, header.count)
        // The other group's rows are untouched.
        assertTrue(rows.any { (it as? RowEntry.Session)?.session?.id == "b1" })
        assertFalse(rows.any { (it as? RowEntry.Session)?.session?.id == "a1" })
    }

    @Test
    fun `an expanded header carries the count too, so the row can always say how much is inside`() {
        val rows = SessionRows.build(listOf(s("a1", "/repo/alpha")), collapsed = emptySet())

        val header = rows.filterIsInstance<RowEntry.Header>().single()
        assertFalse(header.collapsed)
        assertEquals(1, header.count)
    }

    @Test
    fun `toggling adds a label that was not collapsed and drops one that was`() {
        assertEquals(setOf("alpha"), SessionRows.toggle(emptySet(), "alpha"))
        assertEquals(emptySet<String>(), SessionRows.toggle(setOf("alpha"), "alpha"))
    }

    @Test
    fun `adjacent sessions follow list order and stop at both ends`() {
        val sessions = listOf("a1", "a2", "b1")

        assertEquals("b1", SessionRows.adjacentSessionId(sessions, "a2", step = 1))
        assertEquals("a1", SessionRows.adjacentSessionId(sessions, "a2", step = -1))
        assertEquals(null, SessionRows.adjacentSessionId(sessions, "a1", step = -1))
        assertEquals(null, SessionRows.adjacentSessionId(sessions, "b1", step = 1))
        assertEquals(null, SessionRows.adjacentSessionId(sessions, "missing", step = 1))
    }

    @Test
    fun `vertical swipe drag selects sessions from its directional neighbor`() {
        val sessions = listOf("a", "b", "c", "d", "e")
        assertEquals(2, SessionRows.verticalDragTargetIndex(sessions, "b", 1, 0f, 80f))
        assertEquals(3, SessionRows.verticalDragTargetIndex(sessions, "b", 1, 80f, 80f))
        assertEquals(1, SessionRows.verticalDragTargetIndex(sessions, "b", 1, -80f, 80f))
        assertEquals(4, SessionRows.verticalDragTargetIndex(sessions, "b", -1, 500f, 80f))
        assertEquals(0, SessionRows.verticalDragTargetIndex(sessions, "a", -1, 0f, 80f))
    }

    @Test
    fun `vertical swipe selection remains available when horizontal neighbor is beyond either list end`() {
        val sessions = listOf("a", "b", "c")

        // A right swipe at the first row still opens the picker on the current
        // row, so dragging down can select the next session.
        assertEquals(0, SessionRows.verticalDragTargetIndex(sessions, "a", -1, 0f, 80f))
        assertEquals(1, SessionRows.verticalDragTargetIndex(sessions, "a", -1, 80f, 80f))
        // Symmetrically, a left swipe at the final row can move upward.
        assertEquals(2, SessionRows.verticalDragTargetIndex(sessions, "c", 1, 0f, 80f))
        assertEquals(1, SessionRows.verticalDragTargetIndex(sessions, "c", 1, -80f, 80f))
    }

    @Test
    fun `swiping right goes backward and swiping left goes toward later sessions`() {
        assertEquals(-1, SessionRows.swipeStep(80f, 60f))
        assertEquals(1, SessionRows.swipeStep(-80f, 60f))
        assertEquals(0, SessionRows.swipeStep(60f, 60f))
        assertEquals(0, SessionRows.swipeStep(-60f, 60f))
        assertEquals(0, SessionRows.swipeStep(59f, 60f))
        assertEquals(0, SessionRows.swipeStep(-59f, 60f))
    }

    @Test
    fun `swipe threshold is one quarter of the chat width`() {
        val threshold = SessionRows.swipeThreshold(400)
        assertEquals(-1, SessionRows.swipeStep(threshold + 1f, threshold))
        assertEquals(1, SessionRows.swipeStep(-threshold - 1f, threshold))
        assertEquals(0, SessionRows.swipeStep(threshold, threshold))
    }

    @Test
    fun `unread neighbors count sessions on each side rather than messages`() {
        assertEquals(
            SessionUnreadNeighbors(earlierSessions = 1, laterSessions = 2),
            SessionRows.unreadNeighbors(
                listOf("a", "b", "current", "d", "e"),
                "current",
                mapOf("a" to 8, "b" to 0, "d" to 2, "e" to 1),
            ),
        )
        assertEquals(
            SessionUnreadNeighbors(0, 0),
            SessionRows.unreadNeighbors(listOf("a"), "missing", mapOf("a" to 1)),
        )
    }

    @Test
    fun `an unread badge shows the count, caps at nine-plus, and hides at zero`() {
        // A two-digit count breaks the pill's rhythm and buys nothing: past nine
        // the row only has to say "more than you have read".
        assertEquals("1", SessionRows.unreadBadgeLabel(1))
        assertEquals("9", SessionRows.unreadBadgeLabel(9))
        assertEquals("9+", SessionRows.unreadBadgeLabel(10))
        assertEquals("9+", SessionRows.unreadBadgeLabel(42))
        assertEquals(null, SessionRows.unreadBadgeLabel(0))
    }

    @Test
    fun `factory sessions lead in their own group, nested by same-factory parent`() {
        val rows = SessionRows.build(
            listOf(
                s("n1", "/repo/alpha"),
                f("w1", "fx", parent = "fm", role = FactoryRole.Worker),
                f("fm", "fx", role = FactoryRole.FactoryManager),
                f("sm", "fx", parent = "fm", role = FactoryRole.SequenceManager),
                f("w2", "fx", parent = "sm", role = FactoryRole.Worker),
            ),
            collapsed = emptySet(),
        )

        val header = rows.first() as RowEntry.Header
        assertEquals("🏭 Fab", header.label)
        assertEquals(SessionRows.factoryKey("fx"), header.key)
        assertEquals(4, header.count)
        val members = rows.drop(1).take(4).map { it as RowEntry.Session }
        assertEquals(listOf("fm" to 0, "w1" to 1, "sm" to 1, "w2" to 2), members.map { it.session.id to it.depth })
        assertEquals(FactoryRole.SequenceManager, members[2].role)
        // The normal project group follows, flat and role-less.
        assertEquals("alpha", (rows[5] as RowEntry.Header).label)
        assertEquals(RowEntry.Session(s("n1", "/repo/alpha")), rows[6])
    }

    @Test
    fun `a member whose parent is not in the list is a root, and an unnamed factory shows its id`() {
        val rows = SessionRows.build(
            listOf(f("w1", "fx", parent = "gone", name = null), f("w2", "fx", parent = "w1", name = null)),
            collapsed = emptySet(),
        )

        assertEquals("🏭 fx", (rows[0] as RowEntry.Header).label)
        assertEquals(listOf(0, 1), rows.drop(1).map { (it as RowEntry.Session).depth })
    }

    @Test
    fun `a parent cycle still lists every member once`() {
        val rows = SessionRows.build(
            listOf(f("a", "fx", parent = "b"), f("b", "fx", parent = "a")),
            collapsed = emptySet(),
        )

        assertEquals(setOf("a", "b"), rows.mapNotNull { (it as? RowEntry.Session)?.session?.id }.toSet())
        assertEquals(3, rows.size)
    }

    @Test
    fun `a collapsed factory keeps its header and count but no rows, and never collapses a same-named project`() {
        val rows = SessionRows.build(
            listOf(f("fm", "fx"), f("w1", "fx", parent = "fm"), s("n1", "/repo/Fab")),
            collapsed = setOf(SessionRows.factoryKey("fx")),
        )

        val header = rows[0] as RowEntry.Header
        assertTrue(header.collapsed)
        assertEquals(2, header.count)
        assertEquals("Fab", (rows[1] as RowEntry.Header).label)
        assertEquals("n1", (rows[2] as RowEntry.Session).session.id)
    }

    @Test
    fun `the filter splits factory members from everything else`() {
        val all = listOf(s("n1", "/repo/alpha"), f("fm", "fx"), s("n2", "/repo/beta"))

        assertEquals(all, SessionRows.filter(all, SessionListFilter.All))
        assertEquals(listOf("fm"), SessionRows.filter(all, SessionListFilter.Factory).map { it.id })
        assertEquals(listOf("n1", "n2"), SessionRows.filter(all, SessionListFilter.Normal).map { it.id })
    }

    @Test
    fun `filter chips show with a factory session, or while a filter is still on`() {
        val normal = listOf(s("n1", "/repo/alpha"))

        assertFalse(SessionRows.showFilter(normal, SessionListFilter.All))
        assertTrue(SessionRows.showFilter(normal + f("fm", "fx"), SessionListFilter.All))
        // The factory went away while filtered: the chips stay so the user can get back to All.
        assertTrue(SessionRows.showFilter(normal, SessionListFilter.Factory))
    }

    @Test
    fun `navigation follows the drawn order, factories first, skipping folded groups`() {
        val sessions = listOf(
            s("n1", "/repo/alpha"),
            f("w1", "fx", parent = "fm"),
            s("b1", "/repo/beta"),
            f("fm", "fx", role = FactoryRole.FactoryManager),
        )

        assertEquals(listOf("fm", "w1", "n1", "b1"), SessionRows.stops(sessions, emptySet()).ids)
        assertEquals(listOf("fm", "w1", "b1"), SessionRows.stops(sessions, setOf("alpha")).ids)
        // Swipe from the factory's last member lands on the first normal row, as drawn.
        val order = SessionRows.stops(sessions, emptySet()).ids
        assertEquals("n1", SessionRows.adjacentSessionId(order, "w1", 1))
    }

    private fun f(
        id: String,
        factoryId: String,
        parent: String? = null,
        role: FactoryRole = FactoryRole.Worker,
        name: String? = "Fab",
    ) = s(id, "/repo/factory").copy(
        factory = FactoryMembership(factoryId, name, role, parent, roleEnforcement = null, surfaced = false),
    )

    private fun s(id: String, projectPath: String) = HelmSession(
        id = id,
        name = id,
        projectPath = projectPath,
        cliType = "claudecode",
        cliTypeName = "claude",
        activity = SessionState.Idle,
    )

    @Test
    fun `a swipe cycles only sessions with an unread message, starting from the open one`() {
        val ids = listOf("a", "b", "c", "d")
        val unread = mapOf("a" to 2, "c" to 0, "d" to 1)
        val order = SessionRows.swipeOrder(ids, "b", unread)
        assertEquals(listOf("a", "b", "d"), order)
        assertEquals("d", SessionRows.adjacentSessionId(order, "b", 1))
        assertEquals("a", SessionRows.adjacentSessionId(order, "b", -1))
    }

    @Test
    fun `with nothing unread a swipe goes nowhere`() {
        val order = SessionRows.swipeOrder(listOf("a", "b", "c"), "b", emptyMap())
        assertEquals(listOf("b"), order)
        assertEquals(null, SessionRows.adjacentSessionId(order, "b", 1))
        assertEquals(null, SessionRows.adjacentSessionId(order, "b", -1))
    }

    /** The manager, a lead, two more workers and what one of them spawned; [ids] are the ones the desktop calls a huddle. */
    private fun factoryWith(vararg ids: String): List<HelmSession> {
        val record = HuddleRecord("p1", "One plan", ids.toList())
        return listOf(
            f("w2", "fx", parent = "sm"),
            f("sm", "fx", role = FactoryRole.SequenceManager),
            f("other", "fx", parent = "sm"),
            f("lead", "fx", parent = "sm"),
            f("w3", "fx", parent = "sm"),
            f("child", "fx", parent = "w3"),
        ).map { if (it.id in ids) it.copy(huddle = record) else it }
    }

    private fun drawn(sessions: List<HelmSession>) = SessionRows.build(sessions, emptySet()).drop(1).map {
        when (it) {
            is RowEntry.Session -> it.session.id to it.depth
            is RowEntry.Huddle -> it.workers.joinToString("+") { worker -> worker.id } to it.depth
            is RowEntry.Header -> it.label to -1
        }
    }

    @Test
    fun `a huddle is one row at its lead's place, and what a worker spawned stays under it`() {
        assertEquals(
            listOf("sm" to 0, "other" to 1, "lead+w2+w3" to 1, "child" to 2),
            drawn(factoryWith("lead", "w2", "w3")),
        )
    }

    @Test
    fun `a lead that its own worker spawned does not take the huddle off the list`() {
        val record = HuddleRecord("p1", "One plan", listOf("lead", "w2"))
        val sessions = listOf(f("w2", "fx"), f("lead", "fx", parent = "w2")).map { it.copy(huddle = record) }

        assertEquals(listOf("lead+w2" to 0), drawn(sessions))
    }

    @Test
    fun `one worker left is a normal row, and so are sessions that only share a plan`() {
        val oneLeft = factoryWith("lead", "w2").filterNot { it.id == "w2" }
        assertTrue("lead" to 1 in drawn(oneLeft))

        val samePlan = factoryWith().map { it.copy(currentPlanId = "p1") }
        assertEquals(6, drawn(samePlan).size)
    }

    @Test
    fun `a huddle's row works as soon as one worker does and sums what they said`() {
        val sessions = factoryWith("lead", "w2").map { if (it.id == "w2") it.copy(activity = SessionState.Active) else it }
        val row = SessionRows.build(sessions, emptySet()).filterIsInstance<RowEntry.Huddle>().single()

        assertEquals(SessionState.Active, row.activity)
        assertEquals(3, row.unread(mapOf("lead" to 1, "w2" to 2, "other" to 5)))
    }

    @Test
    fun `a swipe takes a huddle as one stop, also from a worker's own chat`() {
        val stops = SessionRows.stops(factoryWith("lead", "w2", "w3"), emptySet())
        val huddle = SessionRows.huddleKey("p1")
        assertEquals(listOf("sm", "other", huddle, "child"), stops.ids)

        val unread = stops.unread(mapOf("lead" to 1, "w3" to 2, "child" to 1, "sm" to 1))
        assertEquals(3, unread[huddle])
        val fromOwnChat = SessionRows.swipeOrder(stops.ids, stops.of("w2"), unread)
        assertEquals(listOf("sm", huddle, "child"), fromOwnChat)
        assertEquals("child", SessionRows.adjacentSessionId(fromOwnChat, stops.of("w2"), 1))
        assertEquals("p1", SessionRows.huddlePlanId(huddle))
        assertEquals(null, SessionRows.huddlePlanId("w2"))
    }

    @Test
    fun `the list keeps its place when rows turn into a huddle and back`() {
        fun keys(sessions: List<HelmSession>) = SessionRows.build(sessions, emptySet()).map { it.listKey }
        val rest = (1..4).map { s("n$it", "/repo/alpha") }
        val apart = keys(factoryWith() + rest)
        val huddled = keys(factoryWith("lead", "w2", "w3") + rest)

        /** The first row on screen after [before] became [after]: the list follows its first row, unless corrected. */
        fun firstAfter(before: List<String>, after: List<String>, first: Int): String {
            val visible = (first until first + 4).map { SessionListPlace.VisibleRow(it, before[it]) }
            val followed = after.indexOf(before[first]).takeIf { it >= 0 } ?: first
            return after[SessionListPlace.correction(visible, 10, after) ?: followed]
        }

        // Below the huddle, nothing on screen moves.
        val n1 = apart.indexOf("n1")
        assertEquals("n1", firstAfter(apart, huddled, n1))
        assertEquals("n1", firstAfter(huddled, apart, huddled.indexOf("n1")))
        // The first row on screen is one that goes into the huddle: the rows after it stay put.
        assertEquals(SessionRows.huddleKey("p1"), firstAfter(apart, huddled, apart.indexOf("w3")))
    }
}
