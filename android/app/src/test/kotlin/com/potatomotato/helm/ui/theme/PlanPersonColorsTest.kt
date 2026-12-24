package com.potatomotato.helm.ui.theme

import androidx.compose.ui.graphics.toArgb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class PlanPersonColorsTest {
    /** Helm hands out numbers, not colours: the same person looks alike only while both lists agree. */
    @Test
    fun `every number has the desktop's colour, also past the end of the list`() {
        val source = File(System.getProperty("helm.plan.colors.file") ?: error("helm.plan.colors.file is not set"))
        assertTrue("the desktop's colour file is missing: $source", source.isFile)
        val list = source.readText().substringAfter("PERSON_COLORS = [").substringBefore("]")
        val desktop = Regex("#([0-9a-fA-F]{6})").findAll(list).map { it.groupValues[1].lowercase() }.toList()
        assertTrue("no colours found in $source", desktop.isNotEmpty())

        val numbers = 1..desktop.size * 2
        assertEquals(
            numbers.map { desktop[(it - 1) % desktop.size] },
            numbers.map { "%06x".format(PlanPersonColors.of(it).toArgb() and 0xFFFFFF) },
        )
        assertEquals(HelmColors.Dim, PlanPersonColors.of(0))
    }
}
