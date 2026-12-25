package com.potatomotato.helm.telecom

import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.notify.IncomingRing
import com.potatomotato.helm.voice.AudioRoute
import com.potatomotato.helm.voice.CallRefusal
import com.potatomotato.helm.voice.TurnTimer
import com.potatomotato.helm.voice.pickAudioRoute

/** The incoming-call screen of a ring. */
interface RingScreen {
    fun show(sessionId: String, sessionName: String, reason: String)
    fun dismiss()
}

/** The device's call audio, as a call without Telecom needs it. */
interface CallAudio {
    /** Some call, not ours, holds the device's audio. Only meaningful while we hold none. */
    val otherCall: Boolean

    /** Take the call focus. [onLost]: another app took it for good. [onDevices]: headsets came or went. */
    fun acquire(onLost: () -> Unit, onDevices: () -> Unit): Boolean

    /** Give back the focus and the route. Idempotent. */
    fun release()

    fun available(): Set<AudioRoute>

    /** Where the audio really is, or null when unknown. */
    fun current(): AudioRoute?

    fun request(route: AudioRoute)
}

/**
 * Helm's call on a device without phone hardware, where Telecom takes no
 * account of ours (docs/voice-operator.md). Holds what Telecom otherwise does:
 * one call at a time, the ring and its timeout, audio focus and the route.
 *
 * What is lost: headset and car buttons, which reach calls through Telecom.
 *
 * Synchronized because rings arrive on the link's thread, the rest on the main one.
 */
class DirectCalls(
    private val ring: RingScreen,
    private val audio: CallAudio,
    private val timer: TurnTimer,
    /** End the call service's call: ours is over for a reason it cannot see. */
    private val hangUp: () -> Unit,
) : CallSystem {
    private enum class Phase { None, Ringing, Live }

    private var phase = Phase.None
    private var linked = true
    private var routes: Set<AudioRoute> = emptySet()

    /**
     * The last route asked for. Bluetooth takes a while to be confirmed, and
     * every report makes the service ask again: the same wish is passed on once.
     */
    private var asked: AudioRoute? = null
    private var cancelRingTimeout: (() -> Unit)? = null
    private var cancelLinkTimeout: (() -> Unit)? = null

    @Volatile
    override var onAudioState: (() -> Unit)? = null

    @Volatile
    override var onRouteState: ((AudioRoute?, Set<AudioRoute>) -> Unit)? = null

    @Synchronized
    override fun offer(sessionId: String, sessionName: String, reason: String, refused: () -> Unit): Boolean {
        if (phase != Phase.None || audio.otherCall) return false
        phase = Phase.Ringing
        cancelRingTimeout = timer.arm(IncomingRing.RING_TIMEOUT_MS, ::stopRinging)
        ring.show(sessionId, sessionName, reason)
        HelmLog.i(HelmLog.UI, "direct call: ringing")
        return true
    }

    @Synchronized
    override fun place(sessionId: String, sessionName: String, answer: (created: Boolean) -> Unit): CallRefusal? {
        if (phase != Phase.None || audio.otherCall) return CallRefusal.Busy
        if (!takeAudio()) return CallRefusal.Unavailable
        goLive()
        answer(true)
        return null
    }

    @Synchronized
    override fun active(): CallRefusal? {
        if (phase == Phase.Live) return null
        if (!takeAudio()) {
            stopRinging()
            return CallRefusal.Unavailable
        }
        goLive()
        return null
    }

    private fun takeAudio(): Boolean {
        val taken = audio.acquire(onLost = { lost("another app took the audio") }, onDevices = ::devicesChanged)
        if (!taken) HelmLog.w(HelmLog.UI, "direct call: audio focus refused")
        return taken
    }

    private fun goLive() {
        cancelRingTimeout?.invoke()
        cancelRingTimeout = null
        phase = Phase.Live
        HelmLog.i(HelmLog.UI, "direct call: live, without Telecom")
        watchLink()
    }

    /** Also the first route: asked for once the service has set the call's audio mode. */
    @Synchronized
    override fun publishAudioRoute() = devicesChanged()

    @Synchronized
    private fun devicesChanged() {
        if (phase != Phase.Live) return
        val now = audio.available()
        // A headset that was just connected is where the user wants the call.
        val added = (now - routes).isNotEmpty()
        val current = audio.current()
        val wanted = pickAudioRoute(current.takeUnless { added }, now)
        routes = now
        if (wanted != current && (added || wanted != asked)) request(wanted)
        reportRoute()
    }

    @Synchronized
    override fun setAudioRoute(route: AudioRoute) {
        if (phase != Phase.Live || route !in routes || route == asked) return
        request(route)
        reportRoute()
    }

    private fun request(route: AudioRoute) {
        asked = route
        audio.request(route)
    }

    private fun reportRoute() {
        val current = audio.current()
        HelmLog.i(HelmLog.UI, "direct call: audio route is ${current ?: "unknown"}")
        onRouteState?.invoke(current, routes)
    }

    /** Whether Helm on the PC can be reached. A short drop is not the end of a call. */
    @Synchronized
    fun onLink(up: Boolean) {
        linked = up
        watchLink()
    }

    private fun watchLink() {
        if (linked || phase != Phase.Live) {
            cancelLinkTimeout?.invoke()
            cancelLinkTimeout = null
        } else if (cancelLinkTimeout == null) {
            cancelLinkTimeout = timer.arm(LINK_LOST_MS) { lost("the link stayed down") }
        }
    }

    @Synchronized
    private fun lost(why: String) {
        if (phase != Phase.Live) return
        HelmLog.i(HelmLog.UI, "direct call ended: $why")
        hangUp()
        end()
    }

    @Synchronized
    private fun stopRinging() {
        if (phase != Phase.Ringing) return
        phase = Phase.None
        cancelRingTimeout?.invoke()
        cancelRingTimeout = null
        ring.dismiss()
    }

    override fun reject() = stopRinging()

    /** Ends a live call only: a refused second call must not silence the ring that refused it. */
    @Synchronized
    override fun end() {
        if (phase != Phase.Live) return
        phase = Phase.None
        watchLink()
        routes = emptySet()
        asked = null
        audio.release()
        HelmLog.i(HelmLog.UI, "direct call: over, audio focus released")
    }

    internal companion object {
        /** Down this long, the call has nobody at the other end. */
        const val LINK_LOST_MS = 30_000L
    }
}
