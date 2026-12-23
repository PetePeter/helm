package com.potatomotato.helm.ui

import com.potatomotato.helm.ui.components.HomeTab

/**
 * Whether the page on screen follows the desktop's sessions: the list, an open session whose
 * app bar follows the desktop, or the Factory page, whose lost answers are asked again and timed
 * out by the same pass. Never mid-transfer: a session_list between attachment slices made
 * every slice two round trips instead of one.
 */
internal fun watchesSessions(home: HelmHomeState, transferring: Boolean): Boolean = when {
    home.destination != Destination.Thread -> false
    home.selectedSessionId != null -> !transferring
    else -> home.homeTab == HomeTab.Sessions || home.homeTab == HomeTab.Factory
}
