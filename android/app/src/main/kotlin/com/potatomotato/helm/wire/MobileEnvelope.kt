package com.potatomotato.helm.wire

import org.json.JSONArray
import org.json.JSONObject

/**
 * MobileEnvelope — the phone's half of the application record codec.
 *
 * THIS CROSSES THE WIRE. The desktop encoder is `src/mobile/mobile-envelope.ts`,
 * the two sides were built without ever meeting, and both are pinned to the
 * committed vectors at `tests/fixtures/mobile-envelope-vectors.json`. Changing a
 * field name, a key order or a type here is a wire break.
 *
 * Two rules carry the whole design:
 *
 * KEY ORDER IS PART OF THE FORMAT, so encoding is written by hand rather than
 * handed to [JSONObject]. org.json stores keys in a hash map and will happily
 * emit them in an order the desktop never produces; a JSON object is unordered
 * by spec, but byte-identical conformance vectors are not.
 *
 * DECODING NEVER THROWS. A malformed record from a paired-but-buggy desktop —
 * or from a newer protocol version — is dropped and returns null. Anything else
 * would let one bad payload take down a link that is otherwise healthy.
 */
object MobileEnvelope {

    /** Bumped only for a breaking change to these records. */
    const val VERSION = 1

    /**
     * Refuse absurd records before allocating anything. 1 MiB of JSON is already
     * four times the BLE framing cap, so anything larger is a bug or an attack.
     */
    const val MAX_ENVELOPE_BYTES = 1024 * 1024

    /**
     * Encode one call.
     *
     * Param VALUES are typed — string, integer or boolean — because the desktop's
     * tool schemas are typed and its dispatcher checks `typeof`. `session_read_terminal`
     * is the case that forced it: `lines` is a number there, and a quoted "200"
     * is not rejected, it is silently IGNORED and the call quietly returns the
     * default tail. A wrong answer that looks right is the worst failure this
     * link can produce, so the codec carries the type rather than hoping.
     *
     * This is NOT a wire break: the desktop decoder types `params` as `unknown`
     * and JSON-parses it, and every committed vector has string-only params, so
     * those re-encode byte for byte. Key ORDER is still part of the format.
     *
     * Pass a [LinkedHashMap] (or any ordered map) — iteration order becomes wire
     * order.
     */
    fun encodeCall(
        id: String,
        method: String,
        params: Map<String, Any>? = null,
        interruption: MobileCallInterruption? = null,
        compress: Boolean = false,
    ): ByteArray {
        val json = StringBuilder()
        json.append("{\"v\":").append(VERSION)
        json.append(",\"t\":\"call\"")
        json.append(",\"id\":").appendJsonString(id)
        json.append(",\"method\":").appendJsonString(method)
        if (params != null) {
            json.append(",\"params\":{")
            params.entries.forEachIndexed { index, (key, value) ->
                if (index > 0) json.append(',')
                json.appendJsonString(key).append(':').appendJsonValue(value)
            }
            json.append('}')
        }
        interruption?.let { report ->
            json.append(",\"interruption\":{\"text\":").appendJsonString(report.text)
            report.characterOffset?.let { json.append(",\"characterOffset\":").append(it) }
            json.append(",\"queuedReplies\":[")
            report.queuedReplies.forEachIndexed { index, reply ->
                if (index > 0) json.append(',')
                json.appendJsonString(reply)
            }
            json.append("]}")
        }
        // Last, and only when asked: "this phone can inflate a GZIP_MARKER answer".
        if (compress) json.append(",\"compress\":true")
        json.append('}')
        return json.toString().toByteArray(Charsets.UTF_8)
    }

