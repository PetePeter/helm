package com.potatomotato.helm.telecom

import com.potatomotato.helm.voice.CallRefusal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallPathTest {
    @Test
    fun `a phone always calls through Telecom, even when its account was not taken`() {
        assertTrue(callsUseTelecom(voiceCapable = true, accountRegistered = null))
        assertTrue(callsUseTelecom(voiceCapable = true, accountRegistered = false))
    }

    @Test
    fun `a tablet calls through Telecom only when Android confirms the account`() {
        assertFalse(callsUseTelecom(voiceCapable = false, accountRegistered = null))
        assertFalse(callsUseTelecom(voiceCapable = false, accountRegistered = false))
        assertTrue(callsUseTelecom(voiceCapable = false, accountRegistered = true))
    }

    @Test
    fun `a refusal with no call known is not called another call`() {
        assertEquals(CallRefusal.Unavailable, telecomRefusal(ownCall = false, otherCall = false))
    }

    @Test
    fun `a real second call is busy, ours or another app's`() {
        assertEquals(CallRefusal.Busy, telecomRefusal(ownCall = true, otherCall = false))
        assertEquals(CallRefusal.Busy, telecomRefusal(ownCall = false, otherCall = true))
    }
}
