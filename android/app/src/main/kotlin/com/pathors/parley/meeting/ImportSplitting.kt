package com.pathors.parley.meeting

import android.content.Context
import android.net.Uri
import com.pathors.parley.audio.AudioFileDecoder
import com.pathors.parley.feedback.Log
import com.pathors.parley.kit.ImportDecision
import com.pathors.parley.kit.ImportSplit
import com.pathors.parley.kit.PartTitleStyle
import kotlinx.coroutines.CancellationException

private const val TAG = "ImportSplitting"

/**
 * What to do with the file at [uri], read from its container metadata (the
 * track's `KEY_DURATION`, else `MediaMetadataRetriever`) without decoding a
 * sample — this runs right after the file is picked: refuse it (longer than
 * hosted transcription accepts), import it in parts, or import it whole.
 *
 * Whole when the metadata does not say how long it is, too. A file that cannot
 * even be opened is whole as well, and the import reports that itself, exactly
 * as before.
 */
suspend fun importDecisionFor(context: Context, uri: Uri): ImportDecision {
    val durationMs = try {
        AudioFileDecoder.probe(context, uri).durationMs
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Log.w(TAG, "no duration for the picked file: ${e.message}")
        return ImportDecision.Whole
    }
    val decision = ImportSplit.decide(durationMs)
    if (decision == ImportDecision.TooLong) Log.i(TAG, "refused a ${durationMs} ms file: past the hosted limit")
    return decision
}

/**
 * The title of part [index] of [count] of an import named [name]: full-width
 * brackets in Chinese (`name（1/3）`), ASCII ones otherwise (`name (1/3)`).
 */
fun importPartTitle(context: Context, name: String, index: Int, count: Int): String {
    val language = context.resources.configuration.locales[0]?.language
    val style = if (language == "zh") PartTitleStyle.FULL_WIDTH else PartTitleStyle.ASCII
    return ImportSplit.partTitle(name, index, count, style)
}
