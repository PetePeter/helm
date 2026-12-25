package com.potatomotato.helm

import android.annotation.SuppressLint
import android.Manifest
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import com.potatomotato.helm.ble.BlePermissions
import com.potatomotato.helm.ble.BluetoothAccess
import com.potatomotato.helm.ble.HelmLinkService
import com.potatomotato.helm.data.defaultDesktopLabel
import com.potatomotato.helm.link.HelmPairing
import com.potatomotato.helm.link.PairingState
import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.notify.AndroidNotifications
import com.potatomotato.helm.notify.IncomingRing
import com.potatomotato.helm.notify.RingGreeting
import com.potatomotato.helm.telecom.HelmCalls
import com.potatomotato.helm.telecom.answerRing
import com.potatomotato.helm.voice.MicMode
import com.potatomotato.helm.voice.PttKey
import com.potatomotato.helm.voice.VoiceCallService
import com.potatomotato.helm.voice.messageRes
import com.potatomotato.helm.voice.sharedPttKeyBindingStore
import com.potatomotato.helm.notify.PendingOpen
import com.potatomotato.helm.ui.pairing.PairingGate
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.PermissionRationale
import com.potatomotato.helm.ui.components.PrimaryButton
import com.potatomotato.helm.ui.HelmHome
import com.potatomotato.helm.ui.operator.OperatorKey
import com.potatomotato.helm.ui.pairing.PairingScreen
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing
import com.potatomotato.helm.ui.theme.HelmTheme
import com.potatomotato.helm.ui.tablet.LayoutChooser
import com.potatomotato.helm.ui.keyboard.KeyboardPttEvents

/**
 * Shell. It owns only what must happen before there is anything to show: the
 * permission gate, which explains itself rather than crashing, and the SAS
 * prompt, which has to interrupt. Everything past that is [HelmHome].
 */
