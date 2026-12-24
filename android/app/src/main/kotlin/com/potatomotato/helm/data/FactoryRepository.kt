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
    /** Paused by the user. Null: the desktop is too old to say, so the page claims nothing and offers no switch. */
    val paused: Boolean? = null,
    /** This phone's own pause or resume, while it is under way or after it failed. */
    val pauseCall: PauseCall? = null,
)

/** A pause or resume asked for on this phone that has not (yet) worked. Success is [FactorySummary.paused] moving. */
sealed interface PauseCall {
    data object Sending : PauseCall

    /** The gate said no. A rule on this device, never explained further (see [ActionOutcome.Refused]). */
    data object Refused : PauseCall

    data class Failed(val pausing: Boolean, val message: String) : PauseCall

    /** No answer came in time: it may have worked. */
    data class Unknown(val pausing: Boolean) : PauseCall
}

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
 *
 * Answers may come late or in swapped order, so every request has an identity: [SummaryAsk] says
 * whether a summary is still news, [PauseAsk] whether a pause's answer still concerns anyone.
 */
class FactoryRepository {
    /** One request for the summary. Higher is newer. */
    class SummaryAsk internal constructor(internal val number: Long, internal val askedAtMs: Long)

    /** One pause or resume under way. Compared by identity: a replaced one is no longer the factory's. */
    class PauseAsk internal constructor(
        internal val factoryId: String,
        internal val paused: Boolean,
        /** What the limit counts from: the request, or a late answer that made it wait for a summary. */
        internal var waitingSinceMs: Long,
        internal val notices: Long,
    ) {
        /** Helm did it, but something else moved meanwhile: the next summary says where that left the factory. */
        internal var answered = false
    }

    private val _factories = MutableStateFlow<List<FactorySummary>>(emptyList())
    val factories: StateFlow<List<FactorySummary>> = _factories.asStateFlow()

    private var lastAsked = 0L

    /** Summaries asked before this one are outdated: something moved, or a newer one landed. */
    private var validFrom = 0L

    /** The newest request, while it is unanswered. */
    private var underWay: SummaryAsk? = null

    /** The held list may be behind Helm's. Ends only when a current summary has arrived. */
    private var stale = false

    /** Unreadable answers in a row since the last notice. */
    private var unreadable = 0

    /** How often Helm or a new link said that something may have moved. */
    private var notices = 0L

    private val pauseAsks = HashMap<String, PauseAsk>()

    /** Helm says something moved, or a new link means it may have. */
    @Synchronized
    fun moved() {
        notices++
        unreadable = 0
        outdate()
    }

    /** Another desktop is linked: these factories and what was asked of them are not its. */
    @Synchronized
    fun clear() {
        pauseAsks.clear()
        _factories.value = emptyList()
        moved()
    }

    /** Only a summary asked from now on tells the truth. */
    private fun outdate() {
        validFrom = lastAsked + 1
        stale = true
    }

    /** Whether a summary is owed and no request that could still bring it is under way. */
    @Synchronized
    fun summaryDue(nowMs: Long): Boolean =
        stale && underWay.let { it == null || it.number < validFrom || expired(it.askedAtMs, nowMs) }

    @Synchronized
    fun asking(nowMs: Long): SummaryAsk {
        // One that ran out of time must not land before the answer of this one, its replacement.
        if (underWay?.let { expired(it.askedAtMs, nowMs) } == true) outdate()
        stale = true
        return SummaryAsk(++lastAsked, nowMs).also { underWay = it }
    }

    /** End every pause or resume whose answer is not coming any more. */
    @Synchronized
    fun expirePauses(nowMs: Long) {
        pauseAsks.values.filter { expired(it.waitingSinceMs, nowMs) }
            .forEach { switchFailed(it, if (it.answered) null else PauseCall.Unknown(pausing = it.paused)) }
    }

    /**
     * The link's own deadline waits for as long as anything comes in, so one lost answer on a busy
     * link would never end; these requests have a fixed limit of their own.
     */
    private fun expired(askedAtMs: Long, nowMs: Long) = nowMs - askedAtMs >= ANSWER_LIMIT_MS

