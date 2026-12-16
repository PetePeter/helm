package com.potatomotato.helm.data

import android.content.Context
import android.content.SharedPreferences
import com.potatomotato.helm.ui.sessions.SessionListFilter

/** Device-local persistence for the session list's All / Factory / Normal filter. */
internal interface SessionListFilterStore {
    fun load(): SessionListFilter
    fun save(filter: SessionListFilter)
}

internal class SharedPreferencesSessionListFilterStore(context: Context) : SessionListFilterStore {
    private val preferences: SharedPreferences = context.applicationContext
        .getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)

    // An unknown stored name (a renamed constant) falls back to All rather than hiding sessions.
    override fun load(): SessionListFilter =
        SessionListFilter.entries.firstOrNull { it.name == preferences.getString(KEY_FILTER, null) } ?: SessionListFilter.All

    override fun save(filter: SessionListFilter) {
        preferences.edit().putString(KEY_FILTER, filter.name).apply()
    }

    private companion object {
        const val PREFERENCES_NAME = "session-list"
        const val KEY_FILTER = "filter"
    }
}
