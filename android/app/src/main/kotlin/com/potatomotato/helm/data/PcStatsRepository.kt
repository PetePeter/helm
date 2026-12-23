package com.potatomotato.helm.data

import com.potatomotato.helm.wire.WireShape
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

/**
 * CPU or RAM of the PC. [alert] is the desktop's verdict on the unrounded value, so it is
 * never worked out from [percent]. A null in [history] is a slot without a measurement, not 0.
 */
data class PcMeter(val percent: Int, val alert: Boolean, val history: List<Int?>)

data class PcDisk(val name: String, val percent: Int, val alert: Boolean)

/** How busy the linked PC is (docs/pc-stats.md). A null meter has no current value. */
data class PcStats(val cpu: PcMeter?, val ram: PcMeter?, val disks: List<PcDisk>) {
    val isEmpty: Boolean get() = cpu == null && ram == null && disks.isEmpty()
    val hasAlert: Boolean get() = cpu?.alert == true || ram?.alert == true || disks.any { it.alert }
}

/** The last stats, held only for as long as they may be shown as current. */
class PcStatsRepository {
    private val _stats = MutableStateFlow<PcStats?>(null)
    val stats: StateFlow<PcStats?> = _stats.asStateFlow()

    private var askedAt = 0L

    /** False when the answer is unreadable; the held values then simply age. */
    @Synchronized
    fun arrived(result: Any?, askedAtMs: Long): Boolean {
        val parsed = parse(result) ?: return false
        askedAt = askedAtMs
        _stats.value = parsed
        return true
    }

    /** A clock set back makes the age negative: unknown age counts as too old. */
    @Synchronized
    fun dropStale(nowMs: Long) {
        if (nowMs - askedAt !in 0 until MAX_AGE_MS) _stats.value = null
    }

    @Synchronized
    fun clear() {
        _stats.value = null
    }

    private fun parse(result: Any?): PcStats? {
        val root = result as? JSONObject
        val disks = root?.opt("disks") as? JSONArray
        if (root == null || disks == null || !root.has("cpu") || !root.has("ram")) return unreadable(result)
        return PcStats(
            cpu = if (root.isNull("cpu")) null else meter(root.opt("cpu")) ?: return unreadable(result),
            ram = if (root.isNull("ram")) null else meter(root.opt("ram")) ?: return unreadable(result),
            disks = (0 until disks.length()).map { disk(disks.opt(it)) ?: return unreadable(result) },
        )
    }

    private fun meter(value: Any?): PcMeter? {
        val item = value as? JSONObject ?: return null
        val history = item.opt("history") as? JSONArray ?: return null
        return PcMeter(
            percent = percent(item.opt("percent")) ?: return null,
            alert = item.opt("alert") as? Boolean ?: return null,
            history = (0 until history.length()).map { percent(history.opt(it)) },
        )
    }

    private fun disk(value: Any?): PcDisk? {
        val item = value as? JSONObject ?: return null
        return PcDisk(
            name = item.opt("name") as? String ?: return null,
            percent = percent(item.opt("percent")) ?: return null,
            alert = item.opt("alert") as? Boolean ?: return null,
        )
    }

    private fun percent(value: Any?): Int? = (value as? Number)?.toInt()?.coerceIn(0, 100)

    private fun unreadable(result: Any?): PcStats? =
        WireShape.undecodable("a PC stats result", "a JSON object with cpu, ram and a `disks` array", result)

    companion object {
        /** Three missed reads: one lost answer keeps the row, older values no longer count as current. */
        const val MAX_AGE_MS = 45_000L
    }
}