    /** No summary came. A refusal is an answer, and asking again gets the same one; anything else stays owed. */
    @Synchronized
    fun unanswered(ask: SummaryAsk, refused: Boolean) {
        if (ask !== underWay) return
        underWay = null
        if (refused) stale = false
    }

    /** Apply a `factory_summary` answer; false when it is outdated, too late or does not decode. */
    @Synchronized
    fun arrived(result: Any?, ask: SummaryAsk = asking(nowMs = 0L), nowMs: Long = ask.askedAtMs): Boolean {
        val newest = ask === underWay
        if (newest) underWay = null
        if (ask.number < validFrom || expired(ask.askedAtMs, nowMs)) return false
        val array = result as? JSONArray ?: run {
            // Still owed, but a desktop that keeps sending this is not asked for ever.
            if (newest && ++unreadable >= MAX_UNREADABLE) stale = false
            WireShape.undecodable<Unit>("a factory_summary result", "a JSON array", result)
            return false
        }
        if (newest) stale = false
        unreadable = 0
        validFrom = ask.number
        val held = _factories.value.associateBy { it.factoryId }
        _factories.value = (0 until array.length()).mapNotNull { parseFactory(array.optJSONObject(it)) }.map { factory ->
            val before = held[factory.factoryId]
            val pause = pauseAsks[factory.factoryId]
            when {
                // What the call asked for is there: it is over, whatever its own answer says later.
                pause != null && (pause.answered || pause.paused == factory.paused) -> factory.also { pauseAsks.remove(it.factoryId) }
                pause != null -> factory.copy(pauseCall = PauseCall.Sending)
                // A poll must not wipe the reason a tap failed; the state moving does.
                before?.paused == factory.paused -> factory.copy(pauseCall = before?.pauseCall)
                else -> factory
            }
        }
        return true
    }

    /** Start a pause or resume; null while this factory still has one under way. */
    @Synchronized
    fun switching(factoryId: String, paused: Boolean, nowMs: Long): PauseAsk? {
        if (factoryId in pauseAsks) return null
        change(factoryId) { it.copy(pauseCall = PauseCall.Sending) }
        return PauseAsk(factoryId, paused, nowMs, notices).also { pauseAsks[factoryId] = it }
    }

    /**
     * Helm did it: show the new state now, without waiting for the next summary. But after a notice
     * the desktop may have switched it back already (or the notice was this call's own), and a late
     * answer may be just as old, so then the state is not guessed: true asks the caller for a
     * summary at once, and that ends the call.
     */
    @Synchronized
    fun switched(ask: PauseAsk, nowMs: Long): Boolean {
        if (pauseAsks[ask.factoryId] !== ask) return false
        val late = expired(ask.waitingSinceMs, nowMs)
        if (ask.notices == notices && !late) {
            settle(ask) { it.copy(paused = ask.paused, pauseCall = null) }
            return false
        }
        ask.answered = true
        if (late) ask.waitingSinceMs = nowMs
        outdate()
        return true
    }

    /** It did not work, or nobody knows: keep why, and let a new summary tell the state. */
    @Synchronized
    fun switchFailed(ask: PauseAsk, why: PauseCall?) = settle(ask) { it.copy(pauseCall = why) }

    private fun settle(ask: PauseAsk, change: (FactorySummary) -> FactorySummary) {
        if (pauseAsks[ask.factoryId] !== ask) return
        pauseAsks.remove(ask.factoryId)
        change(ask.factoryId, change)
        outdate()
    }

    private fun change(factoryId: String, change: (FactorySummary) -> FactorySummary) {
        _factories.value = _factories.value.map { if (it.factoryId == factoryId) change(it) else it }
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
            paused = entry.opt("paused") as? Boolean,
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

    private companion object {
        const val ANSWER_LIMIT_MS = 60_000L
        const val MAX_UNREADABLE = 3
    }
}
