package com.potatomotato.helm.link

import com.potatomotato.helm.data.BroadcastAttempt
import com.potatomotato.helm.data.BroadcastPhase
import com.potatomotato.helm.data.BroadcastRepository
import com.potatomotato.helm.data.BroadcastStore
import com.potatomotato.helm.data.MemoryBroadcastStore
import com.potatomotato.helm.log.HelmLog
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * The user's notice to all root sessions, over the gate's two reserved methods (docs/broadcast.md).
 *
 * Taps, answers, timers and link changes come from different threads, and a send is only safe when
 * nothing moved since it was decided. So each of them is one task on [queue], which never blocks;
 * the disk has its own lane, [disk], and hands back to [queue] when it is done.
 */
class BroadcastClient internal constructor(
    private val core: HelmClient,
    private val queue: Executor,
    private val disk: Executor,
    /** Must not follow the wall clock, and must count time asleep. */
    private val monotonicNow: () -> Long,
    val state: BroadcastRepository = BroadcastRepository(),
) {
    /**
     * One time-limited try at sending. A retry repeats the request id, so the id alone cannot tell
     * a leftover timer or answer of the last try from this one's.
     */
    private class Submission(val attempt: BroadcastAttempt, val deadline: Long)

    private var submission: Submission? = null

    private var store: BroadcastStore = MemoryBroadcastStore()

    /** The disk may hold a notice. Stays true until a clear has succeeded, so a failed one is tried again. */
    private var stored = false

    /** Counts the notices handed to the disk, so the end of an older clear says nothing about a newer one. */
    private var writes = 0

    /** What the disk is known to hold. A retry of it needs no second write, so a full disk cannot block it. */
    private var onDisk: BroadcastAttempt? = null

    /** Called once, before any other use: the store needs a Context, and this client predates one. */
    fun useStore(store: BroadcastStore) {
        this.store = store
        val open = store.load() ?: return
        stored = true
        onDisk = open
        state.restore(open)
    }

    /** Also how the phone learns whether it may send at all; the desktop can change that at any time. */
    fun refreshPreview() = queue.execute(::askPreview)

    fun edit(text: String) = queue.execute { state.edit(text) }

    fun drop() = queue.execute {
        state.drop()
        forgetIfSettled()
    }

    internal fun onLinkLost() = queue.execute(state::linkLost)

    /** Send the notice, or repeat the one whose answer is missing. */
    fun submit() {
        val deadline = monotonicNow() + SUBMIT_LIMIT_MS
        queue.execute {
            val attempt = state.begin(core.linkedDesktop()) { UUID.randomUUID().toString() } ?: return@execute
            val current = Submission(attempt, deadline)
            submission = current
            // Its own clock: a call's deadline is an idle one, which other traffic keeps pushing back.
            core.scheduler.schedule(SUBMIT_LIMIT_MS) { queue.execute { expire(current) } }
            if (onDisk == attempt) return@execute ask(current)
            stored = true
            writes++
            // On disk before it is on the wire: a kill from here on must not lose the id.
            disk.execute {
                val saved = save(attempt)
                queue.execute { if (saved) onStored(current) else onStoreFailed(current) }
            }
        }
    }

    private fun save(attempt: BroadcastAttempt?): Boolean {
        val saved = try {
            store.save(attempt)
        } catch (e: Exception) {
            HelmLog.w(HelmLog.CLIENT, "the broadcast store threw: ${e.message}")
            false
        }
        if (!saved) HelmLog.w(HelmLog.CLIENT, "the open broadcast could not be ${if (attempt == null) "cleared" else "stored"}")
        return saved
    }

    private fun onStored(current: Submission) {
        // Not when it was dropped meanwhile: then clearing it is already on its way.
        if (submission === current && state.unsettled) onDisk = current.attempt
        ask(current)
    }

    /** Nothing goes out: a killed app would lose the id, and the user would send a second copy. */
    private fun onStoreFailed(current: Submission) {
        if (isOpen(current)) state.notSent(current.attempt.requestId, NOT_STORED)
        forgetIfSettled()
    }

    private fun askPreview() {
        core.call(METHOD_PREVIEW, emptyMap()) { outcome ->
            queue.execute {
                when (outcome) {
                    is HelmClient.Outcome.Ok ->
                        if (!state.previewArrived(outcome.result)) state.previewFailed(UNREADABLE, denied = false)
                    is HelmClient.Outcome.Failed ->
                        state.previewFailed(outcome.message, denied = outcome.message == HelmClient.MOBILE_DENY_MESSAGE)
                }
            }
        }
    }

    private fun isOpen(candidate: Submission): Boolean =
        submission === candidate && state.isSending(candidate.attempt.requestId)

    private fun expire(current: Submission) {
        if (isOpen(current)) state.unanswered(current.attempt.requestId, null)
    }

    /** The only place a notice leaves the phone. The try may have ended while this waited its turn. */
    private fun ask(current: Submission) {
        if (!isOpen(current)) return
        // Not left to the timer alone, which can be late, or behind this task.
        if (monotonicNow() >= current.deadline) return expire(current)
        val attempt = current.attempt
        // The id means nothing to another desktop: there it would be a second notice.
        if (core.linkedDesktop() != attempt.desktop) return state.unanswered(attempt.requestId, OTHER_DESKTOP)
        core.call(METHOD_SEND, linkedMapOf<String, Any>("requestId" to attempt.requestId, "text" to attempt.text)) { outcome ->
            queue.execute {
                settle(current, outcome)
                forgetIfSettled()
            }
        }
    }

    private fun settle(current: Submission, outcome: HelmClient.Outcome) {
        val requestId = current.attempt.requestId
        // A newer try is running, and its own answer is the one that counts.
        if (submission !== current && state.isSending(requestId)) return
        when (outcome) {
            is HelmClient.Outcome.Ok -> when {
                !state.answered(requestId, outcome.result) -> state.unanswered(requestId, UNREADABLE)
                isOpen(current) -> followUp(current)
                // Everybody failed, so the user may send again: say who is there now.
                state.state.value.phase == BroadcastPhase.Edit -> askPreview()
            }
            is HelmClient.Outcome.Failed -> {
                val refused = outcome.message == HelmClient.MOBILE_DENY_MESSAGE
                if (outcome.message in ANSWER_LOST) state.unanswered(requestId, outcome.message)
                else state.notSent(requestId, outcome.message, refused)
                if (refused) state.previewFailed(outcome.message, denied = true)
            }
        }
    }

    /** The desktop answers before slow sessions are done; the same id again tells how they stand. */
    private fun followUp(current: Submission) {
        core.scheduler.schedule(FOLLOW_UP_MS) { queue.execute { ask(current) } }
    }

    private fun forgetIfSettled() {
        if (!stored || state.unsettled) return
        onDisk = null
        val clearing = writes
        disk.execute {
            if (save(null)) queue.execute { if (writes == clearing) stored = false }
        }
    }

    companion object {
        internal const val METHOD_PREVIEW = "__broadcast_preview__"
        internal const val METHOD_SEND = "__broadcast_send__"
        internal const val FOLLOW_UP_MS = 3_000L
        internal const val SUBMIT_LIMIT_MS = 60_000L
        internal const val OTHER_DESKTOP = "Connect to the desktop this notice was sent to"
        internal const val NOT_STORED = "Not sent: this phone could not save the notice. Free up some storage and try again."
        internal const val UNREADABLE = "Helm answered with something this app could not read"

        /** The call left the phone and no answer came. Any other failure means it was not carried out. */
        private val ANSWER_LOST = setOf(HelmClient.LINK_LOST, HelmClient.REQUEST_TIMED_OUT, HelmClient.ABANDONED)

        /** Runs one task at a time, in order, on a thread that goes away when idle. */
        internal fun serialExecutor(name: String): Executor =
            ThreadPoolExecutor(0, 1, 30, TimeUnit.SECONDS, LinkedBlockingQueue()) { Thread(it, name).apply { isDaemon = true } }
    }
}
