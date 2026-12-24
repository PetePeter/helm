package com.potatomotato.helm.notify

/**
 * AlertBundle — where a tap on Helm's collapsed notification bundle goes.
 *
 * WHY Helm bundles its own rows: Android bundles rows that have no group by itself,
 * and a tap on ITS summary only launches the app, naming no session. With a chat
 * already open that chat simply stayed on screen (P-3200).
 *
 * WHY the newest: the system reports a tap on the bundle, never which line was
 * under the finger. The newest is the top line. An older one needs expanding first.
 *
 * WHY it reads the shade instead of remembering what was posted: rows also leave
 * by a swipe, a muted channel or a restart, and none of those tell us.
 */
object AlertBundle {

    /** Every session row carries this; the link, call and ring notifications do not. */
    const val GROUP = "com.potatomotato.helm.ALERTS"

    /** One notification on the shade, freed of Android types so this can be tested. */
    data class Row(
        val id: Int,
        val group: String?,
        val isSummary: Boolean,
        val postedAtMs: Long,
        val sessionId: String?,
        val artifacts: Boolean = false,
        val planId: String? = null,
    )

    /**
     * What a tap on the bundle opens, and what comes down with it: the row it stood
     * for, as a tap on that row itself would, and the summary when it was the last.
     */
    data class Opening(val target: PendingOpen.Target, val rowId: Int, val dropSummary: Boolean)

    fun open(shade: List<Row>): Opening? {
        val newest = alerts(shade).maxByOrNull { it.postedAtMs } ?: return null
        return Opening(
            target = PendingOpen.Target(newest.sessionId.orEmpty(), newest.artifacts, newest.planId),
            rowId = newest.id,
            dropSummary = isAbandoned(shade - newest),
        )
    }

    /** No session row is left, so the summary has nothing to stand for. */
    fun isAbandoned(shade: List<Row>): Boolean = alerts(shade).isEmpty()

    private fun alerts(shade: List<Row>): List<Row> =
        shade.filter { it.group == GROUP && !it.isSummary && !it.sessionId.isNullOrBlank() }
}
