package com.potatomotato.helm.link

import com.potatomotato.helm.wire.InkPoint
import com.potatomotato.helm.wire.InkBatch
import com.potatomotato.helm.wire.MobileEnvelope
import com.potatomotato.helm.wire.MobileRecord.Walkthrough
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WalkthroughClientTest {
    private val sent = mutableListOf<JSONObject>()
    private val client = WalkthroughClient { sent.add(JSONObject(it.toString(Charsets.UTF_8))) }
    private val view = MobileEnvelope.decode("""{
        "v":1,"t":"walkthrough_state","walkthroughId":"w","sessionId":"s","stepId":"a",
        "title":"Trial","label":"Cart","caption":"Review","description":"Check prices","index":1,"count":4,
        "liveIndex":3,"following":false,"status":"paused","layout":"frame","waiting":false,
        "queued":true,"frozen":true,
        "ink":{"color":"#112233","strokes":[{"tool":"box","points":[{"x":10,"y":20},{"x":25,"y":30}]}]},
        "attachment":{"frameId":"f","mime":"image/png","width":1080,"height":1440,"base64":"YWJj"}
    }""".toByteArray()) as Walkthrough

    private fun review(extra: String): Walkthrough = MobileEnvelope.decode("""{
        "v":1,"t":"walkthrough_state","walkthroughId":"w","sessionId":"s","stepId":"a",
        "title":"Trial","label":"Cart","caption":"","index":1,"count":2,
        "status":"paused","layout":"slides","waiting":false,$extra
    }""".toByteArray()) as Walkthrough

    @Test fun legacyV6HasNoUnsupportedControls() {
        val old = review(""""question":{"id":"q","question":"Continue?","options":["Yes"]},
            "frames":[{"frameId":"f"}],"recap":{"canSkip":true},"steps":[{"id":"a"}]""")
        assertFalse(old.reviewActions)
        assertNull(old.question)
        assertTrue(old.frames.isEmpty() && old.steps.isEmpty() && !old.canSkip)
        client.negotiatedProtocol = { 6 }
        client.receive(old)
        for (action in listOf("select", "frame", "answer", "skip")) assertFalse(client.command(old, action))
        assertTrue(client.command(old, "next"))
    }

    @Test fun malformedExtrasKeepSlideAndOriginalStepNumbers() {
        val deck = review(""""reviewActions":true,"question":{"options":42},
            "frames":[null,{"frameId":"f"}],"steps":[{"id":4},{"id":"b"}]""")
        assertNull(deck.question)
        assertEquals("Cart", deck.label)
        assertEquals("f", deck.frames.single().id)
        assertEquals(2, deck.steps.single().number)
    }

    @Test fun reviewBoundsMatchDesktop() {
        val long = "a".repeat(700)
        val options = (1..10).joinToString { "\"$it$long\"" }
        val deck = review(""""reviewActions":true,"question":{"id":"q","question":"$long","options":[$options]},
            "recap":{"before":"$long","after":"$long"}""")
        assertEquals(512, deck.question!!.prompt.length)
        assertEquals(8, deck.question.options.size)
        assertTrue(deck.question.options.all { it.length == 160 })
        assertEquals(160, deck.before!!.length)
        assertEquals(160, deck.after!!.length)
    }

    @Test fun selectsOnlyMirroredStepsWithoutPredictingTheCursor() {
        val deck = MobileEnvelope.decode("""{
            "v":1,"t":"walkthrough_state","walkthroughId":"w","sessionId":"s","stepId":"a",
            "title":"Trial","label":"Cart","caption":"","index":1,"count":2,
            "status":"paused","layout":"slides","waiting":false,
            "reviewActions":true,"question":{"id":"q","question":"Continue?","options":["Yes","No"]},
            "frames":[{"frameId":"f"}],"recap":{"canSkip":true},
            "steps":[{"id":"a","label":"Cart","outcome":"pending"},{"id":"b","label":"Pay","verdict":"pass"}]
        }""".toByteArray()) as Walkthrough
        assertTrue(view.steps.isEmpty())
        assertEquals("pass", deck.steps.last().status)
        client.negotiatedProtocol = { 6 }
        client.receive(deck)
        assertFalse(client.command(deck, "select", "unknown"))
        assertTrue(client.command(deck, "select", "b"))
        assertEquals("a", sent.single().getString("stepId"))
        assertEquals("b", sent.single().getString("targetId"))
        assertEquals(deck, client.active.value)
        for (action in listOf("back", "next", "pause", "resume", "jump")) {
            assertTrue(client.command(deck, action))
            assertEquals(action, sent.last().getString("action"))
        }
        assertTrue(client.command(deck, "layout", "sidebar"))
        assertEquals("sidebar", sent.last().getString("layout"))
        assertTrue(client.command(deck, "skip"))
        assertTrue(client.command(deck, "frame", "f"))
        assertEquals("f", sent.last().getString("frameId"))
        assertFalse(client.command(deck, "answer", "Maybe"))
        assertTrue(client.command(deck, "answer", "No"))
        assertEquals("q", sent.last().getString("questionId"))
        client.receive(view)
        assertFalse(client.command(deck, "select", "b"))
    }

    @Test fun widthBoundaryUsesAvailablePane() {
        assertFalse(com.potatomotato.helm.ui.walkthrough.twoPane(599f))
        assertTrue(com.potatomotato.helm.ui.walkthrough.twoPane(600f))
    }

    @Test fun reviewLinksUsePlanIdsAndOlderViewsDefaultToEmpty() {
        assertTrue(view.issues.isEmpty())
        assertEquals("", view.note)
        val payload = """{
            "v":1,"t":"walkthrough_state","walkthroughId":"w","sessionId":"s","stepId":"a",
            "title":"Trial","label":"Cart","caption":"Review","index":1,"count":4,
            "status":"paused","layout":"sidebar","waiting":false,"note":"Check totals",
            "issues":[{"planId":"one","label":"P-0006"},{"planId":"two","label":"P-0007"}]
        }"""
        val oversized = JSONObject(payload).put("note", "n".repeat(4001))
        oversized.getJSONArray("issues").getJSONObject(0).put("label", "x".repeat(513))
        val bounded = MobileEnvelope.decode(oversized.toString().toByteArray()) as Walkthrough
        assertEquals("n".repeat(4000), bounded.note)
        assertEquals("x".repeat(512), bounded.issues.first().label)
        assertEquals("one", bounded.issues.first().planId)
        val review = MobileEnvelope.decode(payload.toByteArray()) as Walkthrough
        assertEquals("Check totals", review.note)
        assertEquals(listOf("one", "two"), review.issues.map { it.planId })
        assertEquals(listOf("P-0006", "P-0007"), review.issues.map { it.label })
    }

    @Test fun reviewerControlsRequireV6AndRouteBothModes() {
        assertEquals("Check prices", view.description)
        assertEquals("Review", view.caption)
        for (version in 3..6) {
            client.negotiatedProtocol = { version }
            client.receive(view)
            assertEquals(version == 6, client.command(view, "verdict", "fail"))
            assertEquals(version == 6, client.command(view, "clear"))
            for (mode in listOf("wait", "queue")) {
                assertEquals(version == 6, client.command(view, "issue", "Empty rows", mode))
                if (version == 6) {
                    assertEquals(mode, sent.last().getString("mode"))
                    assertEquals("Empty rows", sent.last().getString("text"))
                }
            }
        }
        assertEquals(4, sent.size)
        assertFalse(client.command(view, "verdict", "evidence"))
    }

    @Test fun strokeSurvivesHelmRenamingTheSnapshotItStartedOn() {
        client.negotiatedProtocol = { 6 }
        fun framed(id: String) = view.copy(frame = view.frame!!.copy(id = id))
        val snapshot = framed("a") // An HTML/MD preview is addressed by its step id.
        client.receive(snapshot)
        assertTrue(client.stroke(snapshot, InkBatch("s", 0, listOf(InkPoint(1f, 2f)))))
        client.receive(framed("adopted"))
        assertTrue(client.stroke(snapshot, InkBatch("s", 1, listOf(InkPoint(3f, 4f)))))
        assertEquals("a", sent.last().getString("frameId"))
        // A real frame that was swapped out must still refuse the old ink.
        assertFalse(client.stroke(framed("f"), InkBatch("t", 0, listOf(InkPoint(1f, 2f)))))
    }

    @Test fun decodesUndoRefusalForTheCurrentFrame() {
        val refusal = MobileEnvelope.decode("""{
            "v":1,"t":"walkthrough_state","walkthroughId":"w","sessionId":"s","stepId":"a",
            "title":"Trial","label":"Cart","caption":"Review","index":1,"count":1,
            "status":"running","layout":"frame","waiting":false,"notice":"undo_unfrozen"
        }""".toByteArray()) as Walkthrough
        assertTrue(refusal.undoRefused)
        assertFalse(view.undoRefused)
    }

    @Test fun routesBatchesAcrossSameFrameUpdatesOnly() {
        val frame = requireNotNull(view.frame)
        assertEquals(InkPoint(540f, 720f), frame.point(100f, 200f, 200, 400))
        assertEquals(InkPoint(0f, 1440f), frame.point(-3f, 401f, 200, 400))
        assertTrue(frame.strokes.single().box)
        assertEquals(InkPoint(25f, 30f), frame.strokes.single().points.last())
        val batch = InkBatch("pen", 0, listOf(InkPoint(1f, 2f)))
        client.negotiatedProtocol = { 6 }
        client.receive(view.copy(caption = "updated"))
        assertTrue(client.stroke(view, batch))
        assertEquals("f", sent.single().getString("frameId"))
        assertEquals(1, sent.single().getJSONObject("stroke").getJSONArray("points").length())
        assertFalse(sent.single().has("author"))
        assertTrue(client.command(client.active.value!!, "undo"))
        assertTrue(client.command(client.active.value!!, "issue", "Incorrect total"))
        assertEquals("Incorrect total", sent.last().getString("title"))
        assertFalse(client.command(client.active.value!!, "issue", "a".repeat(201)))
        client.receive(view.copy(frame = frame.copy(id = "other")))
        assertFalse(client.stroke(view, batch))
        client.negotiatedProtocol = { 5 }
        assertFalse(client.stroke(client.active.value!!, batch))
        assertEquals(3, sent.size)
    }

    @Test fun gestureFlushesOnTimeAndReleaseWithoutDuplicatingPoints() {
        val pen = InkGesture()
        val point = InkPoint(2f, 3f)
        pen.add(point)
        val first = requireNotNull(pen.flush())
        assertEquals(0, first.offset)
        assertNull(pen.flush())
        repeat(150) { pen.add(point) }
        val second = requireNotNull(pen.flush())
        assertEquals(first.id, second.id)
        assertEquals(1, second.offset)
        assertEquals(128, second.points.size)
        val last = requireNotNull(pen.flush())
        assertEquals(129, last.offset)
        assertEquals(22, last.points.size)
        assertNull(pen.flush())
    }

    @Test fun gatedSeekWaitsForDesktopAndRejectsStaleCommands() {
        client.negotiatedProtocol = { 5 }
        client.receive(view)
        assertNull(client.active.value)
        client.negotiatedProtocol = { 6 }
        client.receive(view)
        assertEquals(3, view.liveIndex)
        assertEquals(false, view.following)
        assertEquals("YWJj", view.image)
        assertEquals(0.75f, view.imageAspect)
        assertTrue(view.queued)
        assertTrue(client.command(view, "jump"))
        assertEquals(1, client.active.value?.index)
        assertEquals("walkthrough_command", sent.single().getString("t"))
        assertEquals("jump", sent.single().getString("action"))
        assertEquals("a", sent.single().getString("stepId"))
        assertEquals("w", sent.single().getString("walkthroughId"))
        val live = view.copy(index = 3, stepId = "c", following = true)
        client.receive(live)
        assertFalse(client.command(view, "pause"))
        client.receive(view.copy(walkthroughId = "old", status = "ended"))
        assertEquals(live, client.active.value)
        client.receive(live.copy(status = "ended"))
        assertNull(client.active.value)
        assertEquals(1, sent.size)
    }

    @Test fun casesAndCommentsKeepTheirContextAndRespectLimit() {
        client.negotiatedProtocol = { 6 }
        client.receive(view)
        assertTrue(client.command(view, "case", "Check", "wait"))
        assertEquals("wait", sent.single().getString("mode"))
        assertEquals("Check", sent.single().getString("text"))
        assertFalse(client.command(view, "comment", "x".repeat(4001)))
        assertFalse(client.command(view, "comment", "  "))
        val empty = view.copy(index = 0, stepId = null)
        client.receive(empty)
        assertTrue(client.command(empty, "comment", "Hello"))
        assertTrue(sent.last().has("stepId") && sent.last().isNull("stepId"))
        client.clear()
        assertFalse(client.command(empty, "pause"))
    }
}
