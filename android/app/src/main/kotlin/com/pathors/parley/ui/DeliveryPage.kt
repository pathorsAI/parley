package com.pathors.parley.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.kit.ArtifactDisplay
import com.pathors.parley.kit.DeliveryAssessment
import com.pathors.parley.kit.DeliverySpeakers
import com.pathors.parley.kit.FillerCount
import com.pathors.parley.kit.SpeakerLabel
import com.pathors.parley.kit.SpeechStats
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.ui.theme.ParleyTextStyles
import com.pathors.parley.ui.theme.ParleyTheme
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 評分, the desktop's post-meeting delivery report (`DeliveryReport` and the
 * `DeliveryScorecard` around it), iOS `DeliveryPage`.
 *
 * A dropdown over the recording's speakers, then the facts the transcript
 * alone can answer for the one picked — headline numbers, 01 語速與停頓, 02
 * 語言習慣 — and last, 03 語氣與整體表達: the AI tone read, which only exists
 * for the user and only once the meeting has been analysed. Every number here
 * is [SpeechStats]; nothing is asked of a model.
 *
 * Opens on the user when Parley knows who that is ([DeliverySpeakers]), else
 * on whoever talked most — and then offers 標記為我.
 */
@Composable
internal fun DeliveryPage(
    segments: List<TranscriptSegment>,
    speakerNames: Map<String, String>,
    selfSpeaker: String?,
    tone: DeliveryTone,
    strings: SpeakerLabel.Strings,
    markSelf: (String?) -> Unit,
    seek: (Long) -> Unit,
) {
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    val report = remember(segments, selfSpeaker, picked) { DeliveryReport.build(segments, selfSpeaker, picked) }
    ResultScroll {
        if (report == null) return@ResultScroll
        // The tone read is the user's; nobody else's is on the phone.
        val ownRead = report.viewed.isSelf && report.user != null
        val read = if (ownRead) tone.assessment else null
        val label = { entry: DeliverySpeakers.RosterEntry ->
            SpeakerLabel.label(entry.source, entry.speaker, speakerNames, strings)
        }
        Column(verticalArrangement = Arrangement.spacedBy(28.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SpeakerMenu(report, label, onPick = { picked = it })
                    Spacer(Modifier.weight(1f))
                    Identity(report, selfSpeaker, markSelf)
                }
                Kpis(report, read)
            }
            PaceGroup(report.stats, seek)
            HabitsGroup(report.stats, seek)
            Group("03", R.string.delivery_group_tone, R.string.delivery_group_tone_desc) {
                Tone(ownRead, read, tone.status)
            }
        }
    }
}

/**
 * The AI tone read for 03 語氣與整體表達: the analysed [assessment], and
 * [status], where the phone's own tone read stands when the phone runs one
 * (null otherwise).
 */
internal data class DeliveryTone(
    val assessment: DeliveryAssessment?,
    val status: ArtifactDisplay?,
)

/** 01 語速與停頓, shown only when there is a pace curve or a pause to draw. */
@Composable
private fun PaceGroup(stats: SpeechStats, seek: (Long) -> Unit) {
    val hasPace = stats.paceTimeline.size > 1
    val hasPauses = stats.pauses.isNotEmpty()
    if (!hasPace && !hasPauses) return
    Group("01", R.string.delivery_group_pace, R.string.delivery_group_pace_desc) {
        if (hasPace) PaceChart(stats, seek)
        if (hasPauses) PauseChart(stats, seek)
    }
}

/** 02 語言習慣: the filler words and the back-to-back repeats. */
@Composable
private fun HabitsGroup(stats: SpeechStats, seek: (Long) -> Unit) {
    Group("02", R.string.delivery_group_habits, R.string.delivery_group_habits_desc) {
        ChartBlock(stringResource(R.string.delivery_chart_fillers)) {
            if (stats.fillers.isEmpty()) {
                Quiet(stringResource(R.string.delivery_chart_fillers_none))
            } else {
                WordBars(stats.fillers, stats.fillerTotal)
            }
        }
        ChartBlock(stringResource(R.string.delivery_chart_repeats)) { Repeats(stats, seek) }
    }
}

