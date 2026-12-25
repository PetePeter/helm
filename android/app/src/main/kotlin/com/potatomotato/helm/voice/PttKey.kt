package com.potatomotato.helm.voice

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.content.ContextCompat
import com.potatomotato.helm.MainActivity
import com.potatomotato.helm.R
import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.notify.PttPrompt
import com.potatomotato.helm.ui.operator.KeyPress
import com.potatomotato.helm.ui.operator.OperatorKey

/**
 * The Motorola AI Key as a walkie-talkie. With the key's PTT option on, Motorola's
 * MyKey broadcasts [ACTION_DOWN] / [ACTION_UP] to anyone listening: hold to talk
 * into the session open on screen, let go to hear its replies.
 *
 * MyKey's broadcasts are implicit, which Android never delivers to a manifest
 * receiver, so [PttKeyReceiver] is registered for the PROCESS's lifetime (HelmApp),
 * not the link service's: Android can restart the process without the service.
 *
 * The broadcasts carry no sender permission, so any app can fake them. A fake
 * can only call the session the user has open (else the operator), a locked
 * phone only as [KeyPress.gate] allows, and the call opens with an audible cue.
 */
sealed interface PttKey {
    data class Start(val targetId: String) : PttKey
    data class Retarget(val targetId: String) : PttKey
    data class Hold(val held: Boolean) : PttKey
    /** Nothing to call yet (a cold process, or not linked): bring Helm forward so it can link. */
    data object Open : PttKey

    companion object {
        const val ACTION_DOWN = "android.intent.action.PTT.down"
        const val ACTION_UP = "android.intent.action.PTT.up"

        /** The session on screen, else the operator; published by HelmHome. */
        @Volatile
        var target: String? = null

        /** The session actually open on screen; null on the list. Only this retargets a live call. */
        @Volatile
        var openSession: String? = null

        /** The press's own opening of [MainActivity]; the target stays in process, the activity is exported. */
        const val EXTRA_TICKET = "com.potatomotato.helm.PTT_TICKET"

        /** The AI Key's state as its broadcasts tell it. Main thread only. */
        private val myKey = MyKeyPairDecoder()

        /** The AI Key's broadcasts, read by the one decoder [parked] asks too. */
        fun arrivals(context: Context, onMain: (() -> Unit) -> Unit) = PttKeyArrivals(
            now = SystemClock::elapsedRealtime,
            onMain = onMain,
            liveCall = { VoiceCallService.call.value != null },
            press = { press(context, it) },
            decoder = myKey,
        )

        /** The press that waits for Helm to come on screen. */
        val parked = ParkedPress(myKey)

        /** The key is down now. */
        @Volatile
        var held = false

        private val main by lazy { Handler(Looper.getMainLooper()) }

        /** For [MainActivity], on screen now: start the parked press's call, if it still counts. */
        fun takeParked(context: Context, ticket: String?): ParkedPress.Taken? {
            val taken = parked.take(ticket, SystemClock.elapsedRealtime())
            PttPrompt.dismiss(context)
            val target = taken?.targetId ?: return taken
            // Let go while Helm was coming forward, or perhaps so: the call opens muted.
            if (!taken.held) held = false
            VoiceCallService.start(context, target, talkKey = if (taken.held) TalkKey.Down else TalkKey.Up)
            return taken
        }

        fun decide(down: Boolean, liveCallTarget: String?, target: String?, openSession: String? = target): PttKey = when {
            // A release always goes through: it may land while the call is still being placed.
            !down -> Hold(false)
            // Only an opened session takes the call over; the list's operator fallback never does.
            liveCallTarget != null && openSession != null && liveCallTarget != openSession -> Retarget(openSession)
            liveCallTarget != null -> Hold(true)
            target == null -> Open
            else -> Start(target)
        }

        /** One press entry for MyKey broadcasts, the Red Key, and keyboard bindings. */
        fun press(context: Context, down: Boolean) {
            val action = decide(
                down = down,
                liveCallTarget = VoiceCallService.call.value?.targetId,
                target = target,
                openSession = openSession,
            )
            HelmLog.i(HelmLog.UI, "PTT key ${if (down) "down" else "up"}: $action")
            held = down
            if (!down) parked.release()
            when (action) {
                is Start -> bringForward(context, action.targetId)
                is Retarget -> {
                    VoiceCallService.retarget(context, action.targetId)
                    VoiceCallService.setPttKeyHeld(context, true)
                }
                Open -> bringForward(context, targetId = null)
                is Hold -> VoiceCallService.setPttKeyHeld(context, action.held)
            }
        }

        /** The operator key's lock rule: a phone just used may call over the lock screen. */
        private fun lockGate(context: Context): KeyPress.Open? {
            val press = KeyPress.gate(
                locked = context.getSystemService(KeyguardManager::class.java).isKeyguardLocked,
                inCall = false,
                now = SystemClock.elapsedRealtime(),
                callEndedAt = OperatorKey.callEndedAt,
                screenOffAt = OperatorKey.screenOffAt,
            )
            if (press !is KeyPress.Open) {
                HelmLog.i(HelmLog.UI, "PTT key ignored: locked too long, unlock first")
                PttKey.say(context, context.getString(R.string.ptt_unlock_first))
                return null
            }
            return press
        }

        /**
         * Android drops an activity start from the background without telling the
         * caller, so a press still parked a moment later was blocked: ask for a tap,
         * and take the start's ticket out of use ([ParkedPress]).
         */
        private fun bringForward(context: Context, targetId: String?) {
            val gate = lockGate(context) ?: return
            val app = context.applicationContext
            val ticket = parked.park(targetId, gate.overLockScreen, SystemClock.elapsedRealtime())
            app.startActivity(openIntent(app, ticket))
            main.postDelayed({
                val rowTicket = parked.renew(ticket) ?: return@postDelayed
                HelmLog.i(HelmLog.UI, "PTT key: Android kept Helm in the background, asking for a tap")
                if (!PttPrompt.show(app, rowTicket)) say(app, app.getString(R.string.ptt_open_helm))
            }, BLOCKED_AFTER_MS)
        }

        /** Opens Helm for the press that got [ticket]. */
        fun openIntent(context: Context, ticket: String): Intent =
            Intent(context, MainActivity::class.java)
                .putExtra(EXTRA_TICKET, ticket)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        /** An allowed start has Helm on screen by then, most of the time. */
        private const val BLOCKED_AFTER_MS = 600L

        /** One spoken line with no call to speak it in: on the media stream, then released. */
        fun say(context: Context, text: String) {
            var tts: TextToSpeech? = null
            tts = TextToSpeech(context.applicationContext) { status ->
                val engine = tts ?: return@TextToSpeech
                if (status != TextToSpeech.SUCCESS) return@TextToSpeech engine.shutdown()
                engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) = Unit
                    override fun onDone(utteranceId: String?) = engine.shutdown()
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) = engine.shutdown()
                })
                engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "ptt-unlock")
            }
        }
    }
}

