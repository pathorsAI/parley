package com.pathors.parley.upload

import android.content.Context
import android.net.Uri
import com.pathors.parley.audio.AudioFileDecoder
import com.pathors.parley.audio.DecodeEvent
import com.pathors.parley.audio.DecodeRange
import com.pathors.parley.feedback.Log
import com.pathors.parley.kit.FrameLevelMeter
import com.pathors.parley.kit.GapBackfill
import com.pathors.parley.kit.TranscriptCoverage.Span
import java.io.File
import kotlinx.coroutines.CancellationException

/**
 * The audio levels of a gap backfill's planned ranges ([GapBackfill.refine]),
 * read with the decoder the import path already uses ([AudioFileDecoder]:
 * `MediaExtractor` + `MediaCodec`, which handles the recorder's Ogg/Opus). Each
 * range is decoded on its own (the decoder seeks), so a mostly-covered hour
 * decodes only its holes.
 */
object GapAudioLevels {
    private const val TAG = "GapAudioLevels"
    private const val US_PER_MS = 1_000L

    /**
     * One array of dBFS per range, one value per [GapBackfill.ENERGY_FRAME_MS];
     * null when the file cannot be decoded, which the caller answers by sending
     * the plan unchanged — correctness over savings.
     */
    suspend fun measure(context: Context, audio: File, ranges: List<Span>): List<DoubleArray>? =
        try {
            ranges.map { measureRange(context, Uri.fromFile(audio), it) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "could not read the gaps' levels; sending them whole", e)
            null
        }

    private suspend fun measureRange(context: Context, uri: Uri, range: Span): DoubleArray {
        // The decoder's output for a range starts at the range's start.
        val meter = FrameLevelMeter(listOf(Span(0L, range.durationMs)))
        var at = 0L
        AudioFileDecoder.decodeWithProgress(
            context,
            uri,
            range = DecodeRange(range.startMs * US_PER_MS, range.endMs * US_PER_MS),
        ).collect { event ->
            if (event is DecodeEvent.Chunk) {
                meter.feedPcm16le(at, event.pcm)
                at += event.pcm.size / 2
            }
        }
        return meter.finish().single()
    }
}
