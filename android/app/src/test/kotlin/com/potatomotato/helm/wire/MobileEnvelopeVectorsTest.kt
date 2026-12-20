package com.potatomotato.helm.wire

import com.potatomotato.helm.fromHex
import com.potatomotato.helm.loadFixture
import com.potatomotato.helm.toHex
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The application records, pinned to the desktop's committed vectors.
 *
 * Framing and the handshake already agree byte for byte; this is the last layer
 * where the two languages must read each other, and like the others it fails
 * silently when it drifts — a mistyped key name is an app that connects, says
 * nothing and never explains why. So nothing here is hand-copied: every expected
 * byte comes from `tests/fixtures/mobile-envelope-vectors.json`, read in place.
 *
 * Both directions are covered. The phone only ENCODES calls (every inbound
 * record is one, by the gate's design), so encode conformance is asserted on the
 * phone-to-helm cases and decode conformance on all of them.
 */
class MobileEnvelopeVectorsTest {
    private val vectors: JSONObject = loadFixture("mobile-envelope-vectors.json")

    @Test
    fun `constants match the desktop format header`() {
        val format = vectors.getJSONObject("format")
        assertEquals(format.getInt("version"), MobileEnvelope.VERSION)
        assertEquals(format.getInt("maxEnvelopeBytes"), MobileEnvelope.MAX_ENVELOPE_BYTES)
    }

    @Test
    fun `every vector decodes to the record the desktop meant`() {
        forEachCase { name, direction, bytes, json ->
            val record = MobileEnvelope.decode(bytes)
                ?: throw AssertionError("$name ($direction): must decode")

            // The vector carries the canonical JSON alongside the bytes; re-reading
            // the decoded record against it proves the FIELDS were understood, not
            // merely that the payload parsed.
            val expected = JSONObject(json)
            when (record) {
                is MobileRecord.Walkthrough -> {
                    assertEquals(name, expected.getString("walkthroughId"), record.walkthroughId)
                    assertEquals(name, expected.getInt("index"), record.index)
                }
                is MobileRecord.Call -> {
                    assertEquals(name, expected.getString("id"), record.id)
                    assertEquals(name, expected.getString("method"), record.method)
                    val interruption = expected.optJSONObject("interruption")?.let { raw ->
                        val queued = raw.getJSONArray("queuedReplies")
                        MobileCallInterruption(
                            text = raw.getString("text"),
                            characterOffset = (raw.opt("characterOffset") as? Number)?.toInt(),
                            queuedReplies = List(queued.length()) { queued.getString(it) },
                        )
                    }
                    assertEquals(name, interruption, record.interruption)
                }

                is MobileRecord.Result -> {
                    assertEquals(name, expected.getString("id"), record.id)
                    assertEquals(name, expected.isNull("result"), record.result == null)
                }

                is MobileRecord.Failure -> {
                    val error = expected.getJSONObject("error")
                    assertEquals(name, expected.getString("id"), record.id)
                    assertEquals(name, error.getInt("code"), record.code)
                    assertEquals(name, error.getString("message"), record.message)
                }

                is MobileRecord.Chat -> {
                    assertEquals(name, expected.getString("sessionId"), record.sessionId)
                    assertEquals(name, expected.getString("sessionName"), record.sessionName)
                    assertEquals(name, expected.getString("text"), record.text)
                    assertEquals(name, expected.getLong("at"), record.at)
                    val filePath = if (expected.has("filePath")) expected.getString("filePath") else null
                    assertEquals(name, filePath, record.filePath)
                    assertEquals(name, expected.optBoolean("voice", false), record.voice)
                }

                // `cases` holds only the UTF-8 JSON records; the binary blob
                // records have their own fixture array and their own test below.
                is MobileRecord.Blob -> throw AssertionError("$name: a JSON case decoded as a blob")

                is MobileRecord.Lan -> {
                    val addresses = expected.getJSONArray("addresses")
                    assertEquals(name, addresses.length(), record.addresses.size)
                    for (index in 0 until addresses.length()) {
                        assertEquals(name, addresses.getString(index), record.addresses[index])
                    }
                }

                is MobileRecord.Changes -> {
                    assertEquals(name, expected.getString("kind"), record.kind)
                    assertEquals(name, expected.getLong("seq"), record.seq)
                }
            }
        }
    }

    @Test
    fun `the phone re-encodes every call vector byte for byte`() {
        var calls = 0
        forEachCase { name, direction, bytes, json ->
            if (direction != "phone-to-helm") return@forEachCase
            calls++

            val source = JSONObject(json)
            val params = if (source.has("params")) {
                val raw = source.getJSONObject("params")
                // Key ORDER is the whole point, and org.json does not preserve it —
                // take the order from the canonical JSON text itself.
                orderedKeys(json).associateWithTo(LinkedHashMap()) { raw.getString(it) }
            } else {
                null
            }
            val interruption = source.optJSONObject("interruption")?.let { raw ->
                val queued = raw.getJSONArray("queuedReplies")
                MobileCallInterruption(
                    text = raw.getString("text"),
                    characterOffset = (raw.opt("characterOffset") as? Number)?.toInt(),
                    queuedReplies = List(queued.length()) { queued.getString(it) },
                )
            }

            val produced = MobileEnvelope.encodeCall(
                id = source.getString("id"),
                method = source.getString("method"),
                params = params,
                interruption = interruption,
            )
            assertEquals(name, bytes.toHex(), produced.toHex())
        }
        assertTrue("the fixture must carry phone-to-helm calls", calls > 0)
    }

    /**
     * The binary download reply. Asserting the DECODED fields rather than the
     * hex is what makes this a contract: a byte comparison would pass on a
     * decoder that never ran, and an attachment that silently fails to decode is
     * a file the user watches never arrive.
     */
    @Test
    fun `every blob vector decodes to the exact raw bytes`() {
        val blobs = vectors.getJSONArray("blobs")
        assertTrue("the fixture must carry blob cases", blobs.length() > 0)

        for (i in 0 until blobs.length()) {
            val case = blobs.getJSONObject(i)
            val name = case.getString("name")
            val record = MobileEnvelope.decode(case.getString("bytesHex").fromHex())
                ?: throw AssertionError("$name: must decode")
            assertTrue("$name: must decode as a blob", record is MobileRecord.Blob)
            record as MobileRecord.Blob

            assertEquals(name, case.getString("id"), record.id)
            assertEquals(name, case.getString("filename"), record.filename)
            assertEquals(name, case.getString("mimeType"), record.mimeType)
            assertEquals(name, case.getString("bodyHex"), record.bytes.toHex())
            assertEquals(name, case.optBoolean("eof", false), record.eof)
            if (case.has("offset")) assertEquals(name, case.getLong("offset"), record.offset ?: -1L)
            if (case.has("total")) assertEquals(name, case.getLong("total"), record.total ?: -1L)
        }
    }

    /**
     * The upload half (protocol 4): the phone ENCODES these, so this is a byte
     * comparison — the desktop's committed bytes are what the PC's
     * decodeBlobResult will read, and a key-order or header drift here is a
     * photo that crosses the link looking complete and lands corrupt. The frame
     * is deliberately identical to a download blob; the `uploads` array pins
     * that equivalence rather than trusting it.
     */
    @Test
    fun `the phone re-encodes every upload vector byte for byte`() {
        val uploads = vectors.getJSONArray("uploads")
        assertTrue("the fixture must carry upload cases", uploads.length() > 0)

        for (i in 0 until uploads.length()) {
            val case = uploads.getJSONObject(i)
            val name = case.getString("name")
            val produced = MobileEnvelope.encodeBlobUpload(
                id = case.getString("id"),
                filename = case.getString("filename"),
                mimeType = case.getString("mimeType"),
                offset = case.getLong("offset"),
                total = case.getLong("total"),
                eof = case.optBoolean("eof", false),
                bytes = case.getString("bodyHex").fromHex(),
            )
            assertEquals(name, case.getString("bytesHex"), produced.toHex())
        }
    }

    /** An upload slice survives its own round trip: encode, then read it back. */
    @Test
    fun `an encoded upload slice decodes back to the same record`() {
        val bytes = byteArrayOf(0x00, 0x7b, (0xff).toByte(), 0x10)
        val frame = MobileEnvelope.encodeBlobUpload(
            id = "u9", filename = "photo.jpg", mimeType = "image/jpeg",
            offset = 5, total = 9, eof = true, bytes = bytes,
        )
        val record = MobileEnvelope.decode(frame)
        assertTrue("must decode as a blob", record is MobileRecord.Blob)
        record as MobileRecord.Blob
        assertEquals("u9", record.id)
        assertEquals("photo.jpg", record.filename)
        assertEquals("image/jpeg", record.mimeType)
        assertEquals(bytes.toHex(), record.bytes.toHex())
        assertEquals(5L, record.offset)
        assertEquals(9L, record.total)
        assertTrue(record.eof)
    }

    /**
     * The marker is the whole reason both codecs can dispatch on one byte. A
     * blob whose BODY starts with '{' must still be read as a blob.
     */
    @Test
    fun `a truncated blob is refused rather than reported as a short slice`() {
        val whole = vectors.getJSONArray("blobs").getJSONObject(0).getString("bytesHex").fromHex()
        assertNull(MobileEnvelope.decode(whole.copyOfRange(0, whole.size - 1)))
        // Garbage after a valid marker is not a record either.
        assertNull(MobileEnvelope.decode(byteArrayOf(MobileEnvelope.BLOB_MARKER, 1, 0, 3, 0x7b, 0x7d, 0x21)))
    }

    @Test
    fun `every reject vector decodes to nothing`() {
        val rejects = vectors.getJSONArray("rejects")
        assertTrue("the fixture must carry reject cases", rejects.length() > 0)

        for (i in 0 until rejects.length()) {
            val case = rejects.getJSONObject(i)
            assertNull(
                "${case.getString("name")}: ${case.getString("reason")}",
                MobileEnvelope.decode(case.getString("bytesHex").fromHex()),
            )
        }
    }

    @Test
    fun `an envelope past the cap is refused before it is parsed`() {
        val huge = ByteArray(MobileEnvelope.MAX_ENVELOPE_BYTES + 1) { '{'.code.toByte() }
        assertNull(MobileEnvelope.decode(huge))
        assertNull(MobileEnvelope.decode(ByteArray(0)))
    }

    /** Param keys in the order the canonical JSON text writes them. */
    private fun orderedKeys(json: String): List<String> {
        val params = json.substringAfter("\"params\":{")
        val boundedParams = if (params.contains("},\"interruption\"")) {
            params.substringBefore("},\"interruption\"")
        } else {
            params.substringBeforeLast("}")
        }
        return Regex("\"([^\"]+)\":").findAll(boundedParams).map { it.groupValues[1] }.toList()
    }

    private fun forEachCase(body: (name: String, direction: String, bytes: ByteArray, json: String) -> Unit) {
        val cases = vectors.getJSONArray("cases")
        assertTrue("the fixture must carry cases", cases.length() > 0)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            body(
                case.getString("name"),
                case.getString("direction"),
                case.getString("bytesHex").fromHex(),
                case.getString("json"),
            )
        }
    }
}