/** Everything the page shows, computed once per input rather than on every recomposition. */
internal class DeliveryReport(
    val roster: List<DeliverySpeakers.RosterEntry>,
    val user: DeliverySpeakers.SelfSpeaker?,
    val viewed: DeliverySpeakers.RosterEntry,
    val stats: SpeechStats,
    val share: SpeechStats.TalkShare?,
) {
    /** A speaker's share of everyone's talk, in whole percent. */
    fun percent(entry: DeliverySpeakers.RosterEntry): Int {
        val total = roster.sumOf { it.talkMs }
        return if (total > 0) (entry.talkMs.toDouble() / total * 100).roundToInt() else 0
    }

    companion object {
        /** Null when nobody said anything. A pick on a speaker that is gone falls back to the default. */
        fun build(segments: List<TranscriptSegment>, selfSpeaker: String?, picked: String?): DeliveryReport? {
            val user = DeliverySpeakers.resolveSelf(segments, selfSpeaker)
            val roster = DeliverySpeakers.roster(segments, user)
            val viewed = roster.firstOrNull { it.key == picked } ?: roster.firstOrNull() ?: return null
            val match = DeliverySpeakers.matching(viewed.key)
            return DeliveryReport(
                roster = roster,
                user = user,
                viewed = viewed,
                stats = SpeechStats.compute(segments, match),
                share = SpeechStats.talkShare(segments, match),
            )
        }
    }
}

// ── the speaker switch ───────────────────────────────────────────────────────

/**
 * The speaker on screen, as an outline button with a chevron — a dropdown
 * rather than the desktop's tabs: the report is nearly always read for the
 * user, so the others can wait behind one tap. The menu lists everyone with
 * their share of the talk, the user first with a person mark, the one on
 * screen ticked.
 */
@Composable
private fun SpeakerMenu(
    report: DeliveryReport,
    label: (DeliverySpeakers.RosterEntry) -> String,
    onPick: (String) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    val aria = stringResource(R.string.delivery_speaker_aria)
    val me = stringResource(R.string.delivery_speaker_me)
    val viewed = report.viewed
    Box {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .background(MaterialTheme.colorScheme.background)
                .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(8.dp))
                .clickable(role = Role.DropdownList) { open = true }
                .semantics { contentDescription = "$aria: ${label(viewed)}" }
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (viewed.isSelf) {
                Icon(ResultIcons.Person, contentDescription = me, modifier = Modifier.size(14.dp))
            }
            Text(
                text = label(viewed),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 160.dp),
            )
            Text(
                text = "${report.percent(viewed)}%",
                style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = TABULAR),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Icon(
                Icons.Default.KeyboardArrowDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            report.roster.forEach { entry ->
                DropdownMenuItem(
                    text = { Text("${label(entry)}  ${report.percent(entry)}%") },
                    leadingIcon = if (entry.isSelf) {
                        { Icon(ResultIcons.Person, contentDescription = me, modifier = Modifier.size(18.dp)) }
                    } else {
                        null
                    },
                    trailingIcon = if (entry.key == viewed.key) {
                        { Icon(Icons.Default.Check, contentDescription = null, modifier = Modifier.size(18.dp)) }
                    } else {
                        null
                    },
                    onClick = {
                        open = false
                        onPick(entry.key)
                    },
                )
            }
        }
    }
}

/**
 * Who the speaker on screen is to Parley, and the one action that changes it
 * — the desktop's `Identity`, rule for rule:
 * - the user on screen: the person mark already says so; all that is left is
 *   undoing a hand mark, a quiet 取消標記 (nothing for an automatic match);
 * - nobody is the user yet: 標記為我 is the page's question, so it is the
 *   outline button;
 * - someone else is the user: re-marking is a quieter correction, the same
 *   words without the border.
 */
