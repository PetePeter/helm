package com.potatomotato.helm.link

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
        "title":"Trial","label":"Cart","caption":"Review","index":1,"count":4,
        "liveIndex":3,"following":false,"status":"paused","layout":"frame","waiting":false,
        "queued":true,"attachment":{"mime":"image/png","width":1080,"height":1440,"base64":"YWJj"}
    }""".toByteArray()) as Walkthrough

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
