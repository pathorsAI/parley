package com.pathors.parley.cloud

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** How a recording's `source` maps to the library's mark — iOS `RecordingSourceKindTests`. */
class RecordingSourceTest {

    @Test
    fun eachKnownSourceMapsToItsOwnKind() {
        assertEquals(RecordingSource.Kind.LIVE, RecordingSource.kind("live"))
        assertEquals(RecordingSource.Kind.UPLOAD, RecordingSource.kind("upload"))
        assertEquals(RecordingSource.Kind.EXTENSION, RecordingSource.kind("extension"))
    }

    @Test
    fun anUnknownSourceReadsAsAnUpload() {
        assertEquals(RecordingSource.Kind.UPLOAD, RecordingSource.kind("telepathy"))
        assertEquals(RecordingSource.Kind.UPLOAD, RecordingSource.kind(""))
        assertEquals(RecordingSource.Kind.UPLOAD, RecordingSource.kind("Extension"))
    }

    @Test
    fun anExtensionImportDecodesWithItsExtensionId() {
        val summary = CloudJson.decodeFromString<RecordingSummary>(
            """{"id":"r1","title":"Standup","source":"extension","extensionId":"recall-meet",""" +
                """"createdAt":1,"durationMs":2,"hasAudio":true}""",
        )
        assertTrue(summary.isExtension)
        assertEquals(RecordingSource.Kind.EXTENSION, summary.sourceKind)
        assertEquals("recall-meet", summary.extensionId)
    }

    @Test
    fun anOlderPayloadWithoutExtensionIdStillDecodes() {
        val summary = CloudJson.decodeFromString<RecordingSummary>(
            """{"id":"r1","title":"T","source":"upload","createdAt":1,"durationMs":2,"hasAudio":false}""",
        )
        assertNull(summary.extensionId)
        assertFalse(summary.isExtension)
        assertEquals(RecordingSource.Kind.UPLOAD, summary.sourceKind)
    }

    @Test
    fun aSummaryWithoutExtensionIdDoesNotSendOne() {
        val summary = RecordingSummary(
            id = "r1", title = "T", source = RecordingSource.LIVE, createdAt = 1.0, durationMs = 2.0, hasAudio = true,
        )
        assertFalse(CloudJson.encodeToString(RecordingSummary.serializer(), summary).contains("extensionId"))
    }

    @Test
    fun theSummaryFromMetaKeepsTheExtensionId() {
        val meta = RecordingMeta(
            Json.parseToJsonElement(
                """{"id":"r1","title":"T","source":"extension","extensionId":"recall-meet","createdAt":1}""",
            ).jsonObject,
        )
        val summary = RecordingSummary.fromMeta(meta)
        assertTrue(summary.isExtension)
        assertEquals("recall-meet", summary.extensionId)
    }
}
