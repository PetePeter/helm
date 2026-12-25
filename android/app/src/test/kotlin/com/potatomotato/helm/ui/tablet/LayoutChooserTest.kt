package com.potatomotato.helm.ui.tablet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LayoutChooserTest {
    @Test fun currentWidthChoosesExpectedShell() {
        assertEquals(TabletLayout.Phone, LayoutChooser.forWindow(599, 900))
        assertEquals(TabletLayout.Collapsed, LayoutChooser.forWindow(600, 900))
        assertEquals(TabletLayout.Collapsed, LayoutChooser.forWindow(839, 900))
        assertEquals(TabletLayout.Expanded, LayoutChooser.forWindow(840, 900))
    }

    @Test fun onlyAWideWindowHasAShortShell() {
        assertEquals(TabletLayout.ExpandedShort, LayoutChooser.forWindow(914, 387))
        assertEquals(TabletLayout.ExpandedShort, LayoutChooser.forWindow(840, 479))
        assertEquals(TabletLayout.Expanded, LayoutChooser.forWindow(840, 480))
        // Tablets on their side, small and large, less their system bars.
        assertEquals(TabletLayout.Expanded, LayoutChooser.forWindow(960, 528))
        assertEquals(TabletLayout.Expanded, LayoutChooser.forWindow(1280, 728))
        assertEquals(TabletLayout.Collapsed, LayoutChooser.forWindow(800, 387))
        assertEquals(TabletLayout.Phone, LayoutChooser.forWindow(411, 387))
    }

    @Test fun landscapePreferenceRequiresTabletSmallestWidth() {
        // Moto edge 70: 406x904dp, a tall phone, must rotate freely.
        assertFalse(LayoutChooser.shouldPreferLandscape(406))
        assertFalse(LayoutChooser.shouldPreferLandscape(599))
        assertTrue(LayoutChooser.shouldPreferLandscape(600))
        assertTrue(LayoutChooser.shouldPreferLandscape(800))
    }
}
