package com.potatomotato.helm.ui.plans

/**
 * The form open over a plan board, with what was typed so far. The home state holds it, not the
 * board: a turn can swap the phone layout for the tablet one, and what the board itself had saved
 * was then not found again.
 *
 * [dirPath] is the board it was opened on. Over any other board it is not shown.
 */
internal data class PlanBoardForm(
    val kind: Kind,
    val dirPath: String,
    val title: String = "",
    /** A plan's description, or a sequence's mission. */
    val text: String = "",
    val type: String? = null,
) {
    enum class Kind { Plan, Sequence }

    fun saved(): List<String> = listOf(kind.name, dirPath, fitting(title), fitting(text), type.orEmpty())

    companion object {
        /**
         * Android ends an app that hands it about 1 MB of screen state. A text past this length is
         * therefore not saved: after a turn its field is empty and the rest of the form is there.
         */
        const val MAX_SAVED_CHARS = 64 * 1024

        private fun fitting(text: String) = if (text.length > MAX_SAVED_CHARS) "" else text

        fun restore(saved: List<String>): PlanBoardForm? {
            val kind = Kind.entries.firstOrNull { it.name == saved.getOrNull(0) } ?: return null
            return PlanBoardForm(kind, saved[1], saved[2], saved[3], saved[4].ifEmpty { null })
        }
    }
}
