package com.potatomotato.helm.telecom

import com.potatomotato.helm.voice.AudioRoute
import com.potatomotato.helm.voice.CallController
import com.potatomotato.helm.voice.CallLine
import com.potatomotato.helm.voice.CallPhase
import com.potatomotato.helm.voice.CallRefusal
import com.potatomotato.helm.voice.FakeCallMic
import com.potatomotato.helm.voice.FakeMicSwitch
import com.potatomotato.helm.voice.FakeTtsEngine
import com.potatomotato.helm.voice.FakeTurnTimer
import com.potatomotato.helm.voice.MicMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A call on a tablet without phone hardware, with the real call controller on top. */
class DirectCallsTest {
    private class FakeAudio : CallAudio {
        override var otherCall = false
        var grantsFocus = true
        var held = false
        var devices = setOf(AudioRoute.Speaker)
        var route: AudioRoute? = null

        /** False: a requested route is confirmed only later, as Bluetooth is. */
        var confirmsAtOnce = true
        val requests = mutableListOf<AudioRoute>()
        lateinit var onLost: () -> Unit
        lateinit var onDevices: () -> Unit

        override fun acquire(onLost: () -> Unit, onDevices: () -> Unit): Boolean {
            this.onLost = onLost
            this.onDevices = onDevices
            held = grantsFocus
            return grantsFocus
        }

        override fun release() {
            held = false
            route = null
        }

        override fun available() = devices
        override fun current() = route
        override fun request(route: AudioRoute) {
            requests += route
            if (confirmsAtOnce) this.route = route
        }
    }

    private class FakeRing : RingScreen {
        var showing: String? = null
        override fun show(sessionId: String, sessionName: String, reason: String) {
            showing = sessionId
        }

        override fun dismiss() {
            showing = null
        }
    }

    private val audio = FakeAudio()
    private val ring = FakeRing()
    private val timer = FakeTurnTimer(immediate = false)
    private val mic = FakeCallMic()
    private val micSwitch = FakeMicSwitch()
    private lateinit var controller: CallController
    private val calls: DirectCalls = DirectCalls(ring, audio, timer, hangUp = { controller.hangUp() })

    init {
        controller = newController()
    }

    /** As VoiceCallService wires it. */
    private fun newController() = CallController(
        mic = mic,
        tts = FakeTtsEngine(),
        send = { _, _ -> true },
        sendFailedLine = "",
        line = object : CallLine {
            override fun place(answer: (Boolean) -> Unit) = calls.place("s1", "One", answer)
            override fun active() {
                calls.active()
            }

            override fun end() = calls.end()
        },
        micSwitch = micSwitch,
        turnTimer = FakeTurnTimer(),
    )

    private fun ringIn(id: String = "s1") = calls.offer(id, "One", "news") { }

    private var refusedAnswer: CallRefusal? = null

    private fun answer() = calls.answerRing(canTalk = true, refused = { refusedAnswer = it }) { controller.start(opening = "Hi") }

    private fun assertOver() {
        assertEquals(CallPhase.Ended, controller.state.value.phase)
        assertFalse(mic.open)
        assertFalse(audio.held)
        assertFalse(micSwitch.muted)
    }

    @Test
    fun `a call starts, mutes and hangs up, and the next one can start`() {
        controller.start()
        assertEquals(CallPhase.Listening, controller.state.value.phase)
        assertTrue(mic.open && audio.held)

        controller.setMuted(true)
        assertTrue(micSwitch.muted)
        controller.hangUp()
        assertOver()

        controller = newController()
        controller.start()
        assertEquals(CallPhase.Listening, controller.state.value.phase)
    }

    @Test
    fun `a talk key call opens the mic only while the key is held`() {
        controller.start(micMode = MicMode.PushToTalk)
        assertTrue(micSwitch.muted)
        controller.setPttKeyHeld(true)
        assertFalse(micSwitch.muted)
    }

    @Test
    fun `a ring can be answered, and its timeout does not cut the call`() {
        assertTrue(ringIn())
        assertEquals("s1", ring.showing)
        answer()
        timer.elapse()

        assertEquals(CallPhase.Speaking, controller.state.value.phase)
        assertTrue(mic.open && audio.held)
        controller.hangUp()
        assertOver()
    }

