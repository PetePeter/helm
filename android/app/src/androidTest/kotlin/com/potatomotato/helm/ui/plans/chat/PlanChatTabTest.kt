package com.potatomotato.helm.ui.plans.chat

import androidx.activity.ComponentActivity
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.PlanChatEntry
import com.potatomotato.helm.data.PlanChatPlan
import com.potatomotato.helm.data.PlanChatView
import com.potatomotato.helm.data.PlanPerson
import com.potatomotato.helm.data.PlanStatus
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.ui.HelmHomeState
import com.potatomotato.helm.ui.theme.HelmTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test

/**
 * The plan's chat keeps the newest answer in view from the bottom, and leaves a reader who scrolled up alone.
 *
 * Needs a device: see [com.potatomotato.helm.ui.DialogTapTest] for how to run it on one emulator.
 */
class PlanChatTabTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()
    private val restoration by lazy { StateRestorationTester(compose) }

    private val home = HelmHomeState()

    /** Nothing is linked: every answer below is handed to the repository by the test. */
    private val client = HelmClient(
        send = { false },
        scheduler = object : ChannelScheduler {
            override fun schedule(delayMs: Long, action: () -> Unit) = Cancellable { }
        },
    ).planChat

    @Test
    fun oneNewAnswerIsShownFromTheBottom() = newAnswersAreShownFromTheBottom(1)

    @Test
    fun twoNewAnswersAreShownFromTheBottom() = newAnswersAreShownFromTheBottom(2)

    @Test
    fun fourNewAnswersAreShownFromTheBottom() = newAnswersAreShownFromTheBottom(4)

    private fun newAnswersAreShownFromTheBottom(count: Int) {
        open()
        assertShown(HELD)

        arrive(HELD + count)
        assertShown(HELD + count)

        // Still following after its own jump.
        arrive(HELD + 2 * count)
        assertShown(HELD + 2 * count)
    }

    @Test
    fun aReaderWhoScrolledUpIsNotMovedByNewAnswersOrAnOlderPage() {
        open()
        val before = scrollUp()

        arrive(HELD + 4)
        assertEquals("new answers", before, place())

        compose.runOnIdle {
            client.state.olderAsked(PLAN)
            client.state.olderArrived(PLAN, id(1), view(-20..0))
        }
        compose.waitForIdle()
        assertEquals("an older page", before, place())
    }

    @Test
    fun anOlderPageIsNoNewAnswer() {
        open()
        compose.runOnIdle {
            client.state.olderAsked(PLAN)
            client.state.olderArrived(PLAN, id(1), view(-20..0))
        }
        assertShown(HELD)

        arrive(HELD + 2)
        assertShown(HELD + 2)
    }

    @Test
    fun turningThePhoneKeepsAReadersPlace() {
        open()
        val before = scrollUp()

        restoration.emulateSavedInstanceStateRestore()
        arrive(HELD + 2)

        assertEquals(before.keys, place().keys)
    }

    @Test
    fun aTappedNotificationShowsTheNewestOnceAlsoWhenItLoadsAfterTheTap() {
        open()
        scrollUp()

        compose.runOnIdle { home.openNotification("s1", artifacts = false, planId = PLAN) }
        assertShown(HELD)
        arrive(HELD + 2)
        assertShown(HELD + 2)

        // Used up: neither a new answer nor turning the phone repeats it.
        val before = scrollUp()
        arrive(HELD + 4)
        assertEquals("a new answer", before, place())
        restoration.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertEquals("turning the phone", before.keys, place().keys)
    }

    private fun open() {
        client.state.arrived(PLAN, view(1..HELD), emptySet())
        restoration.setContent {
            val plans by client.state.plans.collectAsState()
            HelmTheme {
                PlanChatTab(
                    PLAN, plans.getValue(PLAN), client, LinkState.Advertising, NO_LINKS,
                    newestAsked = home.newestAskedPlanId == PLAN,
                    onNewestShown = home::newestShown,
                )
            }
        }
        compose.waitForIdle()
    }

    /** One read brings everything up to [last], as after a time in the background. */
    private fun arrive(last: Int) {
        compose.runOnIdle { client.state.arrived(PLAN, view(1..last), emptySet()) }
        compose.waitForIdle()
    }

    /** By hand, as a reader does. Returns [place]. */
    private fun scrollUp(): Map<String, Float> {
        compose.onNode(hasScrollToIndexAction()).performTouchInput { swipeDown() }
        compose.waitForIdle()
        return place().also { assertFalse("scrolled away from the newest", text(HELD) in it) }
    }

    private fun assertShown(number: Int) {
        compose.waitForIdle()
        compose.onNodeWithText(text(number), useUnmergedTree = true).assertIsDisplayed()
    }

    /** Every answer whose text is wholly on screen, and how far down it is. A sliver at the edge is no place. */
    private fun place(): Map<String, Float> {
        val shown = compose.onNode(hasScrollToIndexAction()).fetchSemanticsNode().boundsInRoot
        return (-20..HELD + 8).mapNotNull { number ->
            compose.onAllNodes(hasText(text(number)), useUnmergedTree = true)
                .fetchSemanticsNodes()
                .firstOrNull { it.boundsInRoot.height >= it.size.height && it.boundsInRoot.overlaps(shown) }
                ?.let { text(number) to it.boundsInRoot.top }
        }.toMap()
    }

    private fun view(numbers: IntRange) = PlanChatView(
        plan = PlanChatPlan(PLAN, "Example plan", PlanStatus.of("coding"), open = true, huddle = 0),
        members = emptyList(),
        entries = numbers.map {
            PlanChatEntry.Session(id(it), 1L, text(it), PlanPerson("s1", "Example", 1), lead = true, answers = null, factsAdded = 0)
        },
        more = false,
    )

    private fun id(number: Int) = "entry$number"
    private fun text(number: Int) = "Answer number $number."

    private companion object {
        const val PLAN = "plan-chat-tab-test"
        const val HELD = 30
        val NO_LINKS = PlanSessionLinks(emptyMap(), emptyMap(), {}, {})
    }
}
