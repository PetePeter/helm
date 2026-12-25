package com.potatomotato.helm.voice

import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.wire.MobileCallInterruption
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * "Call Helm", as a state machine with no Android in it.
 *
 * The microphone and the voice are ports ([CallMic], [TtsEngine]) so the
 * orderings that break a hands-free call run in a JVM test. Every method and
 * callback must arrive on ONE thread — the main thread in the app.
 *
 * It behaves like a phone call, not a walkie-talkie:
 * - the mic opens once and stays open; a pause is not "send": finals are
 *   stitched into one turn ([TurnStitcher]) that is sent, once, after
 *   [TURN_HOLD_MS] of quiet past the last final. Speech resumed sooner joins it;
 * - a reply that arrives while the user is mid-turn waits until the turn is sent;
 * - silence is never sent: an empty or whitespace final is dropped;
 * - Helm speaks with the mic still open, so the user can talk over it: a
 *   partial of [BARGE_IN_WORDS]+ words while speaking stops Helm, drops what was
 *   queued, and what the user says is sent. Fewer words while speaking is taken
 *   as residual echo of Helm's own voice and ignored;
 * - muted is the phone's own microphone mute ([MicSwitch]), so the car and the
 *   Mute button agree; nothing is sent while muted and a muted user never
 *   interrupts;
 * - it is always a system call too ([CallLine]): one the system refuses never
 *   starts, and the two end together.
 */
