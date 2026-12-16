package com.potatomotato.helm.data

import com.potatomotato.helm.ui.components.SessionState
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
    /** Each sequence's plans done / total: the factory list's progress bars. */
    val sequences: List<FactorySequence> = emptyList(),
    /** Every live member: the factory detail's FM, SM and worker rows. */
    val members: List<FactoryMember> = emptyList(),
)

data class FactorySequence(val id: String, val title: String, val done: Int, val total: Int)

/** A live factory member. The ETA window is epoch ms; both ends or neither. */
data class FactoryMember(
    val sessionId: String,
    val name: String,
    val role: FactoryRole,
    val planId: String? = null,
    val planTitle: String? = null,
    /** A sequence manager's sequence: its session-row bar. */
    val sequenceId: String? = null,
    val activity: SessionState = SessionState.Idle,
    val lastActiveAtEpochMs: Long? = null,
    val etaStartedAtEpochMs: Long? = null,
    val etaAtEpochMs: Long? = null,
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
            sequences = objects(entry.opt("sequences")).mapNotNull(::parseSequence),
            members = objects(entry.opt("members")).mapNotNull(::parseMember),
        )
    }

    private fun objects(value: Any?): List<JSONObject> =
        (value as? JSONArray)?.let { array -> (0 until array.length()).mapNotNull { array.optJSONObject(it) } } ?: emptyList()

    private fun parseSequence(entry: JSONObject): FactorySequence? {
        val id = entry.opt("id") as? String ?: return null
        return FactorySequence(
            id = id,
            title = entry.opt("title") as? String ?: id,
            done = (entry.opt("done") as? Number)?.toInt() ?: 0,
            total = (entry.opt("total") as? Number)?.toInt() ?: 0,
        )
    }

    private fun parseMember(entry: JSONObject): FactoryMember? {
        val id = entry.opt("sessionId") as? String ?: return null
        val start = (entry.opt("etaStartedAt") as? Number)?.toLong()
        val end = (entry.opt("etaAt") as? Number)?.toLong()
        val window = start != null && end != null && end > start
        return FactoryMember(
            sessionId = id,
            name = entry.opt("name") as? String ?: id,
            role = FactoryRole.of(entry.opt("roleId") as? String),
            planId = entry.opt("planId") as? String,
            planTitle = entry.opt("planTitle") as? String,
            sequenceId = entry.opt("sequenceId") as? String,
            activity = SessionWire.activityOf(entry.opt("activityLevel")),
            lastActiveAtEpochMs = (entry.opt("lastActiveAt") as? Number)?.toLong(),
            etaStartedAtEpochMs = if (window) start else null,
            etaAtEpochMs = if (window) end else null,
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