@Composable
private fun Identity(report: DeliveryReport, selfSpeaker: String?, markSelf: (String?) -> Unit) {
    val viewed = report.viewed
    when {
        viewed.isSelf && report.user != null -> if (selfSpeaker == viewed.key) {
            QuietButton(stringResource(R.string.delivery_speaker_unmark), withIcon = false, outlined = false) { markSelf(null) }
        }
        report.user == null ->
            QuietButton(stringResource(R.string.delivery_speaker_mark_me), withIcon = true, outlined = true) { markSelf(viewed.key) }
        else ->
            QuietButton(stringResource(R.string.delivery_speaker_mark_me), withIcon = true, outlined = false) { markSelf(viewed.key) }
    }
}

/** The desktop's `Button variant="outline"` (label ink, hairline) or `variant="ghost"` (muted, no border). */
@Composable
private fun QuietButton(title: String, withIcon: Boolean, outlined: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(8.dp)
    val color = if (outlined) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        modifier = Modifier
            .clip(shape)
            .then(
                if (outlined) {
                    Modifier
                        .background(MaterialTheme.colorScheme.background)
                        .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, shape)
                } else {
                    Modifier
                },
            )
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = if (outlined) 10.dp else 8.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (withIcon) Icon(ResultIcons.Person, contentDescription = null, tint = color, modifier = Modifier.size(14.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.bodyMedium.copy(
                fontWeight = if (outlined) FontWeight.Medium else FontWeight.Normal,
            ),
            color = color,
            maxLines = 1,
        )
    }
}

// ── headline numbers ─────────────────────────────────────────────────────────

private class Kpi(val label: String, val value: String, val unit: String?, val sub: String?, val watch: Boolean)

@Composable
private fun Kpis(report: DeliveryReport, read: DeliveryAssessment?) {
    val stats = report.stats
    val talkMin = stats.myTalkMs / 60_000.0
    val fillerRate = if (talkMin >= 0.5) String.format(Locale.ROOT, "%.1f", stats.fillerTotal / talkMin) else null
    val avgPause = if (stats.pauses.isEmpty()) 0.0 else stats.pauses.sumOf { it.ms }.toDouble() / stats.pauses.size
    val times = stringResource(R.string.delivery_unit_times)
    val kpis = buildList<Kpi> {
        stats.textPace?.let { pace ->
            add(
                Kpi(
                    stringResource(R.string.delivery_kpi_pace),
                    pace.toString(),
                    stringResource(R.string.delivery_unit_syllables_per_min),
                    stringResource(R.string.delivery_kpi_pace_from_text),
                    watch = false,
                ),
            )
        }
        add(
            Kpi(
                stringResource(R.string.delivery_kpi_fillers),
                stats.fillerTotal.toString(),
                times,
                fillerRate?.let { stringResource(R.string.delivery_kpi_per_min, it) },
                watch = read?.fillers?.level == "frequent",
            ),
        )
        report.share?.let { share ->
            val (band, watch) = talkBand(share.me)
            add(Kpi(stringResource(R.string.delivery_talk_share), "${(share.me * 100).roundToInt()}%", null, stringResource(band), watch))
        }
        add(
            Kpi(
                stringResource(R.string.delivery_kpi_pauses),
                stats.pauses.size.toString(),
                times,
                if (stats.pauses.isEmpty()) null else stringResource(R.string.delivery_kpi_avg_sec, seconds(avgPause)),
                watch = false,
            ),
        )
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        kpis.chunked(2).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                row.forEach { KpiTile(it, Modifier.weight(1f)) }
                if (row.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun KpiTile(kpi: Kpi, modifier: Modifier) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier = modifier
            .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(14.dp))
            .padding(12.dp)
            .semantics(mergeDescendants = true) {},
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(kpi.label, style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                text = kpi.value,
                style = MaterialTheme.typography.headlineSmall.copy(fontFeatureSettings = TABULAR),
                color = if (kpi.watch) ParleyTheme.colors.warningText else MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
            )
            kpi.unit?.let {
                Text(it, style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, modifier = Modifier.padding(bottom = 4.dp))
            }
        }
        Text(kpi.sub ?: " ", style = ParleyTextStyles.caption2, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// ── groups and cards ─────────────────────────────────────────────────────────

/**
 * A numbered section: the number (grey, monospaced) and title, what it covers
 * under them, and a hairline above — the summary's section rule.
 */
@Composable
private fun Group(number: String, @StringRes title: Int, @StringRes description: Int, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth()) {
        HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
        Spacer(Modifier.height(20.dp))
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = number,
                style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = 2.dp),
            )
            Text(
                text = stringResource(title),
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.semantics { heading() },
            )
        }
        Spacer(Modifier.height(3.dp))
        Text(stringResource(description), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.height(16.dp))
        Column(verticalArrangement = Arrangement.spacedBy(16.dp), content = content)
    }
}