    /**
     * Encode one UPLOAD slice (protocol 4, phone -> Helm).
     *
     * The frame is BYTE-IDENTICAL to the download blob the desktop already
     * decodes — same marker, same header key order (v, t, id, filename,
     * mimeType, size, then version/offset/total/eof when present). That
     * equivalence is the design: the PC needed no second decoder, and the
     * committed `uploads` vectors pin these bytes on both sides. Only `id`
     * changes meaning — it names an upload slot, not a call awaiting a result;
     * nothing is ever settled against it.
     *
     * [offset] and [total] are always sent for a slice, and [eof] always — an
     * upload with no bounds is not an upload, so the defaults of the download
     * path (omit-when-null) do not apply here.
     */
    fun encodeBlobUpload(
        id: String,
        filename: String,
        mimeType: String,
        offset: Long,
        total: Long,
        eof: Boolean,
        bytes: ByteArray,
    ): ByteArray {
        val header = StringBuilder()
        header.append("{\"v\":").append(VERSION)
        header.append(",\"t\":\"blob\"")
        header.append(",\"id\":")
        header.appendJsonString(id)
        header.append(",\"filename\":")
        header.appendJsonString(filename)
        header.append(",\"mimeType\":")
        header.appendJsonString(mimeType)
        header.append(",\"size\":").append(bytes.size)
        header.append(",\"offset\":").append(offset)
        header.append(",\"total\":").append(total)
        header.append(",\"eof\":").append(if (eof) "true" else "false")
        header.append('}')

        val headerBytes = header.toString().toByteArray(Charsets.UTF_8)
        require(headerBytes.size <= 0xffff) {
            "blob header of ${headerBytes.size} bytes exceeds the uint16 length prefix"
        }
        val out = ByteArray(BLOB_HEADER_PREFIX_BYTES + headerBytes.size + bytes.size)
        out[0] = BLOB_MARKER
        out[1] = BLOB_RECORD_VERSION
        out[2] = ((headerBytes.size shr 8) and 0xff).toByte()
        out[3] = (headerBytes.size and 0xff).toByte()
        headerBytes.copyInto(out, BLOB_HEADER_PREFIX_BYTES)
        bytes.copyInto(out, BLOB_HEADER_PREFIX_BYTES + headerBytes.size)
        return out
    }

    /**
     * First byte of a binary blob record — a download reply inbound, an upload
     * slice outbound under protocol 4. Never '{' (0x7b), so a reader tells a
     * blob from a JSON record by ONE byte and neither codec has to guess.
     */
    const val BLOB_MARKER: Byte = 0xb1.toByte()

    /**
     * A compressed answer: this byte, then gzip of one whole JSON record. Sent
     * only to a call that asked with `compress: true` (desktop
     * `encodeCompressed`). The inner record must be plain JSON — never another
     * compressed frame or a blob.
     */
    const val GZIP_MARKER: Byte = 0xb2.toByte()

    /** A compressed frame may inflate past the frame cap, but not without bound. */
    const val MAX_INFLATED_BYTES = 16 * 1024 * 1024

    private fun inflate(payload: ByteArray): ByteArray? = try {
        java.util.zip.GZIPInputStream(payload.inputStream(1, payload.size - 1)).use { input ->
            val out = java.io.ByteArrayOutputStream(payload.size * 4)
            val buffer = ByteArray(16 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (out.size() + read > MAX_INFLATED_BYTES) return null
                out.write(buffer, 0, read)
            }
            out.toByteArray()
        }
    } catch (_: Exception) {
        null
    }

    /** Bumped only for a breaking change to the binary layout. */
    const val BLOB_RECORD_VERSION: Byte = 1

    /** marker | version | uint16be header length. */
    private const val BLOB_HEADER_PREFIX_BYTES = 4

    /** Parse one record, or null for anything this build does not understand. */
    fun decode(payload: ByteArray): MobileRecord? {
        if (payload.isEmpty() || payload.size > MAX_ENVELOPE_BYTES) return null
        if (payload[0] == BLOB_MARKER) return decodeBlob(payload)
        // Inflated JSON may exceed the FRAME cap — that cap is about the wire,
        // and MAX_INFLATED_BYTES bounds the memory. JSON only inside: never a
        // nested compressed frame or a blob.
        if (payload[0] == GZIP_MARKER) return inflate(payload)?.let(::decodeJson)
        return decodeJson(payload)
    }

