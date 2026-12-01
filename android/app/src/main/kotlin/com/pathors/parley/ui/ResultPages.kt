package com.pathors.parley.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.kit.ActionOwners
import com.pathors.parley.kit.ArtifactDisplay
import com.pathors.parley.kit.BriefMarkup
import com.pathors.parley.kit.BriefSections
import com.pathors.parley.ui.theme.ParleyTextStyles
import com.pathors.parley.ui.theme.ParleyTheme

/**
 * The result page's reading tabs — 總結, 後續行動, 筆記 and 會議背景 — the
 * desktop's `TabPage`, iOS `RecordingResultPages.swift`.
 *
 * The same page as the transcript: page-coloured, no cards, sections set apart
 * by whitespace and a hairline. Blue appears only on what can be tapped — and
 * every timestamp can: it hands its moment to `seek`, which switches to 回放,
 * sends the audio there and lights the turn.
 */

// ── 總結 ─────────────────────────────────────────────────────────────────────

/**
 * The brief as the desktop's report lays it out: whatever comes before the
 * first heading, then every section under a numbered heading — the prompt's
 * known headings in the reader's language, any other as the model wrote it.
 * The forward-looking section is not here: it reads under 後續行動.
 *
 * Where the phone runs the analysis, the analysis chip leads the tab (its
 * statuses and regenerate), and a brief that is queued, generating or failed
 * says so in place of the text.
 *
 * @param header the analysis chip, when there is one.
 * @param pending the line in place of the brief while it is not there yet.
 */
@Composable
internal fun SummaryPage(
    brief: String,
    pending: Pair<String, ArtifactDisplay>?,
    canGenerate: Boolean,
    offerHandoff: Boolean,
    seek: (Long) -> Unit,
    generate: () -> Unit,
    header: (@Composable () -> Unit)? = null,
) {
    ResultScroll {
        header?.let {
            it()
            Spacer(Modifier.size(20.dp))
        }
        when {
            pending != null && brief.isEmpty() -> SectionStatus(pending.first, pending.second)
            brief.isEmpty() -> NoSummary(canGenerate, offerHandoff, generate)
            else -> {
                if (pending != null) {
                    SectionStatus(pending.first, pending.second)
                    Spacer(Modifier.size(12.dp))
                }
                BriefLayout(brief, seek)
            }
        }
    }
}

@Composable
private fun BriefLayout(brief: String, seek: (Long) -> Unit) {
    val split = remember(brief) { BriefSections.split(brief) }
    if (split.sections.size < 2) {
        // A brief that cannot be cut is shown whole, as the desktop does.
        val whole = (listOf(split.lead) + split.sections.map { it.body }).filter { it.isNotEmpty() }.joinToString("\n\n")
        BriefProse(whole.ifEmpty { brief }, seek)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        if (split.lead.isNotEmpty()) BriefProse(split.lead, seek)
        split.sections.forEachIndexed { index, section ->
            val ruled = index > 0 || split.lead.isNotEmpty()
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (ruled) {
                    HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
                    Spacer(Modifier.size(12.dp))
                }
                Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "%02d".format(index + 1),
                        style = MaterialTheme.typography.labelMedium.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = FontFamily.Monospace,
                        ),
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(bottom = 2.dp),
                    )
                    Text(
                        text = briefHeading(section),
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.semantics { heading() },
                    )
                }
                BriefProse(section.body, seek)
            }
        }
    }
}

/**
 * Never a blank tab: a recording with no brief says so, and — where the
 * phone cannot make one — offers the hand-off to the user's own AI.
 */
@Composable
private fun NoSummary(canGenerate: Boolean, offerHandoff: Boolean, generate: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            text = stringResource(R.string.summary_empty),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (offerHandoff) {
            TextButton(onClick = generate, enabled = canGenerate, contentPadding = PaddingValues(vertical = 8.dp)) {
                Icon(Icons.Default.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(6.dp))
                Text(stringResource(R.string.summary_generate), style = MaterialTheme.typography.titleSmall)
            }
        }
    }
}

// ── 後續行動 ─────────────────────────────────────────────────────────────────

/**
 * The action items grouped by whose they are — the user first, then each
 * speaker who owns something, then people only named, then 未指定 — and
 * then the brief's forward-looking sections: the desktop's 後續行動, the same
 * question, what happens after this meeting. The headings are the speakers'
 * current labels, so a rename on 回放 renames them.
 */
