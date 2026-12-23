package com.potatomotato.helm.link

import com.potatomotato.helm.data.Capabilities
import com.potatomotato.helm.data.PcStats
import com.potatomotato.helm.data.PcStatsRepository
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow

/**
 * Reads the PC's stats while a screen shows them. Nothing is pushed over the link, so
 * [watch] is the only reader and ends with the screen that runs it.
 */
class PcStatsClient internal constructor(
    private val core: HelmClient,
    private val state: PcStatsRepository = PcStatsRepository(),
) {
    val stats: StateFlow<PcStats?> = state.stats

    private val lock = Any()
    private var reading = false

    /** Counts links, so an answer already being handled when its link drops is not shown on the next. */
    private var link = 0

    /**
     * Read now and every [INTERVAL_MS] until cancelled. While [mayRead] says no (a file is
     * crossing the link) nothing is asked, but held values still grow too old.
     */
    suspend fun watch(mayRead: () -> Boolean = { true }, pause: suspend (Long) -> Unit = { delay(it) }) {
        while (true) {
            state.dropStale(core.now())
            if (mayRead()) read()
            pause(INTERVAL_MS)
        }
    }

    /**
     * An unknown surface is asked for here as well: on a tablet the list stays on screen beside
     * an open session, where nothing else asks again after a reconnect.
     */
    private fun read() {
        val capabilities = core.workspace.capabilities
        if (capabilities.state.value is Capabilities.Unknown) {
            core.workspace.refreshCapabilities()
            return
        }
        if (!capabilities.allows(METHOD)) return
        val asking = synchronized(lock) {
            if (reading) return
            reading = true
            link
        }
        val askedAt = core.now()
        core.call(METHOD) { outcome ->
            synchronized(lock) {
                if (asking != link) return@synchronized
                reading = false
                if (outcome is HelmClient.Outcome.Ok) state.arrived(outcome.result, askedAt)
            }
        }
    }

    internal fun onLinkLost() = synchronized(lock) {
        link++
        reading = false
        state.clear()
    }

    companion object {
        /** The desktop's `RESERVED_PC_STATS_METHOD`; listed in `__mobile_tools__` when it is offered. */
        const val METHOD = "__pc_stats__"
        const val INTERVAL_MS = 15_000L
    }
}