class CallController(
    private val mic: CallMic,
    private val tts: TtsEngine,
    /** Hand the words to the target. False when the link could not carry them. */
    private val send: (String, MobileCallInterruption?) -> Boolean,
    /** What is said aloud when a send fails. A resource string in the app. */
    private val sendFailedLine: String,
    private val line: CallLine,
    private val micSwitch: MicSwitch,
    /** Closes a turn once the user has been quiet long enough. */
    private val turnTimer: TurnTimer,
    private val now: () -> Long = System::currentTimeMillis,
) : CallMic.Listener {
    private val _state = MutableStateFlow(CallState())
    val state: StateFlow<CallState> = _state.asStateFlow()

    private val queue = ArrayDeque<String>()

    private val turn = TurnStitcher()

    /** Cancels the armed turn close; null while none is armed. */
    private var cancelTurnClose: (() -> Unit)? = null

    /** Cancels the push-to-talk release tail; null while the key is not just released. */
    private var cancelPttTail: (() -> Unit)? = null

    /** Held until the user's barge-in final is carried as one call record. */
    private var pendingInterruption: MobileCallInterruption? = null

    /** Bumped per utterance and per interruption, so a stale onDone resumes nothing. */
    private var utterance = 0

    /** Asked the system for the call; its answer has not come yet. */
    private var placing = false

    /** Started by the talk key: opens on the key, not the switch. */
    private var startedByKey = false

    /** The talk key's state while the call is still being placed. */
    private var heldWhilePlacing = false

    /** Heard but not yet finalised: what a talk-key release sends rather than drops. */
    private var unsent = ""

    /** Finals heard while the talk key is down: a pause is not "send", the release is. */
    private val held = mutableListOf<String>()

    /** The switch as the call found it, to hand back; null while the call is not up. */
    private var micWasMuted: Boolean? = null

    private val phase get() = _state.value.phase
    private val live get() = phase != CallPhase.Idle && phase != CallPhase.Ended

    /**
     * [opening]: an answered ring speaks first (RingGreeting) so picking up is
     * never met with silence; the mic is already open, so the user can answer
     * over it. The ring already is a system call, so it opens at once.
     *
     * A call the user started asks the system first and opens, listening, only
     * when it is taken.
     *
     * [talkKey]: a walkie-talkie call, its mic open only while the talk key is
     * held — including a press that began before the call connected. Where the key
     * is must be known here: some lines answer inside [CallLine.place].
     */
    fun start(opening: String? = null, talkKey: TalkKey? = null) {
        if (phase != CallPhase.Idle || placing) return
        startedByKey = talkKey != null
        heldWhilePlacing = talkKey == TalkKey.Down
        if (opening != null) {
            open(opening)
            return
        }
        placing = true
        line.place(::onLineAnswer)?.let { end(refused = it) }
    }

    private fun onLineAnswer(ready: Boolean) {
        if (!placing) return
        if (ready) open(opening = null) else end(refused = CallRefusal.Unavailable)
    }

    private fun open(opening: String?) {
        placing = false
        micWasMuted = micSwitch.muted
        val ptt = startedByKey
        val held = ptt && heldWhilePlacing
        val muted = if (ptt) !held else micSwitch.muted
        micSwitch.muted = muted
        _state.value = _state.value.copy(
            phase = CallPhase.Listening,
            muted = muted,
            pttHeld = held,
            micMode = if (ptt) MicMode.PushToTalk else if (muted) MicMode.Muted else MicMode.Open,
        )
        line.active()
        mic.start(this)
        opening?.takeIf { it.isNotBlank() }?.let(::say)
    }

    /** The Mute button. */
    fun setMuted(muted: Boolean) {
        if (!live) return
        setMicMode(if (muted) MicMode.Muted else MicMode.Open)
    }

    /** Select open, muted, or key-held microphone operation. */
    fun setMicMode(mode: MicMode) {
        if (!live) return
        val muted = mode != MicMode.Open
        // What was said before muting was meant to be heard.
        if (muted) closeTurn()
        flushPttTail()
        held.clear()
        _state.value = _state.value.copy(micMode = mode, pttHeld = false, muted = muted, heard = "")
        micSwitch.muted = muted
    }

    /** The Red Key opens the mic only for the duration of a press in PTT mode. */
    fun setPttKeyHeld(held: Boolean) {
        if (placing) heldWhilePlacing = held
        if (!live || _state.value.micMode != MicMode.PushToTalk || _state.value.pttHeld == held) return
        if (!held) {
            // People let go on their last syllable: keep listening briefly so it
            // reaches the recogniser, then send.
            _state.value = _state.value.copy(pttHeld = false)
            cancelPttTail = turnTimer.arm(PTT_TAIL_MS, ::endPttTail)
            return
        }
        // Pressed again inside the tail: still the same message.
        cancelPttTail?.invoke()
        cancelPttTail = null
        // Pressing to talk is "stop, my turn": Helm stops reading, as a barge-in does.
        if (phase == CallPhase.Speaking) pendingInterruption = interrupt()
        _state.value = _state.value.copy(pttHeld = true, muted = false, heard = "")
        micSwitch.muted = false
    }

    /** Send a released-but-still-listening turn now, e.g. before the call changes target. */
    fun flushPttTail() {
        if (cancelPttTail != null) endPttTail()
    }

    /** The release is the send: what was held, plus what the recogniser has not finalised yet. */
    private fun endPttTail() {
        cancelPttTail?.invoke()
        cancelPttTail = null
        if (!live) return
        val words = (held + unsent).joinToString(" ") { it.trim() }.trim()
        held.clear()
        unsent = ""
        _state.value = _state.value.copy(muted = true, heard = "")
        micSwitch.muted = true
        if (words.isNotEmpty()) deliver(words)
    }

    /** The switch may have been flipped elsewhere (the car, the system call UI): follow it. */
    fun syncMute() {
        if (!live) return
        val state = _state.value
        // System call controls may also touch AudioManager's mute bit. PTT's
        // release state remains authoritative so only the Red Key can open it.
        val muted = if (state.micMode == MicMode.PushToTalk) {
            !state.pttHeld && cancelPttTail == null
        } else {
            micSwitch.muted
        }
        if (micSwitch.muted != muted) micSwitch.muted = muted
        val mode = if (state.micMode == MicMode.PushToTalk) {
            state.micMode
        } else if (muted) {
            MicMode.Muted
        } else {
            MicMode.Open
        }
        if (muted != state.muted || mode != state.micMode) {
            _state.value = state.copy(muted = muted, micMode = mode, heard = "")
        }
    }

    fun hangUp() {
        // Hanging up mid-tail still sends what was said before the release.
        flushPttTail()
        end()
    }

    private fun end(error: SpeechError? = null, refused: CallRefusal? = null) {
        if (phase == CallPhase.Ended) return
        placing = false
        queue.clear()
        held.clear()
        unsent = ""
        cancelTurnClose?.invoke()
        cancelTurnClose = null
        cancelPttTail?.invoke()
        cancelPttTail = null
        turn.clear()
        pendingInterruption = null
        utterance++
        tts.release()
        mic.release()
        // Never leave the phone's microphone muted behind a call that is over.
        micWasMuted?.let { micSwitch.muted = it }
        micWasMuted = null
        line.end()
        _state.value = _state.value.copy(phase = CallPhase.Ended, heard = "", error = error, refused = refused)
    }

    /** A new line from the target. Spoken now, or queued behind what is being said. */
    fun onReply(text: String) = say(text)

    /** A send the link carried was later refused or lost. */
    fun onSendFailed() = say(sendFailedLine)

    override fun onPartial(text: String) {
        if (!live || _state.value.muted) return
        if (phase == CallPhase.Speaking) {
            if (wordCount(text) < BARGE_IN_WORDS) return
            pendingInterruption = interrupt()
        }
        unsent = text
        if (text.isNotBlank()) {
            // Still talking: the turn stays open until the next quiet.
            cancelTurnClose?.invoke()
            cancelTurnClose = null
            turn.speech(now())
        }
        _state.value = _state.value.copy(heard = text)
    }

    override fun onFinal(text: String) {
        unsent = ""
        if (!live) {
            pendingInterruption = null
            return
        }
        val words = text.trim()
        if (_state.value.muted || words.isEmpty()) {
            if (!turn.pending) pendingInterruption = null
            return
        }
        if (_state.value.micMode == MicMode.PushToTalk) {
            held += words
            return
        }
        if (phase == CallPhase.Speaking) {
            if (wordCount(words) < BARGE_IN_WORDS) return
            pendingInterruption = interrupt()
        }
        turn.add(words, now())
        cancelTurnClose?.invoke()
        cancelTurnClose = turnTimer.arm(TURN_HOLD_MS, ::closeTurn)
    }

    /** The user went quiet: send the stitched turn, then say what waited for it. */
    private fun closeTurn() {
        cancelTurnClose?.invoke()
        cancelTurnClose = null
        if (!live || !turn.pending) return
        deliver(turn.take())
        if (phase == CallPhase.Listening && queue.isNotEmpty()) speakNext()
    }

    private fun deliver(words: String) {
        _state.value = _state.value.copy(phase = CallPhase.Sending, heard = words)
        val interruption = pendingInterruption
        pendingInterruption = null
        val carried = send(words, interruption)
        // A reply can already have started speaking during the send.
        if (phase == CallPhase.Sending) _state.value = _state.value.copy(phase = CallPhase.Listening)
        if (!carried) onSendFailed()
    }

    override fun onFailed(reason: String) {
        if (!live) return
        HelmLog.w(HelmLog.UI, "call microphone failed: $reason")
        end(error = SpeechError.Audio)
    }

    /** The user talked over Helm: capture progress and queued lines, then stop and listen. */
    private fun interrupt(): MobileCallInterruption {
        HelmLog.d(HelmLog.UI) { "call barge-in; ${queue.size} queued line(s) dropped" }
        val interruption = MobileCallInterruption(
            text = _state.value.spoken,
            characterOffset = tts.lastStartedCharacterOffset,
            queuedReplies = queue.toList(),
        )
        queue.clear()
        utterance++
        tts.stop()
        _state.value = _state.value.copy(phase = CallPhase.Listening)
        return interruption
    }

    /** Speak now, or queue behind what is being said. */
    private fun say(text: String) {
        if (!live || text.isBlank()) return
        queue.addLast(text)
        if (phase != CallPhase.Speaking && !userMidTurn) speakNext()
    }

    private fun speakNext() {
        val next = queue.removeFirstOrNull()
        if (next == null) {
            _state.value = _state.value.copy(phase = CallPhase.Listening)
            return
        }
        _state.value = _state.value.copy(phase = CallPhase.Speaking, spoken = next)
        val mine = ++utterance
        tts.speak(next) { if (mine == utterance && phase == CallPhase.Speaking) speakNext() }
    }

    /** Speaking, or quiet for less than the turn hold: not the moment to talk. */
    private val userMidTurn get() = turn.pending || (unsent.isNotBlank() && !_state.value.muted)

    private fun wordCount(text: String): Int = text.trim().split(WHITESPACE).count { it.isNotEmpty() }

    private companion object {
        /** Words heard while Helm speaks before it counts as the user, not echo. */
        const val BARGE_IN_WORDS = 2

        /**
         * Quiet after a final before the turn is sent. Vosk already waited out
         * its own endpoint (~0.5s), so the user's total pause is ~1.5s.
         */
        const val TURN_HOLD_MS = 1_000L

        /** How long the mic stays open after the talk key is released. */
        const val PTT_TAIL_MS = 700L
        val WHITESPACE = Regex("\\s+")
    }
}

/** Runs [fire] after [delayMs] on the controller's thread; returns its cancel. */
fun interface TurnTimer {
    fun arm(delayMs: Long, fire: () -> Unit): () -> Unit
}

enum class CallPhase { Idle, Listening, Sending, Speaking, Ended }

/** Everything the call screen and notification draw. */
data class CallState(
    val phase: CallPhase = CallPhase.Idle,
    val muted: Boolean = false,
    val micMode: MicMode = MicMode.Open,
    val pttHeld: Boolean = false,
    /** The user's current utterance, as heard so far. */
    val heard: String = "",
    /** The last line Helm spoke. */
    val spoken: String = "",
    /** Why the call ended on its own, when it did. */
    val error: SpeechError? = null,
    /** Why the call never started, when the system would not take it. */
    val refused: CallRefusal? = null,
) {
    /** Nobody can be talking and Helm is not: the state the idle hang-up times. An open mic never is. */
    val idle: Boolean get() = phase == CallPhase.Listening && muted
}

enum class MicMode { Open, Muted, PushToTalk }

/** The talk key, as a call it starts finds it. */
enum class TalkKey { Down, Up }
