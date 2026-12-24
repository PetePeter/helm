package com.potatomotato.helm.ui.pairing

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.potatomotato.helm.ui.theme.HelmRadius
import com.potatomotato.helm.ui.theme.HelmSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import com.potatomotato.helm.R
import com.potatomotato.helm.ble.BlePermissions
import com.potatomotato.helm.ble.BluetoothAccess
import com.potatomotato.helm.ble.LinkState
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.platform.LocalContext
import com.potatomotato.helm.ui.components.GhostButton
import com.potatomotato.helm.ui.components.HelmAppBar
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSpacing
import kotlinx.coroutines.delay

/**
 * What "Pair a desktop" leads to now instead of nothing.
 *
 * The phone is the BLE peripheral: it can only advertise and wait, it cannot
 * reach out to a desktop. Every past complaint about this button ("I pressed
 * it and nothing happened") was really a complaint about that fact having no
 * screen of its own — the tap re-advertised silently and the user had no way
 * to tell a hang from a link that was one desktop command away from starting.
 * This screen says the true thing: you are ready, waiting is expected, and the
 * next move belongs to the desktop.
 *
 * It is superseded automatically the moment a desktop actually connects —
 * MainActivity's [com.potatomotato.helm.link.PairingState.Handshaking] and
 * [com.potatomotato.helm.link.PairingState.Comparing] interstitials sit above
 * this screen in HelmHome's routing, so this waiting state simply stops being
 * drawn rather than needing to hand off to them.
 *
 * [open]: a Bluetooth pairing is running. It ends by itself after a while, after one look at the digits
 * and when the user leaves the app, and then the page must not claim to be waiting.
 */
@Composable
fun AwaitingDesktopScreen(
    open: Boolean,
    linkState: LinkState,
    onReadvertise: () -> Unit,
    onPairAt: (address: String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier.fillMaxSize().background(HelmColors.Bg)) {
        HelmAppBar(title = stringResource(R.string.pairing_wait_title), linkState = linkState, onBack = onBack)
        Box(
            modifier = Modifier.fillMaxSize().padding(HelmSpacing.Xl),
            contentAlignment = Alignment.Center,
        ) {
            AwaitingDesktopBody(open = open, onReadvertise = onReadvertise, onPairAt = onPairAt, onCancel = onBack)
        }
    }
}

