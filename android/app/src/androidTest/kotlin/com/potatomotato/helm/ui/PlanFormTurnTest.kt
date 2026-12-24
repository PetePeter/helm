package com.potatomotato.helm.ui

import android.app.Activity
import android.app.Application
import android.content.pm.ActivityInfo
import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.dp
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.platform.app.InstrumentationRegistry
import com.potatomotato.helm.R
import com.potatomotato.helm.crypto.Cancellable
import com.potatomotato.helm.crypto.ChannelScheduler
import com.potatomotato.helm.data.HelmSession
import com.potatomotato.helm.data.ProjectRepository
import com.potatomotato.helm.data.SessionRepository
import com.potatomotato.helm.link.HelmClient
import com.potatomotato.helm.link.PairingState
import com.potatomotato.helm.ui.components.SessionState
import com.potatomotato.helm.ui.pairing.PairingGate
import com.potatomotato.helm.ui.theme.HelmTheme
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * The New plan form on the real home screen, over a client whose link never answers: turning the
 * phone, or giving the window another width, keeps the form and what was typed in it.
 *
 * Runs like [DialogTapTest]: on one emulator, by hand.
 */
class PlanFormTurnTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as Application
    private var widthDp by mutableStateOf<Int?>(null)

    private val client = HelmClient(
        send = { false },
        scheduler = ChannelScheduler { _, _ -> Cancellable {} },
        projects = ProjectRepository().apply {
            projectsArrived(JSONArray("""[{"id":"p","name":"Example","canonicalPath":"/example"}]"""))
        },
        sessions = SessionRepository().apply {
            applySnapshot(
                listOf(
                    HelmSession(
                        id = "s1",
                        name = SESSION,
                        projectPath = "/example",
                        cliType = "example",
                        cliTypeName = "Example CLI",
                        activity = SessionState.Idle,
                    ),
                ),
            )
        },
    )

    /** Puts the screen back into an activity that a turn made new, as MainActivity does in onCreate. */
    private val drawAgain = object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, state: Bundle?) {
            if (activity is ComponentActivity && state != null) draw(activity)
        }
        override fun onActivityStarted(activity: Activity) = Unit
        override fun onActivityResumed(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivityStopped(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = Unit
    }

    @Before
    fun openHome() {
        app.registerActivityLifecycleCallbacks(drawAgain)
        compose.runOnUiThread { draw(compose.activity) }
    }

    @After
    fun stopDrawing() = app.unregisterActivityLifecycleCallbacks(drawAgain)

    @Test
    fun aTurnKeepsTheFormOfThePlansPage() {
        openRootPlans()
        typeNewPlan()

        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        assertFormAsTyped()

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        assertFormAsTyped()
    }

    @Test
    fun anotherWidthKeepsTheFormOfThePlansPage() {
        openRootPlans()
        typeNewPlan()
        throughEveryLayout()
    }

    @Test
    fun aTurnKeepsTheFormOfASessionsPlansTab() {
        openSessionPlans()
        typeNewPlan()

        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        assertFormAsTyped()

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        assertFormAsTyped()
    }

    @Test
    fun anotherWidthKeepsTheFormOfASessionsPlansTab() {
        openSessionPlans()
        typeNewPlan()
        throughEveryLayout()
    }

    @Test
    fun onItsSideThePlanCanStillBeCreated() {
        openRootPlans()
        typeNewPlan()
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)

        compose.onNodeWithText(string(R.string.plan_new_confirm)).performScrollTo().performClick()
        compose.onNodeWithText(string(R.string.plan_new_title)).assertDoesNotExist()

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        compose.onNodeWithText(string(R.string.plan_new_title)).assertDoesNotExist()
    }

    @Test
    fun aTurnWithAVeryLongDescriptionKeepsTheRestOfTheForm() {
        openSessionPlans()
        typeNewPlan()
        val description = compose.onNodeWithContentDescription(string(R.string.plan_field_description))
        description.performTextReplacement("long ".repeat(120_000))

        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)

        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).assertTextEquals(TITLE)
        compose.onNodeWithContentDescription(string(R.string.plan_field_description)).assertTextEquals("")
    }

    @Test
    fun aTurnKeepsTheNewSequenceForm() {
        openSessionPlans()
        tapLast(string(R.string.plans_toolbar_new_sequence))
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).performTextInput(TITLE)
        compose.onNodeWithContentDescription(string(R.string.sequence_field_mission)).performTextInput(DESCRIPTION)

        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)

        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).assertTextEquals(TITLE)
        compose.onNodeWithContentDescription(string(R.string.sequence_field_mission)).assertTextEquals(DESCRIPTION)
    }

    @Test
    fun aCancelledFormLeavesNoTextBehindAfterATurn() {
        openSessionPlans()
        typeNewPlan()
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
        tapLast(string(R.string.plan_form_cancel))

        turn(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).assertDoesNotExist()

        tapLast(string(R.string.plans_toolbar_new_plan))
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).assertTextEquals("")
        compose.onNodeWithContentDescription(string(R.string.plan_field_description)).assertTextEquals("")
    }

    @Test
    fun afterATurnBackClosesTheFormAndNotThePlansPageBelow() {
        openRootPlans()
        typeNewPlan()
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)

        backOutOfTheForm()
        compose.onNodeWithText(string(R.string.plan_new_title)).assertDoesNotExist()
        compose.onNodeWithText(string(R.string.plans_toolbar_new_plan)).assertIsDisplayed()
    }

    @Test
    fun afterATurnBackClosesTheFormAndNotTheSessionBelow() {
        openSessionPlans()
        typeNewPlan()
        turn(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)

        backOutOfTheForm()
        compose.onNodeWithText(string(R.string.plan_new_title)).assertDoesNotExist()
        compose.onNodeWithText(string(R.string.plans_toolbar_new_plan)).assertIsDisplayed()
    }

    @Test
    fun afterTypingOneBackHidesTheKeyboardAndTheNextClosesTheForm() {
        openRootPlans()
        tapLast(string(R.string.plans_toolbar_new_plan))
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).performClick()
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).performTextInput(TITLE)
        // A real key ends touch mode, and only then can the scrim take the focus.
        InstrumentationRegistry.getInstrumentation().sendStringSync("zz")
        compose.waitUntil(KEYBOARD_MS) { keyboardUp() }

        pressBackKey()
        compose.waitUntil(KEYBOARD_MS) { !keyboardUp() }
        compose.onNodeWithText(string(R.string.plan_new_title)).assertIsDisplayed()

        pressBackKey()
        compose.onNodeWithText(string(R.string.plan_new_title)).assertDoesNotExist()
        compose.onNodeWithText(string(R.string.plans_toolbar_new_plan)).assertIsDisplayed()
    }

    private fun draw(activity: ComponentActivity) = activity.setContent {
        HelmTheme {
            PairingGate(
                state = PairingState.Linked("desk"),
                paired = setOf("desk"),
                home = { Box(widthDp?.let { Modifier.requiredWidth(it.dp) } ?: Modifier) { HelmHome(client) } },
                interruption = {},
            )
        }
    }

    private fun openRootPlans() {
        compose.onAllNodes(hasText(string(R.string.home_tab_sessions)) and hasClickAction()).onFirst().performClick()
        tapLast(string(R.string.home_tab_plans))
    }

    private fun openSessionPlans() {
        tapLast(SESSION)
        tapLast(string(R.string.session_tab_plans))
    }

    private fun typeNewPlan() {
        tapLast(string(R.string.plans_toolbar_new_plan))
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).performTextInput(TITLE)
        compose.onNodeWithContentDescription(string(R.string.plan_field_description)).performTextInput(DESCRIPTION)
        tapLast(TYPE)
        assertFormAsTyped()
    }

    private fun assertFormAsTyped() {
        compose.waitForIdle()
        compose.onNodeWithContentDescription(string(R.string.plan_field_title)).assertTextEquals(TITLE)
        compose.onNodeWithContentDescription(string(R.string.plan_field_description)).assertTextEquals(DESCRIPTION)
        compose.onNodeWithText(string(R.string.plan_choice_selected, TYPE)).assertExists()
    }

    /** Phone, both tablet layouts, and back: LayoutChooser's limits are 600 and 840 dp. */
    private fun throughEveryLayout() {
        for (width in listOf(400, 700, 900, 400)) {
            compose.runOnUiThread { widthDp = width }
            assertFormAsTyped()
        }
    }

    private fun turn(orientation: Int) {
        val before = compose.activity
        compose.runOnUiThread { before.requestedOrientation = orientation }
        compose.waitUntil(TURN_MS) { compose.activityRule.scenario.state.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED) && compose.activity !== before }
        assertNotSame("the turn made a new activity", before, compose.activity)
        val landscape = compose.activity.resources.configuration.let { it.screenWidthDp > it.screenHeightDp }
        assertEquals(orientation == ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE, landscape)
    }

    /** The key itself, through the window: a dispatcher call would skip the keyboard and the focus. */
    private fun pressBackKey() {
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        compose.waitForIdle()
    }

    /** A turn can bring the keyboard back, and then the first Back may be the keyboard's. */
    private fun backOutOfTheForm() {
        val keyboard = keyboardUp()
        pressBackKey()
        val open = compose.onAllNodesWithText(string(R.string.plan_new_title)).fetchSemanticsNodes().isNotEmpty()
        if (keyboard && open) pressBackKey()
    }

    private fun keyboardUp(): Boolean = compose.runOnUiThread {
        ViewCompat.getRootWindowInsets(compose.activity.window.decorView)?.isVisible(WindowInsetsCompat.Type.ime()) == true
    }

    /** Not by place: a keyboard on its way up or down moves what the finger would aim at. */
    private fun tapLast(text: String) {
        compose.onAllNodes(hasText(text) and hasClickAction()).onLast().performSemanticsAction(SemanticsActions.OnClick)
        compose.waitForIdle()
    }

    private fun string(id: Int, vararg args: Any): String = app.getString(id, *args)

    private companion object {
        const val SESSION = "Example session"
        const val TITLE = "Example title"
        const val DESCRIPTION = "Example description"
        const val TYPE = "bug"
        const val TURN_MS = 10_000L
        const val KEYBOARD_MS = 5_000L
    }
}
