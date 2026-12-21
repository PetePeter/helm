package com.potatomotato.helm.wire

import org.json.JSONObject

internal const val MAX_INK_BATCH_POINTS = 128
internal const val MAX_ISSUE_TITLE_LENGTH = 200

data class InkPoint(val x: Float, val y: Float)
data class InkStroke(val box: Boolean, val points: List<InkPoint>)
data class InkBatch(val id: String, val offset: Int, val points: List<InkPoint>)

data class InkFrame(
    val id: String, val width: Int, val height: Int, val frozen: Boolean,
    val color: String, val strokes: List<InkStroke>,
) {
    fun point(x: Float, y: Float, displayWidth: Int, displayHeight: Int) = InkPoint(
        (x / displayWidth).coerceIn(0f, 1f) * width,
        (y / displayHeight).coerceIn(0f, 1f) * height,
    )

    companion object {
        fun decode(state: JSONObject, width: Int, height: Int): InkFrame? {
            val id = state.optJSONObject("attachment")?.opt("frameId") as? String ?: return null
            // A preview of uncaptured HTML/MD is addressed by the step id; Helm adopts that
            // exact snapshot as the step's frame on the first stroke, so it is inkable too.
            if (id.isBlank() || width !in 1..32768 || height !in 1..32768) return null
            val ink = state.optJSONObject("ink")
            val color = ink?.optString("color") ?: "#ff3b8d"
            if (!Regex("#[0-9a-fA-F]{6}").matches(color)) return null
            val raw = ink?.optJSONArray("strokes")
            val count = raw?.length() ?: 0
            if (count > 500) return null
            val strokes = List(count) { index ->
                val stroke = raw?.optJSONObject(index) ?: return null
                val points = stroke.optJSONArray("points") ?: return null
                val tool = stroke.optString("tool")
                if (tool !in listOf("pen", "box") || points.length() !in 1..5000 ||
                    (tool == "box" && points.length() != 2)) return null
                InkStroke(tool == "box", List(points.length()) { i ->
                    val p = points.optJSONObject(i) ?: return null
                    val x = p.optDouble("x").toFloat()
                    val y = p.optDouble("y").toFloat()
                    if (x !in 0f..32768f || y !in 0f..32768f) return null
                    InkPoint(x, y)
                })
            }
            return InkFrame(id, width, height, state.optBoolean("frozen"), color, strokes)
        }
    }
}
