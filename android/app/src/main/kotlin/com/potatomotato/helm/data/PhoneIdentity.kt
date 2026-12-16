package com.potatomotato.helm.data

import android.content.Context
import android.os.Build
import android.provider.Settings
import java.util.UUID

/**
 * The phone's own stable machine identity.
 *
 * Generated once and kept for the life of the install. It is NOT the BLE address:
 * Android rotates the advertised address, and Helm keys its entire device
 * registry on this value — so a fresh id on every connection would fork a
 * duplicate registry entry and orphan the pairing.
 *
 * A factory reset or a reinstall legitimately produces a new identity, and the
 * user pairs again. That is the intended behaviour, not a bug to work around.
 */
object PhoneIdentity {
    private const val PREFS_NAME = "helm-identity"
    private const val KEY = "machineId"

    fun machineId(context: Context): String {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.getString(KEY, null)?.let { return it }
        return UUID.randomUUID().toString().also { prefs.edit().putString(KEY, it).apply() }
    }
}

/**
 * What the desktop's device list calls this phone (sent as `__device_info__` on
 * link up). The name the user gave the phone if there is one, else maker and
 * model, else a generic label — never blank, so the desktop never falls back to
 * showing the machineId.
 */
fun phoneDisplayName(userSet: String?, manufacturer: String?, model: String?): String {
    userSet?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    val maker = manufacturer?.trim().orEmpty().replaceFirstChar { it.uppercaseChar() }
    val device = model?.trim().orEmpty()
    return when {
        device.isEmpty() -> maker.ifEmpty { "Android phone" }
        maker.isEmpty() || device.startsWith(maker, ignoreCase = true) -> device
        else -> "$maker $device"
    }
}

/** [phoneDisplayName] from the system: the user-set device name, then [Build]. */
fun phoneDisplayName(context: Context): String = phoneDisplayName(
    runCatching { Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull(),
    Build.MANUFACTURER,
    Build.MODEL,
)
