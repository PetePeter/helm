package com.potatomotato.helm.save

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** The default-app handler is chosen by MIME, so each artifact kind must name its own. */
class ExternalViewTest {

    @Test
    fun `markdown opens as markdown`() {
        assertEquals(ExternalView.Target("Report.md", "text/markdown"), ExternalView.forArtifact("Report", "markdown"))
    }

    @Test
    fun `html opens as html`() {
        assertEquals(ExternalView.Target("Page.html", "text/html"), ExternalView.forArtifact("Page", "html"))
    }

    @Test
    fun `a compaction transcript opens as plain text`() {
        assertEquals("text/plain", ExternalView.forArtifact("Compact", "compact").mimeType)
    }

    @Test
    fun `a title cannot escape the cache folder`() {
        val name = ExternalView.forArtifact("../../etc/passwd", "markdown").filename
        assertFalse(name.contains('/'))
        assertFalse(name.startsWith("."))
    }

    @Test
    fun `a blank title still names a file`() {
        assertEquals("artifact.html", ExternalView.forArtifact("  ", "html").filename)
    }
}
