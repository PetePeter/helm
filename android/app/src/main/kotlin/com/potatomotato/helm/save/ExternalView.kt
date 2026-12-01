package com.potatomotato.helm.save

/**
 * How an artifact body is handed to the phone's default app: the file name it
 * is written under and the MIME type the VIEW intent carries. The type is what
 * picks the handler, so markdown must say markdown and HTML must say HTML.
 * Pure so it tests on the JVM.
 */
object ExternalView {

    data class Target(val filename: String, val mimeType: String)

    fun forArtifact(title: String, kind: String): Target {
        val (extension, mime) = when (kind) {
            "html" -> "html" to "text/html"
            "compact" -> "txt" to "text/plain"
            else -> "md" to "text/markdown"
        }
        return Target("${safeStem(title)}.$extension", mime)
    }

    /** Path separators and shell-hostile characters out; never empty. */
    private fun safeStem(title: String): String =
        title.trim()
            .replace(Regex("[^A-Za-z0-9 ._-]"), "_")
            .trim('.', ' ')
            .take(MAX_STEM)
            .ifBlank { "artifact" }

    private const val MAX_STEM = 80
}
