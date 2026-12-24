package com.potatomotato.helm.data

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** A message Helm has not shown in the conversation yet. */
data class PlanSend(
    /** Chosen here and reused by every retry: Helm never takes the same id twice. */
    val requestId: String,
    val target: PlanChatTarget,
    /** The picked session's name when it was written, for the label. */
    val targetName: String?,
    val text: String,
    val at: Long,
    val state: State = State.Sending,
) {
    sealed interface State {
        data object Sending : State

        /** Helm has it; the next read shows it. */
        data object Accepted : State

        /** [refused]: Helm said no, so it was certainly not sent. Otherwise nobody knows. */
        data class Failed(val reason: String?, val refused: Boolean) : State
    }
}

/** What this phone remembers about one plan's conversation. */
data class PlanChatMemory(
    val target: PlanChatTarget = PlanChatTarget.Everyone,
    val sends: List<PlanSend> = emptyList(),
)

/** Phone-local, like [DraftStore]: Helm does not know which badge is picked or what never reached it. */
interface PlanChatStore {
    fun load(planId: String): PlanChatMemory
    fun save(planId: String, memory: PlanChatMemory)
}

class MemoryPlanChatStore : PlanChatStore {
    private val plans = mutableMapOf<String, String?>()
    override fun load(planId: String): PlanChatMemory = PlanChatMemoryCodec.decode(plans[planId])
    override fun save(planId: String, memory: PlanChatMemory) {
        plans[planId] = PlanChatMemoryCodec.encode(memory)
    }
}

class PrefsPlanChatStore(context: Context) : PlanChatStore {
    private val prefs = context.applicationContext.getSharedPreferences("helm_plan_chat", Context.MODE_PRIVATE)
    override fun load(planId: String): PlanChatMemory = PlanChatMemoryCodec.decode(prefs.getString(planId, null))
    override fun save(planId: String, memory: PlanChatMemory) {
        prefs.edit().putString(planId, PlanChatMemoryCodec.encode(memory)).apply()
    }
}

internal object PlanChatMemoryCodec {
    /** Null when there is nothing worth keeping, which removes the row. */
    fun encode(memory: PlanChatMemory): String? {
        if (memory == PlanChatMemory()) return null
        val sends = JSONArray()
        for (send in memory.sends) {
            val json = JSONObject()
                .put("id", send.requestId)
                .put("target", JSONObject(PlanChatWire.target(send.target)))
                .put("name", send.targetName)
                .put("text", send.text)
                .put("at", send.at)
            (send.state as? PlanSend.State.Failed)?.let { json.put("reason", it.reason).put("refused", it.refused) }
            sends.put(json)
        }
        return JSONObject().put("target", JSONObject(PlanChatWire.target(memory.target))).put("sends", sends).toString()
    }

    /** Whatever was under way when the app died comes back as not sent; its fate is unknown. */
    fun decode(stored: String?): PlanChatMemory {
        val json = stored?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return PlanChatMemory()
        val sends = json.optJSONArray("sends") ?: JSONArray()
        return PlanChatMemory(
            target = PlanChatWire.target(json.optJSONObject("target")) ?: PlanChatTarget.Everyone,
            sends = (0 until sends.length()).mapNotNull { index ->
                val send = sends.optJSONObject(index) ?: return@mapNotNull null
                PlanSend(
                    requestId = send.opt("id") as? String ?: return@mapNotNull null,
                    target = PlanChatWire.target(send.optJSONObject("target")) ?: return@mapNotNull null,
                    targetName = send.opt("name") as? String,
                    text = send.opt("text") as? String ?: return@mapNotNull null,
                    at = send.optLong("at"),
                    state = PlanSend.State.Failed(send.opt("reason") as? String, send.optBoolean("refused")),
                )
            },
        )
    }
}