/**
 * The desktop's `Chart` card: a small grey title, the chart, and — under a
 * hairline — an optional one-line reading of it.
 */
@Composable
private fun ChartBlock(
    title: String,
    note: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, shape),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.semantics { heading() },
            )
            content()
        }
        if (note != null) {
            HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
            Box(Modifier.padding(horizontal = 14.dp, vertical = 9.dp)) { note() }
        }
    }
}

/** A chart's reading: text, then the moment it points at. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NoteLine(parts: List<Pair<String, Long>>, seek: (Long) -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        parts.forEachIndexed { index, (text, ms) ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                if (index > 0) Text("·", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.outline)
                Text(text, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Stamp(ms, seek)
            }
        }
    }
}

/**
 * The desktop's `Stamp`: a meeting moment as a small neutral outlined chip in
 * mono digits. On the phone it also jumps to that moment on 回放.
 */
@Composable
private fun Stamp(ms: Long, seek: (Long) -> Unit) {
    val clock = SpeechStats.clock(ms)
    val description = stringResource(R.string.result_play_from, clock)
    Box(
        modifier = Modifier
            .heightIn(min = 18.dp)
            .clip(RoundedCornerShape(4.dp))
            .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(4.dp))
            .clickable(role = Role.Button) { seek(max(0L, ms)) }
            .semantics { contentDescription = description }
            .padding(horizontal = 5.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = clock,
            style = ParleyTextStyles.caption2.copy(fontFamily = FontFamily.Monospace),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun Quiet(text: String) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

// ── charts ───────────────────────────────────────────────────────────────────

/** Chart marks are grey only, as on the desktop: emphasis, then normal. */
private class Marks(val strong: Color, val normal: Color)

@Composable
private fun marks(): Marks {
    val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    return Marks(strong = Color(0xFF8E8E93), normal = if (dark) Color(0xFF48484A) else Color(0xFFC7C7CC))
}

/** Pace over the meeting: a line per bucket over a light area, the average dashed across, the fastest and slowest marked. */
@Composable
private fun PaceChart(stats: SpeechStats, seek: (Long) -> Unit) {
    val points = stats.paceTimeline
    val values = points.map { it.perMin }
    val avg = stats.textPace ?: (values.sum().toDouble() / values.size).roundToInt()
    // The desktop's reduce keeps the first of equal values.
    val fastest = points.reduce { a, b -> if (b.perMin > a.perMin) b else a }
    val slowest = points.reduce { a, b -> if (b.perMin < a.perMin) b else a }
    val low = max(0, floor(min(values.min(), avg) * 0.85 / 10).toInt() * 10)
    val high = max(low + 10, ceil(max(values.max(), avg) * 1.08 / 10).toInt() * 10)
    val duration = max(stats.durationMs, 1L)
    val m = marks()
    val grid = MaterialTheme.colorScheme.outlineVariant
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val measurer = rememberTextMeasurer()
    val avgLabel = stringResource(R.string.delivery_chart_pace_avg, avg.toString())
    val labelStyle = ParleyTextStyles.caption2.copy(color = muted)
    ChartBlock(
        title = stringResource(R.string.delivery_chart_pace),
        note = {
            NoteLine(
                listOf(
                    stringResource(R.string.delivery_chart_pace_fastest, fastest.perMin.toString()) to fastest.atMs,
                    stringResource(R.string.delivery_chart_pace_slowest, slowest.perMin.toString()) to slowest.atMs,
                ),
                seek,
            )
        },
    ) {
        Row {
            YAxis(listOf(high, (low + high + 1) / 2, low).map { it.toString() }, Modifier.height(PACE_HEIGHT))
            Canvas(
                Modifier
                    .weight(1f)
                    .height(PACE_HEIGHT),
            ) {
                fun x(ms: Long) = size.width * ms.toFloat() / duration
                fun y(v: Int) = size.height * (1f - (v - low).toFloat() / (high - low))
                val dash = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()))
                listOf(low, (low + high + 1) / 2, high).forEach { v ->
                    drawLine(grid, Offset(0f, y(v)), Offset(size.width, y(v)), 0.5.dp.toPx(), pathEffect = dash)
                }
                val xs = points.map { x(it.atMs + stats.bucketMs / 2) }
                val ys = points.map { y(it.perMin) }
                val line = Path().apply {
                    moveTo(xs[0], ys[0])
                    for (i in 1 until xs.size) lineTo(xs[i], ys[i])
                }
                val area = Path().apply {
                    addPath(line)
                    lineTo(xs.last(), size.height)
                    lineTo(xs.first(), size.height)
                    close()
                }
                drawPath(area, m.normal.copy(alpha = 0.35f))
                drawPath(line, m.strong, style = Stroke(width = 1.5.dp.toPx(), cap = StrokeCap.Round))
                val avgY = y(avg)
                drawLine(
                    muted.copy(alpha = 0.6f),
                    Offset(0f, avgY),
                    Offset(size.width, avgY),
                    1.dp.toPx(),
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 4.dp.toPx())),
                )
                val measured = measurer.measure(avgLabel, labelStyle)
                drawText(
                    measured,
                    topLeft = Offset(
                        size.width - measured.size.width,
                        max(0f, avgY - measured.size.height - 2.dp.toPx()),
                    ),
                )
                val dot = 3.dp.toPx()
                drawCircle(m.strong, dot, Offset(x(fastest.atMs + stats.bucketMs / 2), y(fastest.perMin)))
                drawCircle(m.normal, dot, Offset(x(slowest.atMs + stats.bucketMs / 2), y(slowest.perMin)))
            }
        }
        TimeAxis(duration)
    }
}

