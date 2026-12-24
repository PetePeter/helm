package com.potatomotato.helm.ui.sessions

/**
 * Where the session list stands after its rows changed. By itself a lazy list
 * follows its first visible row, so that one row moving to the top takes the
 * whole list with it. Here the visible rows decide together: what most of them
 * did (stay, or shift because rows came or went above) is what the list does.
 */
internal object SessionListPlace {
    data class VisibleRow(val index: Int, val key: Any)

    /** The index to put first, or null when the list ends up right by itself. */
    fun correction(visible: List<VisibleRow>, offset: Int, keys: List<Any>): Int? {
        val first = visible.firstOrNull() ?: return null
        if (keys.isEmpty()) return null
        val indexOf = keys.withIndex().associate { (index, key) -> key to index }
        val target = if (first.index == 0 && offset == 0) {
            0 // Left at the very top: stay there, whatever arrives above.
        } else {
            val shifts = visible.mapNotNull { row -> indexOf[row.key]?.minus(row.index) }.groupingBy { it }.eachCount()
            // On a tie the smallest shift wins, so a lone mover never does.
            val shift = shifts.entries
                .minWithOrNull(compareBy({ -it.value }, { kotlin.math.abs(it.key) }))?.key ?: 0
            (first.index + shift).coerceIn(keys.indices)
        }
        val followed = indexOf[first.key] ?: first.index
        return target.takeIf { it != followed }
    }
}
