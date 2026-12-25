package com.potatomotato.helm.ui

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import com.potatomotato.helm.R
import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.data.HelmCli
import com.potatomotato.helm.data.SpawnProgress
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.link.PairingState
import com.potatomotato.helm.ui.control.SpawnScreen
import com.potatomotato.helm.ui.pairing.PairingGate
import com.potatomotato.helm.ui.plans.PlanSpawn
import com.potatomotato.helm.ui.theme.HelmTheme
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The New session form on the real home screen, over a Helm that answers `session_create` and
 * `session_list` only when the test says so: one press is one session, however long that takes.
 *
 * Runs like [DialogTapTest]: on one emulator, by hand.
 */
class SpawnWaitTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val asked = CopyOnWriteArrayList<Pair<String, String>>()
    private var widthDp by mutableStateOf<Int?>(null)

    @Volatile
    private var answersLists = true

    @Volatile
    private var rows = """[{"id":"s1","name":"$OLD","activityLevel":"idle"}]"""

    private val client: HelmClient = HelmClient(send = ::receive, scheduler = ChannelScheduler { _, _ -> Cancellable {} })

    private fun receive(bytes: ByteArray): Boolean {
        val call = JSONObject(String(bytes))
        val id = call.getString("id")
        val method = call.getString("method")
        asked.add(method to id)
        val result = when (method) {
            "session_list" -> if (answersLists) rows else null
            "__mobile_tools__" -> """{"tools":[{"name":"session_list"},{"name":"session_create"},{"name":"tool_list"},{"name":"directory_list"}]}"""
            "tool_list" -> """[{"cliType":"example","name":"Example CLI"},{"cliType":"other","name":"Other CLI"}]"""
            "directory_list" -> """[{"dirPath":"/example","name":"$FOLDER","projectId":"p","projectName":"Example"}]"""
            else -> null
        }
        if (result != null) answer(id, result)
        return true
    }

    @Before
    fun openForm() {
        compose.runOnUiThread {
            compose.activity.setContent {
                HelmTheme {
                    PairingGate(
                        state = PairingState.Linked("desk"),
                        paired = setOf("desk"),
                        home = { Box(widthDp?.let { Modifier.requiredWidth(it.dp) } ?: Modifier) { HelmHome(client) } },
                        interruption = {},
                    )
                }
            }
        }
        client.sessions.refreshSessions()
        client.workspace.refreshCapabilities()
        compose.waitForIdle()
        compose.onAllNodes(hasText(string(R.string.home_tab_sessions)) and hasClickAction()).onFirst().performClick()
        tapLast(string(R.string.sessions_new_session))
        tapLast(string(R.string.spawn_next))
        tapLast("Example CLI")
        tapLast("Example")
        answersLists = false
    }

    @Test
    fun repeatedPressesMakeOneSessionAndItOpensWhenItsRowComes() {
        pressFolder()
        pressFolder()
        compose.onNodeWithText(string(R.string.spawn_creating)).assertIsNotEnabled()
        picture("creating")

        answerCreate()
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText(string(R.string.spawn_opening)).assertIsNotEnabled()
        picture("opening")
        pressFolder()
        assertEquals(1, creates())

        showNewRow()
        compose.waitUntil(WAIT_MS) { client.workspace.control.spawn.value == SpawnProgress.Idle }
        compose.onNodeWithText(string(R.string.session_tab_chat)).assertExists()
        assertEquals(1, creates())
    }

    @Test
    fun aTabletLocksTheFormToo() {
        compose.runOnUiThread { widthDp = 900 }
        pressFolder()
        answerCreate()
        compose.onNodeWithText(string(R.string.spawn_opening)).assertIsNotEnabled()
        pressFolder()
        assertEquals(1, creates())
    }

    @Test
    fun aRowThatNeverComesEndsOnTheSessionListWithANotice() {
        pressFolder()
        answerCreate()
        compose.runOnUiThread { client.workspace.control.clearNotice() }

        compose.mainClock.advanceTimeBy(25_000)

        compose.onNodeWithText(string(R.string.control_notice_done_spawn)).assertIsDisplayed()
        compose.onNodeWithText(OLD).assertIsDisplayed()
        compose.onNodeWithText(string(R.string.sessions_new_session)).assertIsEnabled()
        picture("given-up")
    }

    @Test
    fun aCreateLostWithTheLinkEndsOnTheSessionList() {
        pressFolder()
        compose.runOnUiThread { client.onLinkLost() }
        compose.waitForIdle()

        compose.onNodeWithText(HelmClient.SPAWN_UNANSWERED).assertIsDisplayed()
        compose.onNodeWithText(OLD).assertIsDisplayed()
        picture("unanswered")
    }

    @Test
    fun aFailedCreateGivesTheFormBack() {
        pressFolder()
        val id = asked.last { it.first == "session_create" }.second
        inbound("""{"v":1,"t":"error","id":"$id","error":{"code":-32000,"message":"No such folder"}}""")
        compose.mainClock.advanceTimeBy(3_000)

        compose.onNodeWithText("No such folder").assertIsDisplayed()
        compose.onNodeWithText(string(R.string.spawn_start)).assertIsEnabled()
        picture("failed")
    }

    @Test
    fun whoeverLeftTheFormIsNotPulledIntoTheNewSession() {
        pressFolder()
        tapLast(string(R.string.spawn_back))
        compose.onNodeWithText(OLD).assertIsDisplayed()

        answerCreate()
        showNewRow()
        compose.mainClock.advanceTimeBy(5_000)

        compose.onNodeWithText(OLD).assertIsDisplayed()
        compose.onNodeWithText(NEW).assertIsDisplayed()
        compose.onNodeWithText(string(R.string.sessions_new_session)).assertIsEnabled()
    }

    @Test
    fun aPlansFormIsLockedUntilItsSessionOpens() {
        var spawns = 0
        var spawn by mutableStateOf<SpawnProgress>(SpawnProgress.Idle)
        compose.runOnUiThread {
            compose.activity.setContent {
                HelmTheme {
                    SpawnScreen(
                        directories = emptyList(), clis = listOf(HelmCli("example", "Example CLI")), directoriesError = null,
                        sessions = emptyList(), linkState = LinkState.Linked, spawn = spawn, machines = emptyList(), onMachine = {},
                        onSpawn = { _, _, _, _ -> spawns++; spawn = SpawnProgress.Creating },
                        onRetryDirectories = {}, onBack = {}, plan = PlanSpawn("/example", "Plan name", "Do it"),
                    )
                }
            }
        }
        compose.onNodeWithText(string(R.string.spawn_start)).performClick()
        compose.runOnUiThread { spawn = SpawnProgress.Opening("s2") }
        compose.mainClock.advanceTimeBy(5_000)

        compose.onNodeWithText(string(R.string.spawn_opening)).assertIsNotEnabled().performClick()
        picture("plan-opening")
        assertEquals(1, spawns)
    }

    private fun pressFolder() {
        val node = compose.onAllNodesWithText(FOLDER).onLast()
        node.performClick()
        compose.waitForIdle()
    }

    private fun answerCreate() {
        answer(asked.last { it.first == "session_create" }.second, """{"id":"s2"}""")
        compose.waitForIdle()
    }

    /** The row reaches the phone by whichever ask is still open. */
    private fun showNewRow() {
        rows = """[{"id":"s1","name":"$OLD","activityLevel":"idle"},{"id":"s2","name":"$NEW","activityLevel":"idle"}]"""
        answer(asked.last { it.first == "session_list" }.second, rows)
    }

    private fun creates() = asked.count { it.first == "session_create" }

    private fun answer(id: String, result: String) = inbound("""{"v":1,"t":"result","id":"$id","result":$result}""")

    private fun inbound(record: String) = client.onInbound(record.toByteArray())

    private fun tapLast(text: String) {
        compose.onAllNodes(hasText(text) and hasClickAction()).onLast().performSemanticsAction(SemanticsActions.OnClick)
        compose.waitForIdle()
    }

    /** For the eyes of whoever runs this; nothing compares them. */
    private fun picture(name: String) {
        val shot = compose.onRoot().captureToImage().asAndroidBitmap()
        File(app.getExternalFilesDir(null), "spawn-$name.png").outputStream().use { shot.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun string(id: Int): String = app.getString(id)

    private companion object {
        const val OLD = "Old session"
        const val NEW = "New one"
        const val FOLDER = "example-folder"
        const val WAIT_MS = 10_000L
    }
}