@Composable
private fun AwaitingDesktopBody(
    open: Boolean,
    onReadvertise: () -> Unit,
    onPairAt: (address: String) -> Unit,
    onCancel: () -> Unit,
) {
    if (open) KeepScreenOn()
    var elapsedSeconds by remember { mutableIntStateOf(0) }
    LaunchedEffect(open) {
        elapsedSeconds = 0
        while (open) {
            delay(1_000)
            elapsedSeconds++
        }
    }
    val stillWaiting = elapsedSeconds >= STILL_WAITING_THRESHOLD_S

    // A poke and its acknowledgement are two different pieces of state on
    // purpose: the button always re-advertises (idempotent, harmless), but the
    // "just did that" line is its own short-lived flag so mashing the button
    // reads as "acknowledged, acknowledged, acknowledged" rather than one
    // acknowledgement quietly outliving the tap that caused it.
    var pokeCount by remember { mutableIntStateOf(0) }
    var showPoked by remember { mutableStateOf(false) }
    LaunchedEffect(pokeCount) {
        if (pokeCount == 0) return@LaunchedEffect
        showPoked = true
        delay(POKE_ACK_MS)
        showPoked = false
    }

    Column(
        modifier = Modifier.verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(HelmSpacing.Lg),
    ) {
        // The app bar above already carries the title and the live LinkBadge;
        // repeating either here would be the same fact said twice on one screen.
        if (open) CircularProgressIndicator(color = HelmColors.Accent)

        // The one instruction that used to live nowhere in the app: pairing
        // does not progress from this side, so the user needs to be told,
        // explicitly, to go act on the desktop.
        Text(
            text = stringResource(if (open) R.string.pairing_wait_instruction else R.string.pairing_wait_not_open),
            color = HelmColors.Dim,
            style = MaterialTheme.typography.bodyLarge,
            textAlign = TextAlign.Center,
        )

        if (open) Text(
            text = stringResource(R.string.pairing_wait_elapsed, formatElapsed(elapsedSeconds)),
            color = HelmColors.Faint,
            style = MaterialTheme.typography.bodySmall,
        )

        AnimatedVisibility(visible = stillWaiting) {
            Text(
                text = stringResource(R.string.pairing_wait_still_waiting),
                color = HelmColors.Faint,
                style = MaterialTheme.typography.bodySmall,
                textAlign = TextAlign.Center,
            )
        }

        AnimatedVisibility(visible = showPoked && open) {
            Text(
                text = stringResource(R.string.pairing_wait_readvertised),
                color = HelmColors.Accent,
                style = MaterialTheme.typography.bodySmall,
            )
        }

        Column(
            modifier = Modifier,
            verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm),
        ) {
            // Bluetooth is asked for HERE, where it is used, and nowhere before:
            // pairing over Wi-Fi below never needs it (E11).
            val context = LocalContext.current
            val bluetoothGranted by BluetoothAccess.granted.collectAsState()
            val askBluetooth = rememberLauncherForActivityResult(
                ActivityResultContracts.RequestMultiplePermissions(),
            ) {
                BluetoothAccess.refresh(context)
                if (BluetoothAccess.granted.value) onReadvertise()
            }
            if (bluetoothGranted) {
                GhostButton(
                    text = stringResource(R.string.pairing_wait_readvertise),
                    onClick = {
                        pokeCount++
                        onReadvertise()
                    },
                )
            } else {
                GhostButton(
                    text = stringResource(R.string.pairing_allow_bluetooth),
                    onClick = { askBluetooth.launch(BlePermissions.missingBluetooth(context).toTypedArray()) },
                )
            }
            GhostButton(text = stringResource(R.string.pairing_cancel), onClick = onCancel)
        }

        PairByAddress(onPairAt = onPairAt)
    }
}

/**
 * The way in when the desktop's radio cannot hear this phone: dial the desktop
 * over Wi-Fi instead. Same handshake, same six digits — only the pipe differs.
 */
@Composable
private fun PairByAddress(onPairAt: (address: String) -> Unit) {
    var address by remember { mutableStateOf("") }
    val label = stringResource(R.string.pairing_by_address_label)
    val hint = stringResource(R.string.pairing_by_address_hint)
    val submit = { if (address.isNotBlank()) onPairAt(address.trim()) }
    Column(verticalArrangement = Arrangement.spacedBy(HelmSpacing.Sm)) {
        Text(text = label, color = HelmColors.Dim, style = MaterialTheme.typography.bodySmall)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(HelmRadius.Md))
                .background(HelmColors.Surface2)
                .border(HelmSize.Hairline, HelmColors.Line, RoundedCornerShape(HelmRadius.Md))
                .padding(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
        ) {
            BasicTextField(
                value = address,
                onValueChange = { address = it },
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = HelmColors.Txt),
                cursorBrush = SolidColor(HelmColors.Accent),
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(onGo = { submit() }),
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = label },
                // The dialler needs host AND port; without an example the field
                // gave no clue that a bare IP would be refused.
                decorationBox = { field ->
                    if (address.isEmpty()) {
                        Text(text = hint, color = HelmColors.Faint, style = MaterialTheme.typography.bodyMedium)
                    }
                    field()
                },
            )
        }
        GhostButton(text = stringResource(R.string.pairing_by_address_button), onClick = submit)
    }
}

/** Past this, "still working" needs to be said out loud rather than implied by a spinner. */
private const val STILL_WAITING_THRESHOLD_S = 30

/** Long enough to read, short enough that a second tap does not look stuck on. */
private const val POKE_ACK_MS = 2_000L
