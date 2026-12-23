package com.potatomotato.helm.ui.plans

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Test
import org.w3c.dom.Element

class ClearUnusedConfirmationTest {
    private val strings = DocumentBuilderFactory.newInstance()
        .newDocumentBuilder()
        .parse(File("src/main/res/values/strings.xml"))

    @Test
    fun finishedPlanPluralResourceResolvesZeroOneAndMany() {
        assertEquals("0 finished plans", plural("sequence_clear_finished_plans", 0))
        assertEquals("1 finished plan", plural("sequence_clear_finished_plans", 1))
        assertEquals("3 finished plans", plural("sequence_clear_finished_plans", 3))
    }

    @Test
    fun emptySequencePluralResourceResolvesZeroOneAndMany() {
        assertEquals("0 empty sequences", plural("sequence_clear_empty_sequences", 0))
        assertEquals("1 empty sequence", plural("sequence_clear_empty_sequences", 1))
        assertEquals("3 empty sequences", plural("sequence_clear_empty_sequences", 3))
    }

    @Test
    fun confirmationUsesThePluralizedResourceValues() {
        assertEquals(
            "Archive 1 finished plan and 3 empty sequences? They remain in the Archive in Helm on the computer.",
            confirmation(1, 3),
        )
    }

    @Test
    fun clearNoticeMatchesButtonText() {
        assertEquals(text("sequence_clear_action"), text("plan_write_clear_unused"))
    }

    private fun confirmation(donePlans: Int, emptySequences: Int): String =
        text("sequence_clear_confirm")
            .replace("%1\$s", plural("sequence_clear_finished_plans", donePlans))
            .replace("%2\$s", plural("sequence_clear_empty_sequences", emptySequences))

    private fun plural(name: String, count: Int): String {
        val quantity = if (count == 1) "one" else "other"
        val block = namedElement("plurals", name)
        val items = block.getElementsByTagName("item")
        for (index in 0 until items.length) {
            val item = items.item(index) as Element
            if (item.getAttribute("quantity") == quantity) {
                return item.textContent.trim().replace("%d", count.toString())
            }
        }
        error("Missing quantity $quantity in plural $name")
    }

    private fun text(name: String): String = namedElement("string", name).textContent.trim()

    private fun namedElement(tag: String, name: String): Element {
        val elements = strings.getElementsByTagName(tag)
        for (index in 0 until elements.length) {
            val element = elements.item(index) as Element
            if (element.getAttribute("name") == name) return element
        }
        error("Missing $tag resource $name")
    }
}
