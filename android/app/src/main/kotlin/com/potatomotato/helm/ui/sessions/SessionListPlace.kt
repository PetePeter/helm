package com.potatomotato.helm.ui.sessions

/**
 * Where the session list stands after its rows changed. By itself a lazy list
 * follows its first visible row, so that one row moving to the top takes the
 * whole list with it. Here the visible rows decide together: what most of them
 * did (stay, or shift because rows came or went above) is what the list does.
 */
internal object SessionListPlace {
    /** A lazy list's first visible item and how far it is scrolled off. */
    data class Spot(val index: Int, val offset: Int)

    /** [spot] of a list with [above] items over its rows, counted in rows alone. Over the rows means at the top. */
    fun inRows(spot: Spot, above: Int): Spot =
        if (spot.index < above) Spot(0, 0) else Spot(spot.index - above, spot.offset)

    /** The way back for a list with [above] items over its rows. The very top shows those items too. */
    fun inList(rows: Spot, above: Int): Spot =
        if (rows == Spot(0, 0)) rows else Spot(rows.index + above, rows.offset)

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
