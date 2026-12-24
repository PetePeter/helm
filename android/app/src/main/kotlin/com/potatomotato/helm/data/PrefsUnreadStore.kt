package com.potatomotato.helm.data

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject

/**
 * [UnreadStore] over SharedPreferences, in the clear — one JSON object holding
 * every count, because the map is tiny and always read whole.
 *
 * Corrupt preferences are read as "nothing unread", which is the safe reading:
 * a badge is a nudge, never a promise, so a lost count costs a missed nudge
 * and nothing else. The same reading as [PrefsLanAddressStore].
 */
class PrefsUnreadStore(context: Context) : UnreadStore {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun counts(): Map<String, Int> = read(KEY_COUNTS)

    override fun setCount(sessionId: String, count: Int) = write(KEY_COUNTS, sessionId, count)

    // Under a key of its own: an app that knows no plan part reads the counts as before.
    override fun planCounts(): Map<PlanUnreadKey, Int> = read(KEY_PLAN_COUNTS).mapNotNull { (key, count) ->
        val parts = key.split(SEPARATOR, limit = 2)
        if (parts.size == 2) PlanUnreadKey(parts[0], parts[1]) to count else null
    }.toMap()

    override fun setPlanCount(key: PlanUnreadKey, count: Int) =
        write(KEY_PLAN_COUNTS, key.planId + SEPARATOR + key.sessionId, count)

    private fun read(name: String): Map<String, Int> {
        val stored = prefs.getString(name, null) ?: return emptyMap()
        return try {
            val json = JSONObject(stored)
            buildMap {
                for (key in json.keys()) {
                    val count = json.optInt(key, 0)
                    if (count > 0) put(key, count)
                }
            }
        } catch (_: Exception) {
            emptyMap()
        }
    }

    private fun write(name: String, key: String, count: Int) {
        // Read-modify-write over the one JSON object: a session being marked
        // read must not erase what arrived for the others.
        val next = JSONObject(read(name))
        if (count <= 0) next.remove(key) else next.put(key, count)
        prefs.edit().putString(name, next.toString()).apply()
    }

    private companion object {
        const val PREFS_NAME = "helm_unread"
        const val KEY_COUNTS = "counts"
        const val KEY_PLAN_COUNTS = "planCounts"
        const val SEPARATOR = "\n"
    }
}
