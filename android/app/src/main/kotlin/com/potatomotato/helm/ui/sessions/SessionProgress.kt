package com.potatomotato.helm.ui.sessions

import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.FactorySummary
import com.potatomotato.helm.data.HelmSession

/**
 * A session row's progress bar: a factory manager shows its sequences done, a sequence manager
 * its sequence's plans done, everyone else elapsed time against its ETA. Pure.
 */
sealed interface SessionProgress {
    val fraction: Float

    data class Sequences(val done: Int, val total: Int) : SessionProgress {
        override val fraction get() = ratio(done, total)
    }

    data class Plans(val done: Int, val total: Int) : SessionProgress {
        override val fraction get() = ratio(done, total)
    }

    data class EtaLeft(override val fraction: Float, val minutes: Long) : SessionProgress
    data class EtaOver(val minutes: Long) : SessionProgress {
        override val fraction get() = 1f
    }

    companion object {
        fun of(session: HelmSession, factories: List<FactorySummary>, nowMs: Long): SessionProgress? {
            val membership = session.factory
            val factory = membership?.let { m -> factories.firstOrNull { it.factoryId == m.factoryId } }
            return when (membership?.role) {
                FactoryRole.FactoryManager -> factory?.let { Sequences(it.sequencesDone, it.sequencesTotal) }
                FactoryRole.SequenceManager -> factory?.let { f ->
                    val sequenceId = f.members.firstOrNull { it.sessionId == session.id }?.sequenceId
                    f.sequences.firstOrNull { it.id == sequenceId }?.let { Plans(it.done, it.total) }
                }
                else -> session.eta?.let { eta -> eta(eta.startedAtEpochMs, eta.atEpochMs, nowMs) }
            }
        }

        /** Elapsed over the estimate window; null when the window is missing or empty. */
        fun eta(startMs: Long?, endMs: Long?, nowMs: Long): SessionProgress? {
            if (startMs == null || endMs == null || endMs <= startMs) return null
            if (nowMs >= endMs) return EtaOver(((nowMs - endMs) / MINUTE).coerceAtLeast(1L))
            return EtaLeft(((nowMs - startMs).toFloat() / (endMs - startMs)).coerceIn(0f, 1f), (endMs - nowMs + MINUTE - 1) / MINUTE)
        }

        private fun ratio(done: Int, total: Int) = if (total <= 0) 0f else (done.toFloat() / total).coerceIn(0f, 1f)
        private const val MINUTE = 60_000L
    }
}
