package com.potatomotato.helm.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionTabsTest {
    @Test
    fun `factory tab shows only for a factory member`() {
        assertEquals(SessionTab.entries - SessionTab.Factory, SessionTab.visible(inFactory = false))
        assertEquals(SessionTab.entries, SessionTab.visible(inFactory = true))
    }
}
