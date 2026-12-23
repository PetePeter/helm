package com.potatomotato.helm.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * Every colour in the app. Lifted verbatim from the approved mockup attached to
 * plan P-0740, which is the single source of truth — there is deliberately no
 * copy of it in the working tree, so there is nothing to drift against.
 *
 * THE OLED CONTRACT: [Bg] is TRUE BLACK, never a dark grey. On an OLED panel a
 * black pixel is an unlit pixel; #0a0a0a is not, and it costs the power saving
 * and the infinite contrast that this palette exists for. Elevation is carried
 * by 1px [Line] hairlines, never by lighter grey fills.
 *
 * Nothing outside this package may declare a colour — NoRawColorLiteralTest
 * enforces that, because a design system dies one hardcoded screen at a time.
 */
object HelmColors {

    /** TRUE BLACK. The canvas, not a colour. Do not lighten. */
    val Bg = Color(0xFF000000)

    /** Raised sheets and bars. Still near-black; the hairline does the lifting. */
    val Surface = Color(0xFF0B0B0D)

    /** Inset fills — input fields, chips, the SAS digit cells. */
    val Surface2 = Color(0xFF121215)

    /**
     * Hairline borders. This is how elevation is expressed.
     *
     * Raised from the mockup's #1E1E23, which was two steps off a near-black
     * surface and effectively invisible on a phone in daylight — an edge nobody
     * can see is not an edge, and every control drawn this way read as flat
     * text. Bright enough to find, still quiet enough not to become a grid.
     */
    val Line = Color(0xFF35353E)

    /**
     * Row separators — a shade BETWEEN Bg and [Line]. List rows want to be
     * divided more quietly than components want to be edged, so this tracks
     * [Line] upward without catching it.
     */
    val Separator = Color(0xFF1E1E23)

    val Txt = Color(0xFFFFFFFF)
    val Dim = Color(0xFF8B8B95)
    val Faint = Color(0xFF5A5A63)

    /**
     * Terminal snapshot body — #c8c8d0, brighter than [Dim]: a tail is the
     * thing the user came to READ, and mockup screen 7 draws it that much
     * closer to [Txt] without being it.
     */
    val Terminal = Color(0xFFC8C8D0)

    /**
     * 1970s highlighter green. App chrome only — it sits deliberately OUTSIDE
     * the state palette so chrome is never mistaken for session state.
     */
    val Accent = Color(0xFFCCFF00)

    /** A control the user set by hand, overriding the automatic choice (the call's route). */
    val Manual = Color(0xFF60A5FA)

    /** A selected tab's fill: [Accent] at 12%, the tinted-fill selection the desktop uses. */
    val AccentTint = Accent.copy(alpha = 0.12f)

    /** Text and icons drawn on top of [Accent]. Near-black, never pure white. */
    val OnAccent = Color(0xFF0D1200)

    /** Destructive actions — "Close session", "Reject". */
    val Danger = Color(0xFFF87171)

    /** Fill behind a framed alert: [Danger] at 22% (the PC stats row). */
    val DangerTint = Danger.copy(alpha = 0.22f)

    /** Positive verdict (walkthrough pass) — the counterpart to Danger. */
    val Success = Color(0xFF4ADE80)

    /** Quota window hues (desktop --quota-5h / --quota-week): never [Accent] (context) nor amber/red (warnings). */
    val Quota5h = Color(0xFFFF6EC7)
    val QuotaWeek = Color(0xFF6C8CFF)

    /** User Tasks post-its: project tints, AI-author edge, ink on a note, and checklist progress. */
    val NoteTints = listOf(Color(0xFFFFE680), Color(0xFFFFB3C7), Color(0xFFB6F0B1), Color(0xFFA9D4FF), Color(0xFFFFC98A))
    val NoteAiEdge = Color(0xFF6E40C9)
    val NoteInk = Color(0xFF1B1B1B)
    val NoteDone = Color(0xFF3FB950)

    /** Prompt-cache warnings — mirror the desktop's PromptCacheBanner. */
    val CacheWarn = Color(0xFFFF9F43)
    val CacheExpired = Color(0xFFFF5C5C)
    val Frozen = Color(0xFF8CBCFF)

    /**
     * Session state colours, per invariant 8.
     *
     * These MIRROR the desktop's `renderer/state-colors.ts` semantically —
     * green active, blue waiting, grey idle, amber flash-attention — and that
     * file remains the source of truth for what a state MEANS. They are
     * duplicated here only because Kotlin cannot import TypeScript.
     *
     * The hex values are deliberately NOT byte-identical to the desktop's
     * (#44cc44 / #4488ff / #555555): these are the brighter tones ratified for
     * an OLED panel in the P-0740 mockup. Adding or removing a STATE on the
     * desktop must be reflected here; re-tuning a desktop hex need not be.
     *
     * RATIFIED: [Active] sits close to [Accent]. Known, accepted, do not "fix".
     */
    object State {
        val Suggested = Color(0xFFC58AF0)
        val Active = Color(0xFF4ADE80)
        val Waiting = Color(0xFF60A5FA)
        val Idle = Color(0xFF52525B)
        val Flash = Color(0xFFFBBF24)
    }

    /** Token chart series, mirrored from src/session/chart-model.ts. */
    object Statistics {
        val Series = listOf(
            Color(0xFFF0B34A), Color(0xFF5AA9FF), Color(0xFF4FD08B), Color(0xFFC58AF0),
            Color(0xFFF07A7A), Color(0xFF5FD3D3), Color(0xFF9AA0A6),
        )
    }
}
