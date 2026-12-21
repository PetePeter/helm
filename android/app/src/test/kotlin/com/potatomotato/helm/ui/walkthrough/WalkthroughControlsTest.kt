package com.potatomotato.helm.ui.walkthrough

import org.junit.Assert.assertEquals
import org.junit.Test

class WalkthroughControlsTest {
    @Test fun `tapping the active verdict resets it, otherwise sets the tapped one`() {
        assertEquals("pass", verdictFor(null, "pass"))
        assertEquals("reset", verdictFor("pass", "pass"))
        assertEquals("fail", verdictFor("pass", "fail"))
    }
}
