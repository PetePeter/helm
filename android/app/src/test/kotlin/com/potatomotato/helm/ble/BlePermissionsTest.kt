package com.potatomotato.helm.ble

import android.Manifest
import com.potatomotato.helm.data.TransportPreference
import com.potatomotato.helm.link.LinkEnergyPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * E11: LAN pairing used to sit behind the Bluetooth prompt. The startup gate
 * must never carry a Bluetooth permission, and the peripheral must stay down
 * until the user grants one.
 */
class BlePermissionsTest {
    private val s = 31
    private val t = 33

    @Test
    fun `startup asks for notifications only, never Bluetooth`() {
        assertEquals(listOf(Manifest.permission.POST_NOTIFICATIONS), BlePermissions.startupFor(t))
        assertEquals(emptyList<String>(), BlePermissions.startupFor(s))
    }

    @Test
    fun `Bluetooth permissions are runtime only from Android 12`() {
        assertEquals(
            listOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT),
            BlePermissions.bluetoothFor(s),
        )
        assertEquals(emptyList<String>(), BlePermissions.bluetoothFor(30))
    }

    @Test
    fun `the peripheral needs the preference, the energy phase AND the grant`() {
        val searching = LinkEnergyPolicy.Phase.Searching
        assertTrue(bluetoothRadioAllowed(TransportPreference.Auto, searching, granted = true))
        assertFalse(bluetoothRadioAllowed(TransportPreference.Auto, searching, granted = false))
        assertFalse(bluetoothRadioAllowed(TransportPreference.LanOnly, searching, granted = true))
        assertFalse(bluetoothRadioAllowed(TransportPreference.Auto, LinkEnergyPolicy.Phase.OnLan, granted = true))
    }
}
