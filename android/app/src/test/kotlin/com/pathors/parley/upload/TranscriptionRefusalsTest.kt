package com.pathors.parley.upload

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TranscriptionRefusalsTest {

    @get:Rule
    val temporary = TemporaryFolder()

    @Test
    fun `a refusal survives a new instance and is forgotten on request`() {
        val file = File(temporary.root, "r.json")
        TranscriptionRefusals(file).markTooLong("rec-1")
        TranscriptionRefusals(file).markTooLong("rec-1")

        assertTrue(TranscriptionRefusals(file).isRefusedTooLong("rec-1"))
        assertFalse(TranscriptionRefusals(file).isRefusedTooLong("rec-2"))
        assertEquals(setOf("rec-1"), TranscriptionRefusals(file).read())

        TranscriptionRefusals(file).forget("rec-1")
        assertFalse(TranscriptionRefusals(file).isRefusedTooLong("rec-1"))
    }

    @Test
    fun `an unreadable file reads as no refusals, and clear removes it`() {
        val file = File(temporary.root, "bad.json").apply { writeText("{not json") }
        val refusals = TranscriptionRefusals(file)
        assertTrue(refusals.read().isEmpty())

        refusals.markTooLong("rec-1")
        assertTrue(refusals.isRefusedTooLong("rec-1"))
        refusals.clear()
        assertFalse(file.exists())
    }
}
