package com.potatomotato.helm.data

import android.content.Context
import org.json.JSONObject

/** The one notice that went out and whose fate is not known yet. */
interface BroadcastStore {
    fun load(): BroadcastAttempt?

    /**
     * Blocks until it is durable, because the notice is sent right after. Null forgets it.
     * False when it is not: then the notice must not go out.
     */
    fun save(attempt: BroadcastAttempt?): Boolean
}

/** The default until the app attaches the real store; also the test fake. */
class MemoryBroadcastStore : BroadcastStore {
    private var saved: BroadcastAttempt? = null

    override fun load(): BroadcastAttempt? = saved

    override fun save(attempt: BroadcastAttempt?): Boolean {
        saved = attempt
        return true
    }
}

/** [BroadcastStore] over app-private SharedPreferences. What cannot be read is no notice. */
class PrefsBroadcastStore(context: Context) : BroadcastStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun load(): BroadcastAttempt? = prefs.getString(KEY_OPEN, null)?.let { stored ->
        try {
            val json = JSONObject(stored)
            BroadcastAttempt(json.getString("requestId"), json.getString("text"), json.getString("desktop"))
        } catch (_: Exception) {
            null
        }
    }

    override fun save(attempt: BroadcastAttempt?): Boolean {
        val json = attempt?.let {
            JSONObject().put("requestId", it.requestId).put("text", it.text).put("desktop", it.desktop).toString()
        }
        // commit, not apply: apply returns before the disk has it, and a kill then loses the id.
        return prefs.edit().putString(KEY_OPEN, json).commit()
    }

    private companion object {
        const val PREFS_NAME = "helm_broadcast"
        const val KEY_OPEN = "open"
    }
}