class MainActivity : ComponentActivity() {
    private var redKeyHeld = false
    private val keyboardPttBindingStore by lazy { sharedPttKeyBindingStore(applicationContext) }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Declared, not inherited. API 35 forces edge-to-edge on regardless of
        // this call, so saying it out loud is the difference between a layout
        // contract and a silent platform default that a targetSdk bump changes
        // underneath us. HelmTheme consumes the insets it opens up.
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Phones default to "unspecified", which most OEMs map to three-way
        // rotation; FULL_USER adds upside-down while still obeying rotation lock.
        requestedOrientation =
            if (LayoutChooser.shouldPreferLandscape(resources.configuration.smallestScreenWidthDp)) {
                ActivityInfo.SCREEN_ORIENTATION_USER_LANDSCAPE
            } else {
                ActivityInfo.SCREEN_ORIENTATION_FULL_USER
            }
        // A cold start from a notification tap: the extra is on the launch intent
        // and there is no composition yet to hand it to, so it is parked. Not on a
        // rotation: that tap was honoured, and "the newest chat" has moved since.
        if (savedInstanceState == null) takeNotificationTap(intent)
        takeOperatorKey()
        // Recents and a rotation replay the old intent; its ticket is spent, not a new press.
        val replayed = savedInstanceState != null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (!replayed) takePttTicket(intent)
        setContent { HelmTheme { HelmRoot() } }
    }

    /** A warm tap — the activity is already up, so the intent arrives here instead. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        takeNotificationTap(intent)
        takeOperatorKey()
        takePttTicket(intent)
    }

    /** Opened some other way (icon, recents): a press made just now still counts, an older one is dropped. */
    override fun onResume() {
        super.onResume()
        takePttKey(ticket = null)
    }

    /** The talk key's own start, or a tap on its notification. A blocked start arrives here late, its ticket dead. */
    private fun takePttTicket(intent: Intent) {
        intent.getStringExtra(PttKey.EXTRA_TICKET)?.let(::takePttKey)
    }

    /** The AI Key's walkie-talkie call, started now that Helm is on screen, on its chat. */
    private fun takePttKey(ticket: String?) {
        val press = PttKey.takeParked(this, ticket) ?: return
        if (press.overLockScreen) showOverLockScreen(true)
        PendingOpen.request(press.targetId)
    }

    /**
     * A key press allowed to call from a locked phone (KeyPress.gate: the phone
     * was just in use). Read from the in-process press, not an intent extra —
     * this activity is exported and an extra could be sent by anyone.
     */
    private fun takeOperatorKey() {
        if (!OperatorKey.overLockScreen) return
        OperatorKey.overLockScreen = false
        showOverLockScreen(true)
    }

    /**
     * Opening the app is the user asking for the link: a phone that gave up
     * searching (LinkEnergyPolicy) starts again. Nothing while a link is up.
     */
    override fun onStart() {
        super.onStart()
        // A Bluetooth grant made in system settings while away is picked up here.
        BluetoothAccess.refresh(this)
        HelmPairing.rearm("the app was opened")
    }

    /**
     * Only an answered ring, or a key press on a just-used phone, earns the lock-screen pass, and only while visible:
     * once the activity is left, Helm is back behind the keyguard like any app.
     */
    override fun onStop() {
        super.onStop()
        showOverLockScreen(false)
        if (!isChangingConfigurations) HelmPairing.leaveHandPairing()
        // The key-up of a held talk key never reaches a stopped activity.
        if (PttKey.held || VoiceCallService.call.value?.state?.pttHeld == true) {
            redKeyHeld = false
            KeyboardPttEvents.clearHeldKey()
            PttKey.press(this, false)
        }
    }

    /**
     * PTT enters here before window focus, so a dialog cannot swallow the release.
     * RestrictedApi is a lint false positive: this overrides the public
     * Activity.dispatchKeyEvent, which androidx's ComponentActivity merely re-declares.
     */
    @SuppressLint("RestrictedApi")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (dispatchRedKey(event)) return true
        if (KeyboardPttEvents.handle(this, event, keyboardPttBindingStore)) return true
        return super.dispatchKeyEvent(event)
    }

    /**
     * The ThinkPhone Red Key (KEY_SEARCH) is the talk key of a push-to-talk
     * call. Only while Helm is on screen: catching it from the background takes
     * an accessibility service, and Play Protect blocks sideloaded apps that
     * declare one.
     */
    private fun dispatchRedKey(event: KeyEvent): Boolean {
        if (event.keyCode != KeyEvent.KEYCODE_SEARCH) return false
        return when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (redKeyHeld) return true
                if (!isTalkKey(event.keyCode)) return false
                if (event.repeatCount == 0) {
                    redKeyHeld = true
                    PttKey.press(this, true)
                }
                true
            }
            KeyEvent.ACTION_UP -> {
                if (!redKeyHeld && !isTalkKey(event.keyCode)) return false
                redKeyHeld = false
                PttKey.press(this, false)
                true
            }
            else -> false
        }
    }

    private fun isTalkKey(keyCode: Int): Boolean =
        keyCode == KeyEvent.KEYCODE_SEARCH && VoiceCallService.call.value?.state?.micMode == MicMode.PushToTalk

    private fun showOverLockScreen(show: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(show)
            setTurnScreenOn(show)
        } else {
            // API 26 only has the (deprecated since 27) window flags.
            @Suppress("DEPRECATION")
            val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            if (show) window.addFlags(flags) else window.clearFlags(flags)
        }
    }

    private fun takeNotificationTap(intent: Intent?) {
        // Answering the operator's ring: the activity is visible, which is what
        // lets the microphone service start. Without the mic grant the thread
        // opens instead, where the call button asks for it.
        intent?.getStringExtra(IncomingRing.EXTRA_ACCEPT_SESSION)?.let { sessionId ->
            // This activity is exported: without the ring's live ticket the
            // "answer" came from elsewhere, and it only opens the thread.
            if (!IncomingRing.tickets.redeem(sessionId, intent.getStringExtra(IncomingRing.EXTRA_ACCEPT_TICKET))) {
                PendingOpen.request(sessionId)
                return
            }
            IncomingRing.dismiss(this)
            // Answered on a locked phone: the call must start over the lock
            // screen, like a phone call does, not wait for an unlock.
            showOverLockScreen(true)
            val canTalk = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            // A real incoming call (Telecom) turns active on the car's screen.
            HelmCalls.of(this).answerRing(canTalk, refused = { Toast.makeText(this, it.messageRes, Toast.LENGTH_LONG).show() }) {
                val opening = RingGreeting.line(intent.getStringExtra(IncomingRing.EXTRA_ACCEPT_REASON).orEmpty())
                VoiceCallService.start(this, sessionId, opening)
            }
            PendingOpen.request(sessionId)
            return
        }
        if (intent?.action == AndroidNotifications.OPEN_NEWEST_ACTION) {
            val newest = AndroidNotifications.openNewest(this)
            HelmLog.i(HelmLog.NOTIFY, "notification tap: bundle, newest session ${newest?.sessionId}, artifacts=${newest?.artifacts}, plan=${newest?.planId}")
            PendingOpen.request(newest?.sessionId, newest?.artifacts == true, newest?.planId)
            return
        }
        val sessionId = intent?.getStringExtra(AndroidNotifications.EXTRA_SESSION_ID) ?: return
        val artifacts = intent.getBooleanExtra(AndroidNotifications.EXTRA_ARTIFACTS, false)
        val planId = intent.getStringExtra(AndroidNotifications.EXTRA_PLAN_ID)
        HelmLog.i(HelmLog.NOTIFY, "notification tap: session $sessionId, artifacts=$artifacts, plan=$planId")
        PendingOpen.request(sessionId, artifacts, planId)
    }
}