    @Test
    fun `a declined or missed ring takes no audio and leaves room for the next`() {
        ringIn()
        calls.reject()
        assertNull(ring.showing)

        assertTrue(ringIn())
        timer.elapse()
        assertNull(ring.showing)
        assertFalse(audio.held)
        assertTrue(ringIn())
    }

    @Test
    fun `a ring answered without the microphone leaves no call behind`() {
        ringIn()
        calls.answerRing(canTalk = false, refused = { error("not refused") }) { error("no call may start") }

        assertFalse(audio.held)
        assertNull(calls.place("s1", "One") { })
    }

    @Test
    fun `an answer without the audio starts nothing, says why and leaves room for the next`() {
        ringIn()
        audio.grantsFocus = false
        answer()

        assertEquals(CallRefusal.Unavailable, refusedAnswer)
        assertNull(ring.showing)
        assertFalse(mic.open || audio.held)
        assertTrue(audio.requests.isEmpty())

        audio.grantsFocus = true
        assertTrue(ringIn())
    }

    @Test
    fun `one call at a time, and a refused second one leaves the first alone`() {
        controller.start()
        assertFalse(ringIn("s2"))
        assertEquals(CallRefusal.Busy, calls.place("s2", "Two") { error("must not start") })
        assertTrue(mic.open && audio.held)
    }

    @Test
    fun `calling out while Helm rings is busy and does not silence the ring`() {
        ringIn()
        controller.start()

        assertEquals(CallRefusal.Busy, controller.state.value.refused)
        assertEquals("s1", ring.showing)
    }

    @Test
    fun `another app's call is busy, a refused focus is not`() {
        audio.otherCall = true
        assertFalse(ringIn())
        controller.start()
        assertEquals(CallRefusal.Busy, controller.state.value.refused)

        audio.otherCall = false
        audio.grantsFocus = false
        controller = newController()
        controller.start()
        assertEquals(CallRefusal.Unavailable, controller.state.value.refused)
        assertFalse(mic.open)
    }

    @Test
    fun `a failed microphone gives everything back`() {
        controller.start()
        mic.fail("no recorder")
        assertOver()
    }

    @Test
    fun `losing the audio for good ends the call`() {
        controller.start()
        controller.setMuted(true)
        audio.onLost()
        assertOver()
    }

    @Test
    fun `a link that stays down ends the call, a short drop does not`() {
        controller.start()
        calls.onLink(false)
        calls.onLink(true)
        timer.elapse()
        assertEquals(CallPhase.Listening, controller.state.value.phase)

        calls.onLink(false)
        assertEquals(DirectCalls.LINK_LOST_MS, timer.lastDelayMs)
        timer.elapse()
        assertOver()
    }

    @Test
    fun `a call started with the link already down ends too`() {
        calls.onLink(false)
        controller.start()
        timer.elapse()
        assertOver()
    }

    @Test
    fun `the call is on the speaker, follows a headset in, and comes back`() {
        controller.start()
        calls.publishAudioRoute()
        assertEquals(AudioRoute.Speaker, audio.route)

        audio.devices = setOf(AudioRoute.Speaker, AudioRoute.WiredHeadset)
        audio.onDevices()
        assertEquals(AudioRoute.WiredHeadset, audio.route)

        audio.devices = setOf(AudioRoute.Speaker)
        audio.onDevices()
        assertEquals(AudioRoute.Speaker, audio.route)
    }

    @Test
    fun `a slow headset is asked for once, and shown only when it is really on`() {
        audio.devices = setOf(AudioRoute.Speaker, AudioRoute.Bluetooth)
        audio.confirmsAtOnce = false
        var shown: AudioRoute? = null
        // The service asks again for the user's pick on every report.
        calls.onRouteState = { current, _ ->
            shown = current
            if (current != AudioRoute.Bluetooth) calls.setAudioRoute(AudioRoute.Bluetooth)
        }
        controller.start()
        calls.publishAudioRoute()
        audio.onDevices()
        assertNull(shown)

        audio.route = AudioRoute.Bluetooth
        audio.onDevices()
        assertEquals(AudioRoute.Bluetooth, shown)
        assertEquals(listOf(AudioRoute.Bluetooth), audio.requests)
    }
}
