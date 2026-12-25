package com.potatomotato.helm.telecom

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.telephony.TelephonyManager
import com.potatomotato.helm.ble.HelmLink
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.link.HelmPairing
import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.notify.IncomingRing
import com.potatomotato.helm.ui.pairing.provenLink
import com.potatomotato.helm.voice.VoiceCallService
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** This device's [CallSystem], chosen once per process ([callsUseTelecom]). */
object HelmCalls {
    @Volatile
    private var chosen: CallSystem? = null

    fun of(context: Context): CallSystem = chosen ?: synchronized(this) {
        chosen ?: choose(context.applicationContext).also { chosen = it }
    }

    private fun choose(context: Context): CallSystem {
        // The question Telecom itself asks before it takes an account.
        @Suppress("DEPRECATION") // Its replacement is newer than minSdk.
        val voiceCapable = context.getSystemService(TelephonyManager::class.java)?.isVoiceCapable == true
        val registered = if (voiceCapable) null else HelmTelecom.registered(context)
        val telecom = callsUseTelecom(voiceCapable, registered)
        HelmLog.i(HelmLog.UI, "calls go ${if (telecom) "through Telecom" else "direct"} (voice capable $voiceCapable, account $registered)")
        return if (telecom) TelecomCalls(context) else direct(context)
    }

    private fun direct(context: Context): DirectCalls {
        val main = Handler(Looper.getMainLooper())
        val calls = DirectCalls(
            ring = object : RingScreen {
                override fun show(sessionId: String, sessionName: String, reason: String) =
                    IncomingRing(context).show(sessionId, sessionName, reason)

                override fun dismiss() = IncomingRing.dismiss(context)
            },
            audio = TabletCallAudio(context),
            timer = { delayMs, fire ->
                val run = Runnable { fire() }
                main.postDelayed(run, delayMs)
                ({ main.removeCallbacks(run) })
            },
            hangUp = { VoiceCallService.hangUp(context) },
        )
        // For the process's lifetime, as the choice itself is.
        MainScope().launch {
            combine(HelmLink.state, HelmPairing.state) { link, pairing -> provenLink(link, pairing) == LinkState.Linked }
                .distinctUntilChanged()
                .collect(calls::onLink)
        }
        return calls
    }
}
