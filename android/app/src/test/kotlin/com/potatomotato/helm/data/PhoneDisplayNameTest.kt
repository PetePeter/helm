package com.potatomotato.helm.data

import org.junit.Assert.assertEquals
import org.junit.Test

/** The name the desktop's device list shows for this phone (E11). */
class PhoneDisplayNameTest {
    @Test
    fun `the name the user gave the phone wins`() {
        assertEquals("Oscar's Pixel", phoneDisplayName(" Oscar's Pixel ", "Google", "Pixel 9"))
    }

    @Test
    fun `without one, the maker and model`() {
        assertEquals("Samsung SM-S918B", phoneDisplayName(null, "samsung", "SM-S918B"))
    }

    @Test
    fun `the maker is prefixed once, never doubled`() {
        assertEquals("Google Pixel 9", phoneDisplayName("", "Google", "Pixel 9"))
        assertEquals("OnePlus 12", phoneDisplayName(null, "OnePlus", "OnePlus 12"))
    }

    @Test
    fun `nothing known falls back to a generic name, never blank`() {
        assertEquals("Android phone", phoneDisplayName(null, null, null))
        assertEquals("Android phone", phoneDisplayName(" ", "", " "))
    }
}
