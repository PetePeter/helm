package com.potatomotato.helm.ble

import android.Manifest
import android.content.Context
import android.os.Build
import com.potatomotato.helm.Permissions
import com.potatomotato.helm.data.TransportPreference
import com.potatomotato.helm.link.LinkEnergyPolicy
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * The runtime permissions the link needs, split by WHEN they are asked.
 *
 * [startup] gates the app: notifications only. Bluetooth is asked for where
 * Bluetooth is actually used (the pairing screen's Bluetooth action), never up
 * front — a phone that pairs and links over Wi-Fi must not need it (E11).
 * Until it is granted, [BluetoothAccess] keeps the peripheral down and the LAN
 * dialler carries the link alone.
 *
 * BLUETOOTH_SCAN is absent on purpose — a pure peripheral never scans, and it is
 * location-adjacent, so asking for it would cost the user a worse prompt for
 * nothing. See the manifest comment.
 */
object BlePermissions {
    fun startupFor(sdk: Int): List<String> = buildList {
        if (sdk >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
    }

    fun bluetoothFor(sdk: Int): List<String> = buildList {
        if (sdk >= Build.VERSION_CODES.S) {
            add(Manifest.permission.BLUETOOTH_ADVERTISE)
            add(Manifest.permission.BLUETOOTH_CONNECT)
        }
    }

    val startup: List<String> get() = startupFor(Build.VERSION.SDK_INT)
    val bluetooth: List<String> get() = bluetoothFor(Build.VERSION.SDK_INT)

    fun missingStartup(context: Context): List<String> = Permissions.missing(context, startup)
    fun startupGranted(context: Context): Boolean = Permissions.allGranted(context, startup)

    fun missingBluetooth(context: Context): List<String> = Permissions.missing(context, bluetooth)
}

/**
 * Whether the Bluetooth grant is held, process-wide — the third gate on the
 * peripheral (see [bluetoothRadioAllowed]). A flow so the link service brings
 * the radio up the moment the user grants it, without a restart. Re-read with
 * [refresh] whenever a grant may have changed (resume, a permission result).
 */
object BluetoothAccess {
    private val _granted = MutableStateFlow(false)
    val granted: StateFlow<Boolean> = _granted.asStateFlow()

    fun refresh(context: Context) {
        _granted.value = Permissions.allGranted(context, BlePermissions.bluetooth)
    }
}

/** The peripheral runs only when the user's choice, the energy policy AND the grant all allow it. */
fun bluetoothRadioAllowed(
    preference: TransportPreference,
    phase: LinkEnergyPolicy.Phase,
    granted: Boolean,
): Boolean = preference.allowsBluetooth && phase.bluetooth && granted
