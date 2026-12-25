package com.potatomotato.helm.ui.tablet

/** Responsive session shell selected from the current available window size. */
internal enum class TabletLayout {
    Phone,
    Collapsed,
    Expanded,

    /** [Expanded] in a window too low for a todo pane under the list: a phone on its side. */
    ExpandedShort,
}

internal object LayoutChooser {
    const val COLLAPSED_MIN_WIDTH_DP = 600
    const val EXPANDED_MIN_WIDTH_DP = 840

    /** Below this the fixed parts of the expanded list column leave its rows no room. */
    const val FULL_MIN_HEIGHT_DP = 480

    /** @param heightDp the height without the on-screen keyboard's share, so typing never changes the layout. */
    fun forWindow(widthDp: Int, heightDp: Int): TabletLayout = when {
        widthDp < COLLAPSED_MIN_WIDTH_DP -> TabletLayout.Phone
        widthDp < EXPANDED_MIN_WIDTH_DP -> TabletLayout.Collapsed
        heightDp < FULL_MIN_HEIGHT_DP -> TabletLayout.ExpandedShort
        else -> TabletLayout.Expanded
    }

    /**
     * Ask for landscape only on tablets. Keyed on the smallest side, not the longest:
     * tall phones (e.g. 406x904dp) have a long side past the expanded width but are phones.
     */
    fun shouldPreferLandscape(smallestWidthDp: Int): Boolean =
        smallestWidthDp >= COLLAPSED_MIN_WIDTH_DP
}