/** Where the pauses fell: one thin bar per pause at its time, taller for longer ones, the longest darker. */
@Composable
private fun PauseChart(stats: SpeechStats, seek: (Long) -> Unit) {
    val pauses = stats.pauses
    val longest = pauses.reduce { a, b -> if (b.ms > a.ms) b else a }
    val top = max(1, ceil(longest.ms / 1000.0).toInt())
    val duration = max(stats.durationMs, 1L)
    val m = marks()
    val grid = MaterialTheme.colorScheme.outlineVariant
    ChartBlock(
        title = stringResource(R.string.delivery_chart_pauses),
        note = {
            NoteLine(listOf(stringResource(R.string.delivery_chart_pauses_longest, seconds(longest.ms.toDouble())) to longest.atMs), seek)
        },
    ) {
        Row {
            YAxis(listOf("${top}s", "0s"), Modifier.height(PAUSE_HEIGHT))
            Canvas(
                Modifier
                    .weight(1f)
                    .height(PAUSE_HEIGHT),
            ) {
                val dash = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()))
                listOf(0f, size.height).forEach { y ->
                    drawLine(grid, Offset(0f, y), Offset(size.width, y), 0.5.dp.toPx(), pathEffect = dash)
                }
                val bar = 3.dp.toPx()
                pauses.forEach { pause ->
                    val seconds = max(pause.ms / 1000.0, top * 0.03)
                    val h = (size.height * seconds / top).toFloat()
                    val x = (size.width * pause.atMs.toFloat() / duration).coerceIn(bar / 2, size.width - bar / 2)
                    drawRoundRect(
                        color = if (pause == longest) m.strong else m.normal,
                        topLeft = Offset(x - bar / 2, size.height - h),
                        size = Size(bar, h),
                        cornerRadius = CornerRadius(bar / 2),
                    )
                }
            }
        }
        TimeAxis(duration)
    }
}

