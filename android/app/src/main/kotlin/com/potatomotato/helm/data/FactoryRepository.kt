package com.potatomotato.helm.data

import com.potatomotato.helm.wire.WireShape
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

/**
 * One factory as the desktop's `factory_summary` answers it: what the phone's
 * Factory view shows. Answering an ask is a plain session send to [FactoryAsk.fromSessionId].
 */
data class FactorySummary(
    val factoryId: String,
    val name: String,
    /** The factory manager's session; tapping the factory opens its chat. Null when none is live. */
    val fmSessionId: String?,
    val sequencesDone: Int,
    val sequencesTotal: Int,
    val asks: List<FactoryAsk>,
)

/** An open question a manager is waiting on the user for. One per manager, so [askId] is its session id. */
data class FactoryAsk(
    val askId: String,
    val fromSessionId: String,
    val fromRole: FactoryRole,
    val text: String,
    val atEpochMs: Long,
)

/**
 * The phone's picture of the desktop's factories. A fresh answer replaces the
 * list whole; an unreadable one leaves the last good list standing.
 */
class FactoryRepository {
    private val _factories = MutableStateFlow<List<FactorySummary>>(emptyList())
    val factories: StateFlow<List<FactorySummary>> = _factories.asStateFlow()

    /** Apply a `factory_summary` answer; false when it does not decode. */
    fun arrived(result: Any?): Boolean {
        val array = result as? JSONArray ?: run {
            WireShape.undecodable<Unit>("a factory_summary result", "a JSON array", result)
            return false
        }
        _factories.value = (0 until array.length()).mapNotNull { parseFactory(array.optJSONObject(it)) }
        return true
    }

    private fun parseFactory(entry: JSONObject?): FactorySummary? {
        val id = entry?.opt("factoryId") as? String ?: return null
        val asks = entry.opt("asks") as? JSONArray
        return FactorySummary(
            factoryId = id,
            name = entry.opt("name") as? String ?: id,
            fmSessionId = entry.opt("fmSessionId") as? String,
            sequencesDone = (entry.opt("sequencesDone") as? Number)?.toInt() ?: 0,
            sequencesTotal = (entry.opt("sequencesTotal") as? Number)?.toInt() ?: 0,
            asks = if (asks == null) emptyList() else (0 until asks.length()).mapNotNull { parseAsk(asks.optJSONObject(it)) },
        )
    }

    private fun parseAsk(entry: JSONObject?): FactoryAsk? {
        val from = entry?.opt("fromSessionId") as? String ?: return null
        val text = entry.opt("text") as? String ?: return null
        return FactoryAsk(
            askId = entry.opt("askId") as? String ?: from,
            fromSessionId = from,
            fromRole = FactoryRole.of(entry.opt("fromRole") as? String),
            text = text,
            atEpochMs = (entry.opt("at") as? Number)?.toLong() ?: 0L,
        )
    }
}
