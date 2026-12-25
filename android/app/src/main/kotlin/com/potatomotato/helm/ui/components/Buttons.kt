package com.potatomotato.helm.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import com.potatomotato.helm.ui.theme.HelmRadius
import androidx.compose.material3.Text
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.Dp
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.potatomotato.helm.ui.theme.HelmSpacing
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clip
import com.potatomotato.helm.ui.theme.HelmColors
import com.potatomotato.helm.ui.theme.HelmSize

/**
 * The mockup has exactly two button shapes, and every screen uses them. They
 * live here so "the loud one" and "the quiet one" are one definition rather
 * than per-screen guesswork.
 *
 * Both are full width: every primary action in the mockup sits in the lower
 * third, spanning the gutters, for one-handed reach.
 */

/** The loud one — accent fill, near-black label. One per screen at most. */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    /** Disabled because its work is under way: the text says so and must be easy to read. */
    working: Boolean = false,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.fillMaxWidth(),
        colors = ButtonDefaults.buttonColors(
            containerColor = HelmColors.Accent,
            contentColor = HelmColors.OnAccent,
            // Disabled is the accent held back, not a new grey: the button must
            // read as the same control, temporarily not offered.
            disabledContainerColor = HelmColors.Surface2,
            disabledContentColor = if (working) HelmColors.Txt else HelmColors.Faint,
        ),
    ) {
        Text(text = text)
    }
}

/** The quiet one — transparent, hairline border, dim label. Never a fill. */
@Composable
fun GhostButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentColor: Color = HelmColors.Dim,
    /** Toolbar rows: one line of text and tight side padding, so equal-width buttons fit. */
    compact: Boolean = false,
) {
    OutlinedButton(
        onClick = onClick,
        modifier = modifier.fillMaxWidth(),
        enabled = enabled,
        border = BorderStroke(HelmSize.Hairline, HelmColors.Line),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = contentColor, disabledContentColor = HelmColors.Faint),
        contentPadding = if (compact) PaddingValues(horizontal = HelmSpacing.Sm) else ButtonDefaults.ContentPadding,
    ) {
        Text(text = text, maxLines = if (compact) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
    }
}

/** Accent = the loud lime circle; Surface = the quiet grey one. */
enum class CircleStyle { Accent, Surface }

/**
 * The round one — every circle button in the app draws through here, so a
 * lime circle means the same thing on every screen. Visual only: [modifier]
 * carries the gesture, because the composer's circles need press/hold/slide
 * handling a plain click cannot express. [HelmIconButton] is the tap case.
 *
 * Disabled is Surface2 + hairline with a Dim icon — never a half-opacity accent,
 * and never Faint, which vanishes against Surface2 and reads as a layout hole.
 */
@Composable
fun HelmCircle(
    icon: ImageVector,
    contentDescription: String,
    modifier: Modifier = Modifier,
    style: CircleStyle = CircleStyle.Accent,
    enabled: Boolean = true,
    size: Dp = HelmSize.MicButton,
) {
    val accent = enabled && style == CircleStyle.Accent
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(if (accent) HelmColors.Accent else HelmColors.Surface2)
            .then(if (accent) Modifier else Modifier.border(HelmSize.Hairline, HelmColors.Line, CircleShape)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = when {
                accent -> HelmColors.OnAccent
                enabled -> HelmColors.Txt
                else -> HelmColors.Dim
            },
            modifier = Modifier.size(size * ICON_RATIO),
        )
    }
}

/** [HelmCircle] with a plain tap. */
@Composable
fun HelmIconButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    style: CircleStyle = CircleStyle.Accent,
    enabled: Boolean = true,
    size: Dp = HelmSize.MicButton,
) {
    HelmCircle(
        icon = icon,
        contentDescription = contentDescription,
        modifier = modifier.clip(CircleShape).clickable(enabled = enabled, onClick = onClick),
        style = style,
        enabled = enabled,
        size = size,
    )
}

/** Icon fills just over half the circle — big enough to read, room for the ring. */
private const val ICON_RATIO = 0.55f

/** Outline reads as a setting (selected = accent ring); Fill reads as a mode (selected = accent body). */
enum class ChipStyle { Outline, Fill }

/**
 * The oblong one — every pill toggle draws through here. [onClick] null means
 * the caller's [modifier] carries its own gesture (press-and-hold talk).
 */
@Composable
fun HelmChip(
    text: String,
    selected: Boolean,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
    style: ChipStyle = ChipStyle.Outline,
    selectedColor: Color = HelmColors.Accent,
    textDecoration: TextDecoration? = null,
    contentPadding: PaddingValues = PaddingValues(horizontal = HelmSpacing.Md, vertical = HelmSpacing.Sm),
) {
    val shape = RoundedCornerShape(HelmRadius.Pill)
    val textColor = when {
        style == ChipStyle.Fill && selected -> HelmColors.OnAccent
        style == ChipStyle.Fill -> HelmColors.Txt
        selected -> selectedColor
        else -> HelmColors.Dim
    }
    Text(
        text = text,
        color = textColor,
        style = MaterialTheme.typography.labelLarge,
        textDecoration = textDecoration,
        textAlign = TextAlign.Center,
        maxLines = 1,
        modifier = modifier
            .clip(shape)
            .then(
                when (style) {
                    ChipStyle.Fill -> Modifier.background(if (selected) selectedColor else HelmColors.Surface2)
                    ChipStyle.Outline -> Modifier.border(HelmSize.Hairline, if (selected) selectedColor else HelmColors.Line, shape)
                },
            )
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(contentPadding),
    )
}
