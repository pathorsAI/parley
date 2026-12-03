package com.pathors.parley.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import com.pathors.parley.AppContainer
import com.pathors.parley.R
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.kit.SpeakerLabel
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.parleyContainer
import java.text.DateFormat
import java.util.Date
import java.util.Locale

/** The process-wide service locator, for composables that need a repository. */
@Composable
fun rememberContainer(): AppContainer = LocalContext.current.parleyContainer

/** `m:ss`, or `h:mm:ss` past an hour — the same shape as iOS and the desktop. */
fun formatDuration(ms: Double): String {
    val total = (ms / 1000.0).toLong().coerceAtLeast(0L)
    val hours = total / 3600
    val minutes = (total % 3600) / 60
    val seconds = total % 60
    return if (hours > 0) {
        String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
    } else {
        String.format(Locale.US, "%d:%02d", minutes, seconds)
    }
}

/**
 * A long length in words, to the nearest minute: 「7 小時 12 分」 / "7 h 12 min",
 * dropping a zero part (「6 小時」, 「45 分」). For prose, where `h:mm:ss` reads
 * like a clock.
 */
fun formatLongDuration(context: Context, ms: Long): String {
    val totalMinutes = ((ms.coerceAtLeast(0L) + 30_000L) / 60_000L)
    val hours = (totalMinutes / 60).toInt()
    val minutes = (totalMinutes % 60).toInt()
    return when {
        hours > 0 && minutes > 0 ->
            context.getString(R.string.duration_hours_minutes, hours, minutes)
        hours > 0 -> context.getString(R.string.duration_hours, hours)
        else -> context.getString(R.string.duration_minutes, minutes)
    }
}

/** A transcript timestamp, always `m:ss`. */
fun formatClock(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0L)
    return String.format(Locale.US, "%d:%02d", total / 60, total % 60)
}

/** A recording's creation time, in the device's locale and format. */
fun formatTimestamp(epochMs: Double): String =
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(epochMs.toLong()))

/**
 * A recording's creation time as a library row shows it — iOS
 * `RecordingMetaLine.dateLabel`, `.dateTime.month(.abbreviated).day().hour().minute()`:
 * abbreviated month, day and time. "Aug 12, 9:40 AM" on an English phone,
 * 「8月12日 上午9:40」 on a Chinese one. The skeleton goes through the
 * platform's best-pattern lookup so the order, the 12/24-hour clock and the
 * separators are the locale's, not ours.
 *
 * The year is added for anything outside the current one
 * ([LibraryRules.showsYear]). Without it a list sorted newest first reads as
 * out of order the moment it crosses a new year: Mar 8 (this year) above
 * Jul 17 (last year) looks backwards.
 */
fun formatRowTimestamp(
    epochMs: Double,
    locale: Locale = Locale.getDefault(),
    nowMs: Long = System.currentTimeMillis(),
): String {
    val skeleton = if (LibraryRules.showsYear(epochMs.toLong(), nowMs)) "yMMMdjmm" else "MMMdjmm"
    val pattern = android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton)
    return java.text.SimpleDateFormat(pattern, locale).format(Date(epochMs.toLong()))
}

/** A date only — used for the quota period reset. */
fun formatDate(epochMs: Double): String =
    DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(epochMs.toLong()))

/**
 * The words [SpeakerLabel] fills in, in the app's language — iOS reads the
 * same four from ParleyKit's catalogue.
 */
fun speakerStrings(context: Context): SpeakerLabel.Strings = SpeakerLabel.Strings(
    you = context.getString(R.string.speaker_you),
    youNumbered = context.getString(R.string.speaker_you_numbered),
    them = context.getString(R.string.speaker_them),
    remoteNumbered = context.getString(R.string.speaker_remote_numbered),
    numbered = context.getString(R.string.speaker_label),
)

/**
 * The label for a phone's own (`mix`) speaker: 「說話者 N」/ "Speaker N", and
 * `…` while diarization has not decided (index 0) — iOS
 * `TranscriptClipboard.liveLabel`, which is what the live screen and the
 * stored transcript both show there (#809).
 */
fun speakerLabel(context: Context, speaker: Int): String =
    SpeakerLabel.fallback(SOURCE_MIX, speaker, speakerStrings(context))

/**
 * The label for a stored segment: the name the user assigned, else the
 * desktop's rules for its source — "You" / "Them" / "Remote N" for a desktop
 * recording's two sides, "Speaker N" for a phone's `mix`. iOS
 * `RecordingMeta.speakerLabel(for:)`; see [SpeakerLabel].
 */
fun speakerLabel(context: Context, segment: TranscriptSegmentDto, assigned: String?): String =
    assigned?.takeIf { it.isNotEmpty() }
        ?: SpeakerLabel.fallback(segment.source, segment.speaker, speakerStrings(context))

private const val SOURCE_MIX = "mix"

/** Whether this segment is the tentative tail (rendered dimmed, never persisted). */
fun TranscriptSegment.isTail(): Boolean = id.endsWith("-tail")