@Composable
private fun HelmRoot() {
    val context = LocalContext.current
    // Notifications only: Bluetooth is asked for where it is used, so a phone
    // that pairs over Wi-Fi never sees a Bluetooth prompt (E11).
    var granted by remember { mutableStateOf(BlePermissions.startupGranted(context)) }

    val request = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        granted = BlePermissions.startupGranted(context)
        if (granted) HelmLinkService.start(context)
    }

    if (!granted) {
        Interstitial {
            PermissionRationale(
                title = stringResource(R.string.permission_title),
                body = stringResource(R.string.permission_body),
                onGrant = { request.launch(BlePermissions.missingStartup(context).toTypedArray()) },
            )
        }
        return
    }

    LaunchedEffect(Unit) { HelmLinkService.start(context) }

    PairingGate(
        state = HelmPairing.state.collectAsState().value,
        paired = HelmPairing.desktops.collectAsState().value.mapTo(HashSet()) { it.machineId },
        home = { HelmHome() },
    ) { pairing -> PairingInterruption(pairing) }
}

@Composable
private fun failureText(failure: PairingState.Failure): String = when (failure) {
    is PairingState.Failed -> failure.message
    is PairingState.NotConfirmed -> stringResource(R.string.pairing_failed_not_confirmed)
    is PairingState.KeyMismatch -> {
        val desktops by HelmPairing.desktops.collectAsState()
        val name = desktops.firstOrNull { it.machineId == failure.desktopId }?.label ?: defaultDesktopLabel(failure.desktopId)
        stringResource(R.string.pairing_failed_key_mismatch, name)
    }
}

@Composable
private fun PairingInterruption(pairing: PairingState) {
    when (pairing) {
        // The SAS is the only moment that must interrupt whatever else is on
        // screen: an unanswered prompt is a link that never completes.
        is PairingState.Comparing -> Interstitial {
            PairingScreen(
                desktopId = pairing.desktopId,
                sas = pairing.sas,
                confirmed = pairing.confirmed,
                onMatch = { HelmPairing.confirm(true) },
                onReject = { HelmPairing.confirm(false) },
                onCancel = { HelmPairing.cancel() },
            )
        }

        // A failure the user cannot leave is a failure they have to force-quit
        // out of, so the message always comes with a way back.
        is PairingState.Failure -> Interstitial {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(HelmSpacing.Lg),
            ) {
                Text(
                    text = stringResource(R.string.pairing_failed_title),
                    color = HelmColors.Faint,
                    style = MaterialTheme.typography.labelSmall,
                )
                Text(
                    text = failureText(pairing),
                    color = HelmColors.Danger,
                    style = MaterialTheme.typography.bodyLarge,
                    textAlign = TextAlign.Center,
                )
                PrimaryButton(
                    text = stringResource(R.string.pairing_retry),
                    onClick = { HelmPairing.dismissFailure() },
                )
            }
        }

        // The one screen with no deadline behind it: the desktop drives the
        // handshake, and if it never answers this used to be a line of static
        // text with no spinner and no way out — indistinguishable from a hang.
        is PairingState.Handshaking -> Interstitial {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(HelmSpacing.Lg),
            ) {
                CircularProgressIndicator(color = HelmColors.Accent)
                Text(
                    text = stringResource(R.string.pairing_handshaking),
                    color = HelmColors.Accent,
                    style = MaterialTheme.typography.bodyLarge,
                )
                Text(
                    text = stringResource(R.string.pairing_handshaking_detail),
                    color = HelmColors.Dim,
                    style = MaterialTheme.typography.bodySmall,
                    textAlign = TextAlign.Center,
                )
                GhostButton(
                    text = stringResource(R.string.pairing_cancel),
                    onClick = { HelmPairing.cancel() },
                )
            }
        }

        // Not interruptions: PairingGate keeps the home screen for these.
        PairingState.Idle, is PairingState.Linked -> Unit
    }
}

/** A centred, gutter-padded page — the shape every non-list screen wants. */
@Composable
private fun Interstitial(content: @Composable () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(HelmSpacing.Xl),
        contentAlignment = Alignment.Center,
    ) {
        content()
    }
}

