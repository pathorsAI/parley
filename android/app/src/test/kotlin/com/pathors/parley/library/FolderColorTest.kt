package com.pathors.parley.library

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The folder colour palette's stored form: the same six words iOS stores, and
 * a key this build does not know (or none) reads as no colour rather than
 * failing.
 */
class FolderColorTest {

    @Test
    fun `stores the same six keys as iOS`() {
        assertEquals(
            listOf("blue", "teal", "green", "yellow", "purple", "rose"),
            FolderColor.entries.map { it.key },
        )
    }

    @Test
    fun `reads back every key it stores`() {
        FolderColor.entries.forEach { assertEquals(it, FolderColor.fromKey(it.key)) }
    }

    @Test
    fun `ignores keys it does not know`() {
        assertNull(FolderColor.fromKey("red"))
        assertNull(FolderColor.fromKey(""))
        assertNull(FolderColor.fromKey(null))
    }
}
