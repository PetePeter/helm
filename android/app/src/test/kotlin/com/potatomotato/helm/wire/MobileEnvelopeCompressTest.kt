package com.potatomotato.helm.wire

import java.io.ByteArrayOutputStream
import java.util.zip.GZIPOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The compressed answer frame — mirrors the desktop's `encodeCompressed`. */
class MobileEnvelopeCompressTest {
    private fun packed(json: String): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(MobileEnvelope.GZIP_MARKER.toInt())
        GZIPOutputStream(out).use { it.write(json.toByteArray(Charsets.UTF_8)) }
        return out.toByteArray()
    }

    @Test
    fun `the compress flag rides last and only when asked`() {
        assertEquals(
            """{"v":1,"t":"call","id":"c1","method":"plan_summary","compress":true}""",
            String(MobileEnvelope.encodeCall("c1", "plan_summary", compress = true), Charsets.UTF_8),
        )
        assertTrue(!String(MobileEnvelope.encodeCall("c1", "plan_summary"), Charsets.UTF_8).contains("compress"))
    }

    @Test
    fun `a compressed result inflates to the same record`() {
        val record = MobileEnvelope.decode(packed("""{"v":1,"t":"result","id":"c1","result":[1,2,3]}"""))
        assertTrue(record is MobileRecord.Result)
        assertEquals("c1", (record as MobileRecord.Result).id)
    }

    @Test
    fun `an inflated record may exceed the frame cap`() {
        val big = "x".repeat(MobileEnvelope.MAX_ENVELOPE_BYTES + 10)
        val frame = packed("""{"v":1,"t":"result","id":"c1","result":"$big"}""")
        assertTrue(frame.size < MobileEnvelope.MAX_ENVELOPE_BYTES)
        assertTrue(MobileEnvelope.decode(frame) is MobileRecord.Result)
    }

    @Test
    fun `garbage after the marker and nested frames are dropped`() {
        assertNull(MobileEnvelope.decode(byteArrayOf(MobileEnvelope.GZIP_MARKER, 1, 2, 3)))
        val nested = String(packed("{}"), Charsets.ISO_8859_1)
        assertNull(MobileEnvelope.decode(packed(nested)))
    }
}