/** The y axis's values, top to bottom, spread over the chart's height. */
@Composable
private fun YAxis(labels: List<String>, modifier: Modifier) {
    Column(modifier.padding(end = 6.dp), verticalArrangement = Arrangement.SpaceBetween, horizontalAlignment = Alignment.End) {
        labels.forEach {
            Text(it, style = ParleyTextStyles.caption2.copy(fontFeatureSettings = TABULAR), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** The shared time axis: start, middle and end of the meeting. */
@Composable
private fun TimeAxis(duration: Long) {
    Row(Modifier.fillMaxWidth().padding(start = 24.dp)) {
        val style = ParleyTextStyles.caption2.copy(fontFeatureSettings = TABULAR)
        val color = MaterialTheme.colorScheme.onSurfaceVariant
        Text(SpeechStats.clock(0), style = style, color = color)
        Spacer(Modifier.weight(1f))
        Text(SpeechStats.clock(duration / 2), style = style, color = color)
        Spacer(Modifier.weight(1f))
        Text(SpeechStats.clock(duration), style = style, color = color)
    }
}

/** Ranked horizontal bars: which words, how often, "n · p%" after each; the top one darker. */
@Composable
private fun WordBars(items: List<FillerCount>, total: Int) {
    val top = max(items.firstOrNull()?.count ?: 1, 1)
    val m = marks()
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        items.forEachIndexed { index, item ->
            Row(
                modifier = Modifier.semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = item.word,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.85f),
                    maxLines = 1,
                    modifier = Modifier.widthIn(min = 44.dp),
                )
                Box(
                    Modifier
                        .weight(1f)
                        .height(12.dp),
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth(item.count.toFloat() / top)
                            .widthIn(min = 4.dp)
                            .height(12.dp)
                            .clip(CircleShape)
                            .background(if (index == 0) m.strong else m.normal),
                    )
                }
                Text(
                    text = "${item.count} · ${(item.count.toDouble() / max(total, 1) * 100).roundToInt()}%",
                    style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = TABULAR),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** How often a word came twice in a row, and the first four of them with their moments. */
@Composable
private fun Repeats(stats: SpeechStats, seek: (Long) -> Unit) {
    if (stats.repetitions.isEmpty()) {
        Quiet(stringResource(R.string.delivery_chart_repeats_none))
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                stats.repetitions.size.toString(),
                style = MaterialTheme.typography.headlineSmall.copy(fontFeatureSettings = TABULAR),
                color = MaterialTheme.colorScheme.onSurface,
            )
            Text(
                stringResource(R.string.delivery_unit_times),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = 4.dp),
            )
        }
        Column {
            stats.repetitions.take(4).forEachIndexed { index, rep ->
                if (index > 0) HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
                Row(
                    modifier = Modifier.padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "「${rep.text}」",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.85f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.size(8.dp))
                    Stamp(rep.atMs, seek)
                }
            }
        }
    }
}

// ── 03 語氣與整體表達 ────────────────────────────────────────────────────────

@Composable
private fun Tone(ownRead: Boolean, read: DeliveryAssessment?, status: ArtifactDisplay?) {
    if (read == null) {
        ToneMissing(ownRead, status)
    } else {
        ToneReading(read)
    }
}

/**
 * No tone read on screen: the phone's own read in flight or failed, when this
 * is the user's; otherwise why there is none.
 */
