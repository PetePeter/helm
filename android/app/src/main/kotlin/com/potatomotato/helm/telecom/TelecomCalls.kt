package com.potatomotato.helm.telecom

import android.content.Context
import com.potatomotato.helm.voice.AudioRoute
import com.potatomotato.helm.voice.CallRefusal

/** [HelmTelecom] as this device's [CallSystem]: every phone, car and headset case. */
class TelecomCalls(private val context: Context) : CallSystem {
    override var onAudioState by HelmTelecom::onAudioState
    override var onRouteState by HelmTelecom::onRouteState

    override fun offer(sessionId: String, sessionName: String, reason: String, refused: () -> Unit) =
        HelmTelecom.offer(context, sessionId, sessionName, reason, refused)

    override fun place(sessionId: String, sessionName: String, answer: (created: Boolean) -> Unit) =
        HelmTelecom.place(context, sessionId, sessionName, answer)

    /** Telecom took the call when it rang, and arbitrates it from there. */
    override fun active(): CallRefusal? {
        HelmTelecom.active()
        return null
    }

    override fun setAudioRoute(route: AudioRoute) = HelmTelecom.setAudioRoute(route)

    override fun publishAudioRoute() = HelmTelecom.publishAudioRoute()

    override fun reject() = HelmTelecom.reject()

    override fun end() = HelmTelecom.end()
}
