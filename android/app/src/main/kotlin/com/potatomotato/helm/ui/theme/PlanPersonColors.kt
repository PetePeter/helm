package com.potatomotato.helm.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * The colour of a person in a plan's conversation: name, bubble and badge.
 *
 * Helm hands out the numbers (docs/plan-chat.md). The list is the desktop's
 * renderer/plans/plan-person-colors.ts, value for value and in its order, so a
 * session looks the same on both screens; PlanPersonColorsTest compares them.
 * A colour here means a person, never a state. Lime is the user's own.
 */
object PlanPersonColors {
    private val People = listOf(
        Color(0xFFC58AF0), // purple
        Color(0xFF5FD3D3), // teal
        Color(0xFFFF9F43), // orange
        Color(0xFFFF8FC7), // pink
        Color(0xFFE3C98A), // sand
        Color(0xFFE88F86), // salmon
        Color(0xFFA9BCCF), // steel
        Color(0xFFB89F8A), // taupe
    )

    /** 0 is somebody who left before getting a number. */
    fun of(colour: Int): Color = if (colour < 1) HelmColors.Dim else People[(colour - 1) % People.size]
}