/**
 * Rebuilds the physical key from MyKey's broadcasts. Since Android 17 MyKey fires a
 * down+up pair a few ms apart on press AND another on release, so hold arrives as two
 * pairs. Returns the physical state to forward (true = down), or null to swallow.
 * A classic hold (one down, one late up) still passes straight through.
 */
class MyKeyPairDecoder {
    private var downAt: Long? = null
    private var heldByPairs = false
    private var heldSince = 0L
    private var swallowUp = false

    /** The pair read as this press came so late that it may have been the release. */
    private var maybeRelease = false

    /** Down by a pair, which looks the same as a release: likely held, not surely. */
    val heldUnsurely: Boolean get() = heldByPairs

    /**
     * A call opened muted because the key was not surely held. If the last pair may
     * have been the release, take it as that: the next pair is then a press.
     */
    fun openedMuted() {
        if (maybeRelease) heldByPairs = false
    }

    fun onBroadcast(down: Boolean, now: Long, liveCall: Boolean): Boolean? {
        if (down) {
            // A release pair that never came: once no call is live for a while, start over.
            maybeRelease = heldByPairs && !liveCall && now - heldSince > STALE_MS
            if (maybeRelease) heldByPairs = false
            if (heldByPairs) {
                heldByPairs = false
                swallowUp = true
                return false
            }
            downAt = now
            return true
        }
        if (swallowUp) {
            swallowUp = false
            return null
        }
        val sinceDown = downAt?.let { now - it }
        if (sinceDown != null && sinceDown < PAIR_MS) {
            heldByPairs = true
            heldSince = now
            return null
        }
        // A lone late up is a release too (the key's usual release): the pair hold is over.
        heldByPairs = false
        return false
    }

    private companion object {
        const val PAIR_MS = 200L
        const val STALE_MS = 10_000L
    }
}

/**
 * From a broadcast's arrival to the key press. [MyKeyPairDecoder] tells a pair by
 * the few ms between its broadcasts, so [now] is read on arrival, before [onMain]:
 * the main thread is busy opening Helm just then. Timed there, a pair's up came
 * 220 ms after its down and counted as the release; the real release then counted
 * as a new press, which opened the mic after the key was let go.
 */
class PttKeyArrivals(
    private val now: () -> Long,
    private val onMain: (() -> Unit) -> Unit,
    private val liveCall: () -> Boolean,
    private val press: (down: Boolean) -> Unit,
    private val decoder: MyKeyPairDecoder = MyKeyPairDecoder(),
) {
    fun onBroadcast(down: Boolean) {
        val arrivedAt = now()
        onMain { decoder.onBroadcast(down, arrivedAt, liveCall())?.let(press) }
    }
}

/**
 * The key's broadcasts, heard for as long as the process lives, on a thread of
 * their own so that a busy main thread cannot delay their arrival time.
 */
class PttKeyReceiver private constructor(private val arrivals: PttKeyArrivals) : BroadcastReceiver() {
    companion object {
        fun listen(context: Context) {
            val filter = IntentFilter().apply {
                addAction(PttKey.ACTION_DOWN)
                addAction(PttKey.ACTION_UP)
            }
            val main = Handler(Looper.getMainLooper())
            val arrivals = PttKey.arrivals(context, onMain = { main.post(it) })
            val thread = HandlerThread("ptt-key").apply { start() }
            ContextCompat.registerReceiver(
                context,
                PttKeyReceiver(arrivals),
                filter,
                null,
                Handler(thread.looper),
                ContextCompat.RECEIVER_EXPORTED,
            )
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            PttKey.ACTION_DOWN -> arrivals.onBroadcast(down = true)
            PttKey.ACTION_UP -> arrivals.onBroadcast(down = false)
        }
    }
}
