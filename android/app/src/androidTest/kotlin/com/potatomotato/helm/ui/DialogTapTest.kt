package com.potatomotato.helm.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.test.hasSetTextAction
import androidx.test.platform.app.InstrumentationRegistry
import com.potatomotato.helm.R
import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.HelmCli
import com.potatomotato.helm.data.SessionAction
import com.potatomotato.helm.ui.components.ConfirmDelete
import com.potatomotato.helm.ui.components.ScrimDialog
import com.potatomotato.helm.ui.control.SessionActionDialogState
import com.potatomotato.helm.ui.control.SessionActionDialogs
import com.potatomotato.helm.ui.control.SessionSheet
import com.potatomotato.helm.ui.control.sessionActions
import com.potatomotato.helm.ui.theme.HelmTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * A dialog closes on Back and on a tap beside its card, never on a tap on the card's own content.
 *
 * Needs a device, so `testDebugUnitTest` does not run it. Build with `assembleDebug
 * assembleDebugAndroidTest`, then install and run on ONE emulator with `adb -s <emulator>`:
 * `am instrument -w com.potatomotato.helm.test/androidx.test.runner.AndroidJUnitRunner`.
 * Not `connectedDebugAndroidTest`: it installs on every connected device, real phones included.
 */
class DialogTapTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun leaveHelmClosesOnlyBesideItsCard() {
        var dismissed = 0
        var backgrounded = 0
        compose.setContent {
            HelmTheme {
                ExitDialog(onBackground = { backgrounded++ }, onQuit = {}, onDismiss = { dismissed++ })
            }
        }

        tapText(string(R.string.exit_title))
        tapText(string(R.string.exit_body))
        assertEquals("a tap on the dialog's own text", 0, dismissed)

        tapText(string(R.string.exit_background))
        assertEquals("the button still answers", 1, backgrounded)
        assertEquals("the button does not also dismiss", 0, dismissed)

        tapBeside(string(R.string.exit_title))
        assertEquals("a tap beside the card", 1, dismissed)
    }

    @Test
    fun sessionActionDialogsCloseOnlyBesideTheirCard() {
        val state = SessionActionDialogState()
        compose.setContent {
            HelmTheme {
                SessionActionDialogs(
                    state = state,
                    sessionName = SESSION,
                    clis = listOf(HelmCli(cliType = "example", name = "Example CLI")),
                    onAction = {},
                    onRename = {},
                    onSwitchCli = {},
                    showConfirmationDialog = true,
                )
            }
        }

        val textByAction = mapOf(
            SessionAction.Close to string(R.string.control_confirm_close, SESSION),
            SessionAction.Rename to string(R.string.control_rename_title),
            SessionAction.SwitchCli to string(R.string.control_switch_cli_title),
        )
        val actions = sessionActions(keepWarm = false, frozen = false, capabilities = Capabilities.Unknown)
        for ((action, text) in textByAction) {
            compose.runOnIdle { state.select(actions.entry(action).copy(permitted = true)) }

            tapText(text)
            assertTrue("$action stays open on a tap on its text", state.isOpen)

            tapBeside(text)
            assertFalse("$action closes on a tap beside its card", state.isOpen)
        }
    }

    @Test
    fun sessionSheetClosesOnlyAboveItself() {
        var dismissed = 0
        compose.setContent {
            HelmTheme {
                SessionSheet(
                    sessionName = SESSION,
                    keepWarm = false,
                    frozen = false,
                    capabilities = Capabilities.Unknown,
                    onAction = {},
                    onRename = {},
                    onDismiss = { dismissed++ },
                )
            }
        }

        tapText(SESSION)
        tapText(string(R.string.control_group_chat))
        // Nothing is permitted yet, so this row is disabled and takes no taps itself.
        tapText(string(R.string.control_action_call))
        assertEquals("a tap on the sheet's own content", 0, dismissed)

        tapBeside(SESSION)
        assertEquals("a tap above the sheet", 1, dismissed)
    }

    @Test
    fun backClosesTheDialogBeforeItReachesTheScreenBehind() {
        var open by mutableStateOf(true)
        var screenBacks = 0
        compose.setContent {
            HelmTheme {
                BackHandler { screenBacks++ }
                if (open) ConfirmDelete(message = "Delete the example?", onConfirm = {}, onCancel = { open = false })
            }
        }

        pressBack()
        assertFalse("Back closes the dialog", open)
        assertEquals("the screen behind does not move", 0, screenBacks)

        pressBack()
        assertEquals("with the dialog gone, Back is the screen's again", 1, screenBacks)
    }

    @Test
    fun aBackKeyAnswersTheTopmostDialogOnlyThoughTheFocusIsInAFieldBelow() {
        var form by mutableStateOf(true)
        var sending by mutableStateOf(true)
        var question by mutableStateOf(true)
        compose.setContent {
            HelmTheme {
                if (form) ScrimDialog(title = "Form", onDismiss = { form = false }) { BasicTextField("", {}) }
                if (question) ScrimDialog(title = "Question", onDismiss = { question = false }) {}
                // Stays up while it sends, as ShareWaitDialog does.
                if (sending) ScrimDialog(title = "Sending", onDismiss = {}) {}
            }
        }
        compose.onNode(hasSetTextAction(), useUnmergedTree = true).requestFocus()

        pressBackKey()
        assertTrue("a dialog that is sending takes Back and stays, and so does all below it", form && question)

        compose.runOnIdle { sending = false }
        pressBackKey()
        assertFalse("the upper dialog closes", question)
        assertTrue("the dialog below stays", form)

        pressBackKey()
        assertFalse("then the lower one", form)
    }

    /** A real key: unlike the dispatcher, it goes through the focus. */
    private fun pressBackKey() {
        compose.waitForIdle()
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        compose.waitForIdle()
    }

    private fun pressBack() {
        compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.waitForIdle()
    }

    private fun string(id: Int, vararg args: Any): String = compose.activity.getString(id, *args)

    /** Unmerged: the clickable scrim merges the card's texts into itself, and its centre is not the text. */
    private fun tapText(text: String) {
        compose.onNodeWithText(text, useUnmergedTree = true).performTouchInput { click() }
        compose.waitForIdle()
    }

    /** Near the top of the window that shows [text], below the status bar; a Dialog has its own window. */
    private fun tapBeside(text: String) {
        compose.onNode(isRoot() and hasAnyDescendant(hasText(text)), useUnmergedTree = true)
            .performTouchInput { click(Offset(centerX, height * 0.1f)) }
        compose.waitForIdle()
    }

    private companion object {
        const val SESSION = "Example session"
    }
}