@Composable
internal fun ActionsPage(
    groups: List<ActionOwners.Group<ActionItemRow>>,
    next: List<BriefSections.Section>,
    pending: Pair<String, ArtifactDisplay>?,
    canTick: Boolean,
    seek: (Long) -> Unit,
    tick: (id: String, done: Boolean) -> Unit,
) {
    ResultScroll {
        Column(verticalArrangement = Arrangement.spacedBy(32.dp)) {
            when {
                pending != null && groups.isEmpty() -> SectionStatus(pending.first, pending.second)
                groups.isEmpty() -> Text(
                    text = stringResource(R.string.report_actions_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                else -> Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
                    groups.forEach { OwnerGroup(it, canTick, seek, tick) }
                }
            }
            next.forEach { section ->
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = briefHeading(section),
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.semantics { heading() },
                    )
                    BriefProse(section.body, seek)
                }
            }
        }
    }
}

/** One owner's items under a header: a person mark (filled and tinted for the user), the name, the count. */
@Composable
private fun OwnerGroup(
    group: ActionOwners.Group<ActionItemRow>,
    canTick: Boolean,
    seek: (Long) -> Unit,
    tick: (String, Boolean) -> Unit,
) {
    val kind = group.kind
    val isSelf = kind is ActionOwners.Kind.Speaker && kind.isSelf
    Column {
        Row(
            modifier = Modifier
                .padding(bottom = 6.dp)
                .semantics(mergeDescendants = true) { heading() },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = when {
                    kind is ActionOwners.Kind.Unassigned -> ResultIcons.Unassigned
                    isSelf -> ResultIcons.PersonFilled
                    else -> ResultIcons.Person
                },
                contentDescription = null,
                tint = if (isSelf) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = group.name ?: stringResource(R.string.result_unassigned),
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = stringResource(R.string.result_items_count, group.items.size),
                style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = TABULAR),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
        Column(
            modifier = Modifier.padding(top = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            group.items.forEach { ActionRow(it, canTick, seek, tick) }
        }
    }
}

/**
 * One item as the desktop's 後續行動 draws it: a small light-grey card with the
 * tick, the text, and the moment it came from at the end of the first line. A
 * done item drops its card — what is left to do stands out, what is done recedes.
 */
@Composable
private fun ActionRow(
    item: ActionItemRow,
    canTick: Boolean,
    seek: (Long) -> Unit,
    tick: (String, Boolean) -> Unit,
) {
    val fill = actionCardFill()
    val cardColor by animateColorAsState(
        targetValue = if (item.done) fill.copy(alpha = 0f) else fill,
        animationSpec = tween(durationMillis = 200),
        label = "actionCard",
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(cardColor, RoundedCornerShape(10.dp))
            .padding(start = 6.dp, end = 12.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ActionCheck(item, canTick, tick)
        Text(
            text = item.text,
            style = MaterialTheme.typography.bodyMedium.copy(
                textDecoration = if (item.done) TextDecoration.LineThrough else null,
            ),
            color = if (item.done) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .weight(1f)
                .padding(top = 3.dp),
        )
        // 24dp tall against the 28dp tick: 2dp down centres it on the first line.
        item.atMs?.let { Box(Modifier.padding(top = 2.dp)) { MomentLink(it, seek) } }
    }
}

/** The light grey of Settings' and the Library's cards (#F7F7F7 / #1C2533), iOS `ActionsPage.cardFill`. */
@Composable
private fun actionCardFill(): Color =
    if (MaterialTheme.colorScheme.background.luminance() < 0.5f) Color(0xFF1C2533) else Color(0xFFF7F7F7)

/** The success green on a done item; a toggle only where the tick is kept (the sample). */
@Composable
private fun ActionCheck(item: ActionItemRow, canTick: Boolean, tick: (String, Boolean) -> Unit) {
    val done = stringResource(R.string.summary_done)
    val base = Modifier
        .size(28.dp)
        .clip(CircleShape)
    val modifier = if (canTick) {
        base
            .toggleable(value = item.done, role = Role.Checkbox, onValueChange = { tick(item.id, it) })
            .semantics { contentDescription = item.text }
    } else {
        base.clearAndSetSemantics { if (item.done) stateDescription = done }
    }
    Box(modifier, contentAlignment = Alignment.Center) {
        if (item.done) {
            Icon(Icons.Filled.CheckCircle, null, tint = ParleyTheme.colors.success, modifier = Modifier.size(22.dp))
        } else {
            Box(
                Modifier
                    .size(18.dp)
                    .border(1.5.dp, MaterialTheme.colorScheme.outline, CircleShape),
            )
        }
    }
}

// ── 筆記 / 會議背景 ───────────────────────────────────────────────────────────

/**
 * The notes typed during the meeting, or the background prepared before it —
 * read-only text out of the meeting context the desktop synced, under the
 * desktop's one-line caption. Timestamps in it seek, as everywhere.
 */
@Composable
internal fun ContextPage(caption: String, text: String, seek: (Long) -> Unit) {
    ResultScroll {
        Text(caption, style = ParleyTextStyles.caption2, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.size(10.dp))
        BriefProse(text, seek)
    }
}

// ── pieces ───────────────────────────────────────────────────────────────────

/** A reading tab's scroll: the page's gutters, top and bottom room. */
@Composable
internal fun ResultScroll(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(start = 20.dp, end = 20.dp, top = 18.dp, bottom = 40.dp),
        content = content,
    )
}

/** A section's heading: the prompt's known headings in the reader's language, any other as the model wrote it. */
@Composable
internal fun briefHeading(section: BriefSections.Section): String =
    section.key?.let { stringResource(it.labelRes()) } ?: section.title.trim(':', '：', ' ')

internal fun BriefSections.Key.labelRes(): Int = when (this) {
    BriefSections.Key.HIGHLIGHTS -> R.string.result_brief_highlights
    BriefSections.Key.DECISIONS -> R.string.result_brief_decisions
    BriefSections.Key.OPEN_QUESTIONS -> R.string.result_brief_open_questions
    BriefSections.Key.NEXT_AGENDA -> R.string.result_brief_next_agenda
    BriefSections.Key.WHERE_LANDED -> R.string.result_brief_where_landed
    BriefSections.Key.PAIN_OBJECTIONS -> R.string.result_brief_pain_objections
    BriefSections.Key.UNKNOWNS -> R.string.result_brief_unknowns
    BriefSections.Key.NEXT_STEPS -> R.string.result_brief_next_steps
    BriefSections.Key.OUTCOME -> R.string.result_brief_outcome
    BriefSections.Key.FELL_SHORT -> R.string.result_brief_fell_short
    BriefSections.Key.IMPROVE -> R.string.result_brief_improve
    BriefSections.Key.KEY_MOMENTS -> R.string.result_brief_key_moments
}

/**
 * Markdown-lite prose ([BriefMarkup]): paragraphs, bold, bullets, and `[m:ss]`
 * timestamps as links into 回放. Selectable, as the desktop's report is.
 */
@Composable
internal fun BriefProse(markdown: String, seek: (Long) -> Unit) {
    val paragraphs = remember(markdown) { BriefMarkup.paragraphs(markdown) }
    val link = MaterialTheme.colorScheme.primary
    val stampSize = MaterialTheme.typography.bodyMedium.fontSize
    // Remembered against the text, not the callback: the link reads whichever
    // callback is current when it is tapped.
    val latest = rememberUpdatedState(seek)
    SelectionContainer {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            paragraphs.forEach { runs ->
                val text = remember(runs, link, stampSize) {
                    briefParagraph(runs, link, stampSize) { ms -> latest.value(ms) }
                }
                Text(text = text, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface)
            }
        }
    }
}

/** A moment, as a way into 回放: a play glyph and the clock, in the tint because it can be tapped. */
@Composable
internal fun MomentLink(ms: Long, seek: (Long) -> Unit) {
    val clock = formatClock(ms)
    val description = stringResource(R.string.result_play_from, clock)
    Row(
        modifier = Modifier
            .heightIn(min = 24.dp)
            .clip(MaterialTheme.shapes.small)
            .clickable(role = Role.Button) { seek(ms) }
            .clearAndSetSemantics { contentDescription = description },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Icon(Icons.Default.PlayArrow, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(12.dp))
        Text(
            text = clock,
            style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = TABULAR),
            color = MaterialTheme.colorScheme.primary,
        )
    }
}

/** Tabular figures, so a column of clocks lines its digits up. */
private const val TABULAR = "tnum"