    private fun decodeJson(payload: ByteArray): MobileRecord? {
        // A ByteArray's own toString() is its object identity, never its text.
        val record = try {
            JSONObject(payload.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            // Not JSON, or JSON that is not an object — an array lands here too.
            return null
        }

        if (record.opt("v") != VERSION) return null

        return when (record.opt("t")) {
            "call" -> decodeCall(record)
            "result" -> decodeResult(record)
            "error" -> decodeFailure(record)
            "chat" -> decodeChat(record)
            "lan" -> decodeLan(record)
            "walkthrough_state" -> decodeWalkthrough(record)
            "changes" -> decodeChanges(record)
            else -> null
        }
    }

    private fun decodeWalkthrough(json: JSONObject): MobileRecord.Walkthrough? {
        val count = json.opt("count") as? Int ?: return null
        val index = json.opt("index") as? Int ?: return null
        val live = json.opt("liveIndex") as? Int
        val id = json.opt("walkthroughId") as? String ?: return null
        val session = json.opt("sessionId") as? String ?: return null
        val step = json.opt("stepId") as? String
        if (id.isBlank() || session.isBlank() || index !in 0..count || (live != null && live !in 0..count) ||
            (index == 0) != (step == null) || step?.isBlank() == true) return null
        val status = json.opt("status") as? String ?: return null
        val layout = json.opt("layout") as? String ?: return null
        if (status !in listOf("running", "paused", "ended") || layout !in listOf("frame", "slides", "sidebar")) return null
        val attachment = json.optJSONObject("attachment")
        val image = attachment?.takeIf { it.opt("mime") in listOf("image/jpeg", "image/png") }
            ?.opt("base64") as? String
        val width = attachment?.optInt("width") ?: 0
        val height = attachment?.optInt("height") ?: 0
        val aspect = if (width > 0 && height > 0) width.toFloat() / height else null
        val issues = json.optJSONArray("issues")
        // Older protocol-6 peers lack these commands. Keep their existing controls.
        val review = json.takeIf { it.opt("reviewActions") == true }
        val recap = review?.optJSONObject("recap")
        return MobileRecord.Walkthrough(
            id, session, step, json.opt("title") as? String ?: return null,
            json.opt("label") as? String ?: return null, json.opt("caption") as? String ?: return null,
            index, count, live, json.opt("following") as? Boolean, status, layout,
            json.opt("waiting") as? Boolean ?: return null, json.optBoolean("queued"), image, aspect,
            if (image != null) InkFrame.decode(json, width, height) else null,
            json.opt("notice") == "undo_unfrozen",
            json.opt("outcome") as? String ?: "pending", json.opt("verdict") as? String,
            (json.opt("description") as? String).orEmpty().take(2000),
            note = (json.opt("note") as? String).orEmpty().take(4000),
            reviewActions = review != null,
            question = review?.optJSONObject("question")?.let { q ->
                val options = q.optJSONArray("options") ?: return@let null
                val choices = (0 until minOf(options.length(), 8)).mapNotNull {
                    (options.opt(it) as? String)?.take(160)?.takeIf(String::isNotBlank)
                }
                if (choices.isEmpty() || choices.distinct().size != choices.size) return@let null
                val questionId = (q.opt("id") as? String)?.takeIf(String::isNotBlank) ?: return@let null
                val prompt = q.opt("question") as? String ?: return@let null
                MobileRecord.WalkthroughQuestion(questionId.take(160), prompt.take(512), choices)
            },
            frames = review?.optJSONArray("frames")?.let { frames ->
                (0 until minOf(frames.length(), 16)).mapNotNull { i ->
                    val frame = frames.optJSONObject(i) ?: return@mapNotNull null
                    val target = frame.opt("frameId") as? String ?: return@mapNotNull null
                    if (target.isBlank()) return@mapNotNull null
                    MobileRecord.WalkthroughFrame(target, (frame.opt("label") as? String).orEmpty().take(160))
                }
            }.orEmpty(),
            before = (recap?.opt("before") as? String)?.take(160),
            after = (recap?.opt("after") as? String)?.take(160),
            canSkip = recap?.opt("canSkip") == true,
            skipped = recap?.opt("skipped") == true,
            steps = review?.optJSONArray("steps")?.let { rows ->
                (0 until minOf(rows.length(), count)).mapNotNull { i ->
                    val row = rows.optJSONObject(i) ?: return@mapNotNull null
                    val target = row.opt("id") as? String ?: return@mapNotNull null
                    if (target.isBlank()) return@mapNotNull null
                    MobileRecord.WalkthroughStep(i + 1, target, (row.opt("label") as? String).orEmpty().take(160),
                        row.opt("verdict") as? String ?: row.optString("outcome", "pending"))
                }
            }.orEmpty(),
            issues = issues?.let { array ->
                (0 until array.length()).mapNotNull { i ->
                    val issue = array.optJSONObject(i) ?: return@mapNotNull null
                    val planId = issue.opt("planId") as? String ?: return@mapNotNull null
                    if (planId.isBlank()) return@mapNotNull null
                    val label = (issue.opt("label") as? String) ?: planId
                    MobileRecord.WalkthroughIssue(planId, label.take(512))
                }
            }.orEmpty(),
        )
    }

    /** Type-checked like every other key: a numeric kind or a missing seq is malformed. */
    private fun decodeChanges(record: JSONObject): MobileRecord.Changes? {
        val kind = record.string("kind") ?: return null
        val seq = record.opt("seq") as? Number ?: return null
        return MobileRecord.Changes(kind, seq.toLong())
    }

    /**
     * An absent `addresses` is malformed; an EMPTY one is a valid instruction.
     * A non-string entry fails the whole record rather than being skipped — a
     * partially-understood address list is worse than none.
     */
    private fun decodeLan(record: JSONObject): MobileRecord.Lan? {
        val array = record.opt("addresses") as? JSONArray ?: return null
        val addresses = ArrayList<String>(array.length())
        for (index in 0 until array.length()) {
            addresses.add(array.opt(index) as? String ?: return null)
        }
        return MobileRecord.Lan(addresses)
    }

    /**
     * One binary download reply:
     *
     *   byte 0      [BLOB_MARKER]
     *   byte 1      [BLOB_RECORD_VERSION]
     *   bytes 2..3  uint16be header length
     *   header      UTF-8 JSON, the same fixed key order as every other record
     *   rest        the RAW body
     *
     * The declared `size` is the authority on truncation. A body quietly shorter
     * than promised is precisely the corruption the slice loop above cannot see:
     * it would be appended, counted, and saved as a plausible broken file.
     */
    private fun decodeBlob(payload: ByteArray): MobileRecord.Blob? {
        if (payload.size < BLOB_HEADER_PREFIX_BYTES) return null
        if (payload[1] != BLOB_RECORD_VERSION) return null

        val headerLength = ((payload[2].toInt() and 0xff) shl 8) or (payload[3].toInt() and 0xff)
        val bodyStart = BLOB_HEADER_PREFIX_BYTES + headerLength
        if (payload.size < bodyStart) return null

        val header = try {
            JSONObject(String(payload, BLOB_HEADER_PREFIX_BYTES, headerLength, Charsets.UTF_8))
        } catch (_: Exception) {
            return null
        }
        if (header.opt("v") != VERSION || header.opt("t") != "blob") return null

        val id = header.string("id") ?: return null
        val filename = header.string("filename") ?: return null
        val mimeType = header.string("mimeType") ?: return null
        val body = payload.copyOfRange(bodyStart, payload.size)
        if ((header.opt("size") as? Number)?.toInt() != body.size) return null

        return MobileRecord.Blob(
            id = id,
            filename = filename,
            mimeType = mimeType,
            bytes = body,
            version = (header.opt("version") as? Number)?.toInt(),
            offset = (header.opt("offset") as? Number)?.toLong(),
            total = (header.opt("total") as? Number)?.toLong(),
            eof = header.opt("eof") == true,
        )
    }

    private fun decodeCall(record: JSONObject): MobileRecord.Call? {
        val id = record.string("id") ?: return null
        val method = record.string("method") ?: return null
        val interruption = if (record.has("interruption")) {
            decodeCallInterruption(record.opt("interruption") as? JSONObject ?: return null) ?: return null
        } else {
            null
        }
        val params = (record.opt("params") as? JSONObject)?.let { raw ->
            raw.keys().asSequence().associateWithTo(LinkedHashMap()) { raw.optString(it) }
        }
        return MobileRecord.Call(id, method, params, interruption)
    }

    private fun decodeCallInterruption(record: JSONObject): MobileCallInterruption? {
        val text = record.string("text") ?: return null
        val rawOffset = if (record.has("characterOffset")) record.opt("characterOffset") else null
        val offset = when (rawOffset) {
            null -> null
            is Number -> {
                val value = rawOffset.toLong()
                if (rawOffset.toDouble() != value.toDouble() || value !in 0..Int.MAX_VALUE.toLong()) return null
                value.toInt()
            }
            else -> return null
        }
        val queued = record.opt("queuedReplies") as? JSONArray ?: return null
        val replies = ArrayList<String>(queued.length())
        for (index in 0 until queued.length()) {
            replies += queued.opt(index) as? String ?: return null
        }
        return MobileCallInterruption(text, offset, replies)
    }

    private fun decodeResult(record: JSONObject): MobileRecord.Result? {
        val id = record.string("id") ?: return null
        if (!record.has("result")) return null
        // Left as the raw org.json value on purpose: the envelope says WHICH call
        // answered, and the caller that issued it knows the shape to expect.
        val value = record.opt("result")
        return MobileRecord.Result(id, if (value == JSONObject.NULL) null else value)
    }

    private fun decodeFailure(record: JSONObject): MobileRecord.Failure? {
        val id = record.string("id") ?: return null
        val error = record.opt("error") as? JSONObject ?: return null
        val code = error.opt("code") as? Number ?: return null
        val message = error.string("message") ?: return null
        return MobileRecord.Failure(id, code.toInt(), message)
    }

    private fun decodeChat(record: JSONObject): MobileRecord.Chat? {
        val sessionId = record.string("sessionId") ?: return null
        val sessionName = record.string("sessionName") ?: return null
        val text = record.string("text") ?: return null
        val at = record.opt("at") as? Number ?: return null
        return MobileRecord.Chat(
            sessionId = sessionId,
            sessionName = sessionName,
            text = text,
            at = at.toLong(),
            filePath = record.string("filePath"),
            voice = record.opt("voice") == true,
            // Type-checked, never coerced: a numeric `kind` is malformed, and
            // optString would turn it into a plausible-looking "7" that routes a
            // record away from the thread on the strength of a bug. The same rule
            // guards the artifact keys an artifact record rides with.
            kind = record.string("kind"),
            artifactId = record.string("artifactId"),
            title = record.string("title"),
            attachmentId = record.string("attachmentId"),
            filename = record.string("filename"),
            mimeType = record.string("mimeType"),
            // A size that is not a number is dropped rather than guessed: it
            // only drives a progress bar, and a wrong total there reads as a
            // stalled transfer.
            sizeBytes = (record.opt("sizeBytes") as? Number)?.toLong(),
            sha256 = record.string("sha256"),
            generatedMedia = record.opt("generatedMedia") == true,
            seq = (record.opt("seq") as? Number)?.toLong(),
            // Same non-coercion rule as every additive key: originId is only ever
            // a string, replay only ever a boolean. Anything else decodes as its
            // absent default rather than as a plausible lie.
            originId = record.string("originId"),
            replay = record.opt("replay") == true,
            deletes = (record.opt("deletes") as? Number)?.toLong(),
            contextTokens = (record.opt("contextTokens") as? Number)?.toLong(),
            toolCalls = (record.opt("toolCalls") as? Number)?.toInt(),
            fromSessionId = record.string("fromSessionId"),
            contextWindow = (record.opt("contextWindow") as? Number)?.toLong(),
            thoughtCount = (record.opt("thoughtCount") as? Number)?.toInt(),
            contextAmber = (record.opt("contextAmber") as? Number)?.toLong(),
            contextRed = (record.opt("contextRed") as? Number)?.toLong(),
            broadcast = record.opt("broadcast") == true,
            planId = record.string("planId"),
        )
    }

    /**
     * A STRING, not a value coerced to one. `optString` turns the numeric id in
     * the reject vectors into "7" and would let a malformed record through.
     */
    private fun JSONObject.string(key: String): String? = opt(key) as? String

    /**
     * One param value. Unsupported types THROW rather than fall back to
     * `toString()`: a silently stringified value is exactly the failure this
     * typing exists to prevent, and it would only surface as a call that does
     * nothing. The caller is code in this app, so the bug is fixable at source.
     */
    private fun StringBuilder.appendJsonValue(value: Any): StringBuilder = when (value) {
        is String -> appendJsonString(value)
        is Int, is Long -> append(value.toString())
        is Boolean -> append(if (value) "true" else "false")
        JsonNull -> append("null")
        // Nested values keep the same typing: a list's elements and a map's
        // values go through this same function, and a map's iteration order is
        // its wire order (pass a LinkedHashMap).
        is List<*> -> {
            append('[')
            value.forEachIndexed { index, item ->
                if (index > 0) append(',')
                appendJsonValue(item ?: JsonNull)
            }
            append(']')
        }
        is Map<*, *> -> {
            append('{')
            value.entries.forEachIndexed { index, (key, item) ->
                if (index > 0) append(',')
                appendJsonString(key as? String ?: throw IllegalArgumentException("map keys must be strings"))
                append(':').appendJsonValue(item ?: JsonNull)
            }
            append('}')
        }
        else -> throw IllegalArgumentException(
            "unsupported param type ${value.javaClass.simpleName}; use String, Int, Long, Boolean, JsonNull, List or Map",
        )
    }

    private fun StringBuilder.appendJsonString(value: String): StringBuilder {
        append('"')
        for (char in value) {
            when {
                char == '"' -> append("\\\"")
                char == '\\' -> append("\\\\")
                char == '\n' -> append("\\n")
                char == '\r' -> append("\\r")
                char == '\t' -> append("\\t")
                char == '\b' -> append("\\b")
                char == '\u000C' -> append("\\f")
                // Everything else non-printable goes long-form, exactly as
                // JSON.stringify does. Non-ASCII is emitted as UTF-8, NOT escaped.
                char < ' ' -> append(String.format("\\u%04x", char.code))
                else -> append(char)
            }
        }
        return append('"')
    }
}

/**
 * An explicit JSON `null` param. Params are non-null `Any` so a forgotten value
 * cannot silently become null; the one tool that needs null on purpose —
 * `sequence_assign` unlinking a plan from its lane — says so with this.
 */
object JsonNull
