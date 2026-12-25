package com.potatomotato.helm.telecom

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.voice.AudioRoute

/** A call, of any app, is ringing or up: every mode above normal is one. */
val AudioManager.inSomeCall: Boolean get() = mode > AudioManager.MODE_NORMAL

/**
 * [CallAudio] on AudioManager. Never offers the earpiece: these devices are not
 * held to an ear, and some report one they do not have (Lenovo TB-8505F), which
 * would make the call silent.
 */
class TabletCallAudio(private val context: Context) : CallAudio {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var held: Held? = null

    /** Before Android 12: the headset link is up. It connects some time after it is asked. */
    private var scoConnected = false

    /** Before Android 12: the headset link was asked for and is still wanted. */
    private var scoWanted = false

    override val otherCall: Boolean get() = audio.inSomeCall

    /** Everything one call registered, so [release] undoes exactly that. */
    private inner class Held(onLost: () -> Unit, private val onDevices: () -> Unit) : AudioDeviceCallback() {
        val focus: AudioFocusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            .setOnAudioFocusChangeListener(
                { change ->
                    HelmLog.i(HelmLog.UI, "direct call: audio focus change $change")
                    // A passing loss is another app's ring or prompt: the call stays.
                    if (change == AudioManager.AUDIOFOCUS_LOSS) onLost()
                },
                main,
            )
            .build()

        private val sco = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                // The state from before this call says nothing about it.
                if (isInitialStickyBroadcast) return
                when (intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR)) {
                    AudioManager.SCO_AUDIO_STATE_CONNECTED -> scoConnected = scoWanted
                    AudioManager.SCO_AUDIO_STATE_CONNECTING -> return
                    // The headset link failed or dropped: never leave the call without sound.
                    else -> if (scoWanted) requestLegacy(AudioRoute.Speaker) else return
                }
                onDevices()
            }
        }

        private var modern: Any? = null

        fun register() {
            audio.registerAudioDeviceCallback(this, main)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val listener = AudioManager.OnCommunicationDeviceChangedListener { onDevices() }
                audio.addOnCommunicationDeviceChangedListener({ main.post(it) }, listener)
                modern = listener
            } else {
                context.registerReceiver(sco, IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED))
            }
        }

        fun unregister() {
            audio.unregisterAudioDeviceCallback(this)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audio.removeOnCommunicationDeviceChangedListener(modern as AudioManager.OnCommunicationDeviceChangedListener)
            } else {
                context.unregisterReceiver(sco)
            }
        }

        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = onDevices()

        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = onDevices()
    }

    override fun acquire(onLost: () -> Unit, onDevices: () -> Unit): Boolean {
        release()
        val call = Held(onLost, onDevices)
        if (audio.requestAudioFocus(call.focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
        held = call
        call.register()
        return true
    }

    override fun release() {
        val call = held ?: return
        held = null
        call.unregister()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audio.clearCommunicationDevice() else resetLegacyRoute()
        audio.abandonAudioFocusRequest(call.focus)
    }

    override fun available(): Set<AudioRoute> {
        val devices = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audio.availableCommunicationDevices
        } else {
            audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        }
        return devices.mapNotNullTo(HashSet()) { routeOf(it.type) }
    }

    override fun current(): AudioRoute? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        audio.communicationDevice?.let { routeOf(it.type) }
    } else {
        legacyRoute()
    }

    override fun request(route: AudioRoute) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) requestDevice(route) else requestLegacy(route)
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun requestDevice(route: AudioRoute) {
        val device = audio.availableCommunicationDevices.firstOrNull { routeOf(it.type) == route }
        if (device == null || !audio.setCommunicationDevice(device)) {
            HelmLog.w(HelmLog.UI, "direct call: route not available: $route")
        }
    }

    // The calls below are deprecated since Android 12, which has setCommunicationDevice.
    @Suppress("DEPRECATION")
    private fun legacyRoute(): AudioRoute? = when {
        audio.isSpeakerphoneOn -> AudioRoute.Speaker
        scoConnected -> AudioRoute.Bluetooth
        AudioRoute.WiredHeadset in available() -> AudioRoute.WiredHeadset
        else -> null
    }

    @Suppress("DEPRECATION")
    private fun requestLegacy(route: AudioRoute) {
        if (route == AudioRoute.Bluetooth) {
            audio.isSpeakerphoneOn = false
            scoWanted = true
            audio.startBluetoothSco()
            audio.isBluetoothScoOn = true
        } else {
            stopSco()
            audio.isSpeakerphoneOn = route == AudioRoute.Speaker
        }
    }

    @Suppress("DEPRECATION")
    private fun stopSco() {
        audio.isBluetoothScoOn = false
        audio.stopBluetoothSco()
        scoWanted = false
        scoConnected = false
    }

    @Suppress("DEPRECATION")
    private fun resetLegacyRoute() {
        stopSco()
        audio.isSpeakerphoneOn = false
    }

    private fun routeOf(deviceType: Int): AudioRoute? = when (deviceType) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> AudioRoute.Speaker
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET -> AudioRoute.Bluetooth
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        -> AudioRoute.WiredHeadset
        else -> null
    }
}
