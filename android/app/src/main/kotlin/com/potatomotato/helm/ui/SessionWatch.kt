package com.potatomotato.helm.ui

import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.ui.components.HomeTab
import com.potatomotato.helm.ui.plans.chat.planTabsShown

/**
 * Whether the page on screen follows the desktop's sessions: the list, an open session whose
 * app bar follows the desktop, a plan whose chat shows its sessions, or the Factory page, whose lost answers are asked again and timed
 * out by the same pass. Never mid-transfer: a session_list between attachment slices made
 * every slice two round trips instead of one.
 */
internal fun watchesSessions(home: HelmHomeState, transferring: Boolean): Boolean = when {
    home.destination == Destination.PlanDetail -> !transferring
    home.destination != Destination.Thread -> false
    home.selectedSessionId != null -> !transferring
    else -> home.homeTab == HomeTab.Sessions || home.homeTab == HomeTab.Factory
}

/**
 * The one session whose terminal is live-read: that of the open thread's Terminal tab, or the one
 * picked on the plan whose Terminal tab shows. None once it left the plan, or where the plan has no tabs.
 */
internal fun watchedTerminal(home: HelmHomeState, plans: Map<String, PlanConversation>, supported: Boolean?): String? =
    home.watchedTerminalSessionId
        ?: home.terminalPlanId?.let(plans::get)?.takeIf { planTabsShown(supported, it) }?.picked?.person?.sessionId