@Composable
private fun ToneMissing(ownRead: Boolean, status: ArtifactDisplay?) {
    val pending = if (ownRead) toneStatusRes(status) else null
    if (pending != null && status != null) {
        SectionStatus(stringResource(pending), status)
    } else {
        Text(
            text = stringResource(if (ownRead) R.string.delivery_tone_desktop else R.string.delivery_tone_others),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** The line for a tone read still running, queued or failed; null for any other state. */
@StringRes
private fun toneStatusRes(status: ArtifactDisplay?): Int? = when (status) {
    ArtifactDisplay.RUNNING -> R.string.delivery_analyzing
    ArtifactDisplay.QUEUED -> R.string.delivery_queued
    ArtifactDisplay.ERROR -> R.string.delivery_error
    else -> null
}

@Composable
private fun ToneReading(read: DeliveryAssessment) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        ToneRow(stringResource(R.string.delivery_tone)) {
            Text(
                text = toneRes(read.tone)?.let { stringResource(it) } ?: read.tone,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                color = toneColor(read.tone),
            )
            if (read.toneEvidence.isNotEmpty()) {
                Text(
                    text = "“${read.toneEvidence}”",
                    style = MaterialTheme.typography.bodyMedium.copy(fontStyle = FontStyle.Italic),
                    color = muted,
                )
            }
        }
        FillerReading(read)
        if (read.summary.isNotEmpty()) {
            Text(read.summary, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.85f))
        }
        Text(stringResource(R.string.delivery_tone_advisory), style = ParleyTextStyles.caption2, color = MaterialTheme.colorScheme.outline)
    }
}

/** The AI's read of the filler words: fine or frequent, with its note. */
@Composable
private fun FillerReading(read: DeliveryAssessment) {
    val frequent = read.fillers.level == "frequent"
    val level = stringResource(if (frequent) R.string.delivery_filler_frequent else R.string.delivery_filler_ok)
    ToneRow(stringResource(R.string.delivery_fillers)) {
        Text(
            text = stringResource(R.string.delivery_chart_fillers_ai, level) +
                if (read.fillers.note.isEmpty()) "" else " · ${read.fillers.note}",
            style = MaterialTheme.typography.bodyMedium,
            color = if (frequent) ParleyTheme.colors.warningText else MaterialTheme.colorScheme.onSurface,
        )
    }
}

/** A labelled row of the tone group: the label in a fixed column, the reading beside it. */
@Composable
private fun ToneRow(label: String, content: @Composable ColumnScope.() -> Unit) {
    Row(Modifier.semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            label,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.widthIn(min = 44.dp),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp), content = content)
    }
}

/** The desktop's `toneClass`: neutral and firm are fine, sharp and up warn. */
@Composable
private fun toneColor(tone: String): Color = when (tone) {
    "rude", "aggressive" -> MaterialTheme.colorScheme.error
    "sharp" -> ParleyTheme.colors.warningText
    "warm" -> ParleyTheme.colors.success
    else -> MaterialTheme.colorScheme.onSurface
}

@StringRes
private fun toneRes(tone: String): Int? = when (tone) {
    "neutral" -> R.string.delivery_tone_neutral
    "warm" -> R.string.delivery_tone_warm
    "firm" -> R.string.delivery_tone_firm
    "sharp" -> R.string.delivery_tone_sharp
    "aggressive" -> R.string.delivery_tone_aggressive
    "rude" -> R.string.delivery_tone_rude
    else -> null
}

/** The desktop's `talkBand`: ≥65% of the talking reads as steamrolling, ≤35% as quiet. */
private fun talkBand(me: Double): Pair<Int, Boolean> = when {
    me >= 0.65 -> R.string.delivery_talk_high to true
    me <= 0.35 -> R.string.delivery_talk_low to false
    else -> R.string.delivery_talk_balanced to false
}

/** Seconds with one decimal, the desktop's `sec`. */
private fun seconds(ms: Double): String = String.format(Locale.ROOT, "%.1f", ms / 1000)

private val PACE_HEIGHT = 144.dp
private val PAUSE_HEIGHT = 120.dp
private const val TABULAR = "tnum"
