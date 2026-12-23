package com.potatomotato.helm.ui.components

import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp
import com.potatomotato.helm.ui.theme.HelmColors

/**
 * The app's one line-art icon set: 24-unit grid, 2-unit round-capped stroke,
 * no fills. Drawn in Txt and tinted by `Icon`, so a button's content colour
 * is the icon colour. Path data mirrors the approved HTML mockup.
 */
object HelmIcons {
    val Plus = icon("Plus", "M12 5v14M5 12h14")
    val Expand = icon("Expand", "M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7")
    val Collapse = icon("Collapse", "M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7")
    val OpenExternal = icon(
        "OpenExternal",
        "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
    )
    val Close = icon("Close", "M6 6l12 12M18 6L6 18")
    val Terminal = icon("Terminal", "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM7 9l3 3-3 3M13 15h4")
    val Chat = icon("Chat", "M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z")
    val Mic = icon("Mic", "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3")
    val Phone = icon(
        "Phone",
        "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z",
    )
    val Send = icon("Send", "M12 19V5M6 11l6-6 6 6")
    val ArrowDown = icon("ArrowDown", "M12 5v14M6 13l6 6 6-6")
    val Camera = icon("Camera", "M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM12 10a3.5 3.5 0 1 1 0 7a3.5 3.5 0 1 1 0-7z")
    val Image = icon("Image", "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 16l5-5 4 4 2-2 5 5M15 8.5h.01")
    val File = icon("File", "M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5")
    val Attach = icon("Attach", "M20 11l-8 8a5 5 0 0 1-7-7l8-8a3.5 3.5 0 0 1 5 5l-8 8a2 2 0 0 1-3-3l7-7")

    // Session / row actions.
    val Pencil = icon("Pencil", "M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16zM13.5 6.5l4 4")
    val Trash = icon("Trash", "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3")
    val Archive = icon("Archive", "M3 4h18v4H3zM5 8v12h14V8M9 12h6")
    val Download = icon("Download", "M12 4v11M7 10l5 5 5-5M5 20h14")
    val Copy = icon("Copy", "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1")
    val Person = icon("Person", "M12 4a4 4 0 1 1 0 8a4 4 0 1 1 0-8zM4 21a8 8 0 0 1 16 0")
    val Stack = icon("Stack", "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5")
    val Wrench = icon("Wrench", "M14.5 6.5a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.5-7.5a4 4 0 0 1-2-2zM14.5 6.5a4 4 0 0 1 5-3l-2.5 2.5 1 2 2 1 2.5-2.5a4 4 0 0 1-3 5")
    val Eraser = icon("Eraser", "M8 20h12M5 15l9-9 5 5-8 8H8z M10 10l5 5")
    val Shuffle = icon("Shuffle", "M16 4h4v4M4 20L20 4M20 16v4h-4M15 15l5 5M4 4l5 5")
    val Stop = icon("Stop", "M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z")
    val Clock = icon("Clock", "M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18zM12 7v5l3 2")
    val Snowflake = icon("Snowflake", "M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7M9 4l3 2 3-2M9 20l3-2 3 2")
    val Spark = icon("Spark", "M12 3l2 7 7 2-7 2-2 7-2-7-7-2 7-2z")
    val ChevronLeft = icon("ChevronLeft", "M15 6l-6 6 6 6")
    val ChevronRight = icon("ChevronRight", "M9 6l6 6-6 6")
    val Pause = icon("Pause", "M9 6v12M15 6v12")
    val Play = icon("Play", "M8 5l11 7-11 7z")
    val Check = icon("Check", "M5 12l5 5 9-10")
    val More = icon("More", "M5 12h.01M12 12h.01M19 12h.01")
    val Undo = icon("Undo", "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3")
    val Speaker = icon("Speaker", "M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6")
    val Megaphone = icon("Megaphone", "M4 10v4h3l9 5V5l-9 5zM19 9.5a3.5 3.5 0 0 1 0 5")
    val SkipForward = icon("SkipForward", "M5 6l7 6-7 6M13 6l7 6-7 6")
    val Split = icon("Split", "M4 5h16v14H4zM12 5v14")

    private fun icon(name: String, pathData: String): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f)
            .addPath(
                pathData = addPathNodes(pathData),
                stroke = SolidColor(HelmColors.Txt),
                strokeLineWidth = 2f,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            )
            .build()
}
