package com.potatomotato.helm.telecom

import com.potatomotato.helm.voice.AudioRoute
import com.potatomotato.helm.voice.CallRefusal

/**
 * What holds Helm's one call on this device: Android Telecom ([TelecomCalls]),
 * or, on a device Telecom does not serve, Helm itself ([DirectCalls]).
 * [HelmCalls] picks one per process; callers never ask which.
 */
interface CallSystem {
    /** The live call's audio state changed (mute, route) outside Helm. */
    var onAudioState: (() -> Unit)?

    /** The confirmed route of the live call, and the routes it could take. */
    var onRouteState: ((AudioRoute?, Set<AudioRoute>) -> Unit)?

    /** Ring for an incoming call. False: it does not ring. [refused]: taken, then not created. */
    fun offer(sessionId: String, sessionName: String, reason: String, refused: () -> Unit): Boolean

    /** Register a call the user starts: a refusal now, or null and [answer] once. */
    fun place(sessionId: String, sessionName: String, answer: (created: Boolean) -> Unit): CallRefusal?

    /** The call is up. For a ring: it was answered. A refusal: it could not be taken, and is over. */
    fun active(): CallRefusal?

    fun setAudioRoute(route: AudioRoute)

    /** Report the route again, for a service that has just joined the call. */
    fun publishAudioRoute()

    /** The ring was declined. */
    fun reject()

    /** The call is over on our side. Idempotent. */
    fun end()
}

/**
 * The user answered a ring. Without the microphone ([canTalk]) no call service
 * will ever start, so nothing else would end the call: left up, it made every
 * later call "Another call is in progress". [refused]: the call could not be
 * taken after all; nothing starts.
 */
fun CallSystem.answerRing(canTalk: Boolean, refused: (CallRefusal) -> Unit, start: () -> Unit) {
    val refusal = active()
    when {
        refusal != null -> refused(refusal)
        canTalk -> start()
        else -> end()
    }
}
