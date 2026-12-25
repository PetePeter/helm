package com.potatomotato.helm.ui

import android.app.Activity
import android.app.Application
import android.content.pm.ActivityInfo
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.ForcedSize
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToKeyAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToKey
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.test.platform.app.InstrumentationRegistry
import com.potatomotato.helm.R
import com.potatomotato.helm.ble.HelmLink
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.FactoryMembership
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.SessionRepository
import com.potatomotato.helm.data.SessionTodo
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.ui.components.SessionState
import com.potatomotato.helm.ui.tablet.TABLET_SELECT_SESSION
import com.potatomotato.helm.ui.theme.HelmTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * The Sessions page of the real home screen with everything above the rows showing (PC figures and
 * filter): a phone on its side still lists its sessions, and a tablet keeps its todo pane.
 *
 * Runs like [DialogTapTest]: on one emulator, by hand. The phone's own window must be about
 * 914 x 411 dp on its side (1080 x 2400 at 420 dpi).
 */
class SessionsOnItsSideTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val reading = CoroutineScope(Dispatchers.Unconfined + Job())
    private val listed = (1..30).map { number ->
        HelmSession(
            id = "s$number",
            name = "Example %02d".format(number),
            projectPath = "/example",
            cliType = "example",
            cliTypeName = "Example CLI",
            activity = SessionState.Idle,
            todos = listOf(SessionTodo("t$number", "Example todo $number", waiting = false)),
            factory = if (number > 1) null else FactoryMembership(
                factoryId = "f",
                factoryName = "Example factory",
                role = FactoryRole.FactoryManager,
                parentSessionId = null,
                roleEnforcement = null,
                surfaced = false,
            ),
        )
    }

    /** Answers the two questions the page asks: what the phone may do, and how busy the PC is. */
    private val client: HelmClient = HelmClient(
        send = { bytes -> answer(JSONObject(String(bytes, Charsets.UTF_8))) },
        scheduler = ChannelScheduler { _, _ -> Cancellable {} },
        sessions = SessionRepository().apply { applySnapshot(listed) },
    )

    private fun answer(call: JSONObject): Boolean {
        val result = when (call.optString("method")) {
            "__mobile_tools__" -> """{"tools":[{"name":"__pc_stats__"},{"name":"session_create"}]}"""
            "__pc_stats__" -> PC_STATS
            else -> return false
        }
        val reply = """{"v":1,"t":"result","id":"${call.getString("id")}","result":$result}""".toByteArray()
        // Later, as a link does: the call is not yet noted as open while it is being sent.
        Handler(Looper.getMainLooper()).post { client.onInbound(reply) }
        return true
    }

    @Before
    fun readTheFigures() {
        // Without a link the pair button would take room as well.
        HelmLink.attach(RANK) {}
        HelmLink.publishState(RANK, LinkState.Linked)
        client.workspace.refreshCapabilities()
        compose.waitUntil { client.workspace.capabilities.allows("__pc_stats__") }
        reading.launch { client.pcStats.watch() }
        compose.waitUntil { client.pcStats.stats.value != null }
    }

    @After
    fun stop() {
        reading.cancel()
        HelmLink.detachRank(RANK)
    }

    @Test
    fun aPhoneOnItsSideShowsRowsAfterOneSwipeAndOpensOne() {
        layOnItsSide()
        assertTrue("no session row is wholly on screen", listed.any { rowIsWhole(it.name) })

        // The figures and the filter are above the rows, and go up with them.
        list().performTouchInput { swipeUp() }
        compose.waitForIdle()

        val whole = listed.count { rowIsWhole(it.name) }
        assertTrue("only $whole session rows are wholly on screen", whole >= 2)

        row(listed.first { rowIsWhole(it.name) }.name).performTouchInput { click() }
        compose.onNodeWithText(TABLET_SELECT_SESSION).assertDoesNotExist()
    }

    @Test
    fun aPhoneOnItsSideReachesTheLastRow() {
        layOnItsSide()

        list().performScrollToKey("s30")
        assertTrue("the last row is not wholly on screen", rowIsWhole("Example 30"))
        row("Example 30").performTouchInput { click() }
        compose.onNodeWithText(TABLET_SELECT_SESSION).assertDoesNotExist()
    }

    @Test
    fun aPhoneOnItsSideKeepsTheNewSessionLabel() {
        layOnItsSide()
        assertNewSessionIsWhole()
    }

    @Test
    fun aPhoneOnItsSideOpensTheTodosFromTheHeader() {
        layOnItsSide()
        list().performScrollToKey("s2")
        row(listed[1].name).performTouchInput { click() }
        compose.waitForIdle()

        compose.onNodeWithText("✓ 1 open").performTouchInput { click() }
        compose.waitForIdle()
        compose.onNodeWithText("Example todo 2").assertIsDisplayed()
    }

    @Test
    fun aTurnKeepsTheRowsWhereTheyWere() = whileTurning {
        list().performScrollToKey("s12")
        assertEquals("Example 12", firstWholeRow())

        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        assertEquals("Example 12", firstWholeRow())

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        assertEquals("Example 12", firstWholeRow())
    }

    @Test
    fun aTurnAtTheTopStaysAtTheTop() = whileTurning {
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        compose.onNodeWithText(string(R.string.sessions_filter_all)).assertIsDisplayed()

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        assertEquals("Example 01", firstWholeRow())
    }

    @Test
    fun aTabletKeepsItsTodoPaneBelowTheSessions() {
        compose.setContent { Home(DpSize(1280.dp, 752.dp)) }
        compose.waitForIdle()

        compose.onNodeWithText("No open todos").assertIsDisplayed()
        assertTrue(rowIsWhole(listed[1].name))
        assertNewSessionIsWhole()
    }

    @Test
    fun aNarrowTabletKeepsItsPicker() {
        compose.setContent { Home(DpSize(800.dp, 1232.dp)) }
        compose.waitForIdle()

        compose.onNodeWithText("⌄", substring = true).assertIsDisplayed()
        compose.onNodeWithText("No open todos").assertDoesNotExist()
        compose.onNodeWithText(string(R.string.sessions_new_session)).assertDoesNotExist()
    }

    @Composable
    private fun Home(size: DpSize? = null) = HelmTheme {
        if (size == null) HelmHome(client)
        else DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(size)) { HelmHome(client) }
    }

    private fun layOnItsSide() {
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        val window = compose.activity.resources.configuration
        assertTrue("window is ${window.screenWidthDp} x ${window.screenHeightDp} dp", window.screenWidthDp >= 840)
        assertTrue("window is ${window.screenWidthDp} x ${window.screenHeightDp} dp", window.screenHeightDp <= 411)
        compose.setContent { Home() }
        compose.waitForIdle()
    }

    private fun turn(orientation: Int) {
        val before = compose.activity
        compose.runOnUiThread { before.requestedOrientation = orientation }
        compose.waitUntil(TURN_MS) {
            compose.activity !== before && compose.activityRule.scenario.state.isAtLeast(Lifecycle.State.RESUMED)
        }
    }

    /** One lambda for every activity: drawn from another place in the code, the page would not find its saved state. */
    private val page: @Composable () -> Unit = { Home() }

    /** Turns the phone with the page open: the new activity draws it from the saved state, as MainActivity does. */
    private fun whileTurning(body: () -> Unit) {
        val application = app.applicationContext as Application
        val drawAgain = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, state: Bundle?) {
                if (activity is ComponentActivity && state != null) activity.setContent(content = page)
            }
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        }
        application.registerActivityLifecycleCallbacks(drawAgain)
        try {
            compose.runOnUiThread { compose.activity.setContent(content = page) }
            body()
        } finally {
            application.unregisterActivityLifecycleCallbacks(drawAgain)
        }
    }

    private fun firstWholeRow(): String {
        compose.waitForIdle()
        return listed.first { rowIsWhole(it.name) }.name
    }

    private fun list() = compose.onAllNodes(hasScrollToKeyAction()).onFirst()

    private fun row(name: String) = compose.onAllNodes(hasText(name, substring = true) and hasClickAction()).onFirst()

    /** On screen from top to bottom: a clipped row is as high as the part that shows. */
    private fun rowIsWhole(name: String): Boolean {
        val found = compose.onAllNodes(hasText(name, substring = true) and hasClickAction()).fetchSemanticsNodes()
        val node = found.firstOrNull() ?: return false
        return node.boundsInRoot.height >= node.size.height - 1 && node.size.height > 0
    }

    private fun assertNewSessionIsWhole() {
        val label = string(R.string.sessions_new_session)
        compose.onNodeWithText(label).assertIsDisplayed().assertHeightIsAtLeast(40.dp)
        val text = compose.onNode(hasText(label) and IS_PLAIN_TEXT, useUnmergedTree = true).fetchSemanticsNode()
        assertTrue("the label is cut off", text.size.height > 0 && text.boundsInRoot.height >= text.size.height - 1)
    }

    private fun string(id: Int): String = app.getString(id)

    private companion object {
        const val RANK = 99
        const val TURN_MS = 10_000L
        const val PC_STATS = """{"cpu":{"percent":23,"alert":false,"history":[12,30]},
            "ram":{"percent":61,"alert":false,"history":[60,61]},
            "disks":[{"name":"C:","percent":70,"alert":false},{"name":"D:","percent":40,"alert":false},{"name":"X:","percent":55,"alert":false}]}"""
        val IS_PLAIN_TEXT = SemanticsMatcher("has text of its own") { it.config.getOrNull(SemanticsProperties.Text) != null }
    }
}
