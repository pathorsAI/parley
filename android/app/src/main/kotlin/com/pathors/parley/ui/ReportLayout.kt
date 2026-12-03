package com.pathors.parley.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import com.pathors.parley.kit.ArtifactDisplay
import com.pathors.parley.kit.BriefMarkup
import com.pathors.parley.kit.StudyArtifact
import com.pathors.parley.study.RecordingStudy

/**
 * Which analyses the result page says something about, and what each says
 * about its artifact — null for one with nothing to say. Pure, so the rules
 * are testable:
 *
 * - an artifact with content is shown;
 * - with the pipeline running here, an artifact that is queued, generating or
 *   failed says so (in place of, or over, its content), and a finished empty
 *   one says so; an untouched one (auto-analysis off) says nothing;
 * - nothing at all is the empty state.
 *
 * The tabs read it: 總結 the brief's line, 後續行動 the action items', 評分
 * the delivery read's.
 */
internal data class ReportLayout(
    val brief: ArtifactDisplay?,
    val actions: ArtifactDisplay?,
    val timeline: ArtifactDisplay?,
    val delivery: ArtifactDisplay?,
) {
    val empty: Boolean get() = brief == null && actions == null && timeline == null && delivery == null

    companion object {
        fun of(state: RecordingDetailViewModel.UiState, study: RecordingStudy?): ReportLayout {
            fun section(artifact: StudyArtifact, hasContent: Boolean): ArtifactDisplay? {
                if (study == null) return if (hasContent) ArtifactDisplay.DONE else null
                val display = study.display(artifact)
                return when {
                    display != ArtifactDisplay.IDLE -> display
                    hasContent -> ArtifactDisplay.DONE
                    else -> null
                }
            }
            return ReportLayout(
                brief = section(StudyArtifact.BRIEF, state.brief.isNotEmpty()),
                actions = section(StudyArtifact.ACTIONS, state.actionItems.isNotEmpty()),
                timeline = section(StudyArtifact.FINDINGS, state.findings.isNotEmpty()),
                delivery = section(StudyArtifact.DELIVERY, state.delivery != null),
            )
        }
    }
}

/**
 * One paragraph of the brief as one string, so it wraps as prose. Bold runs
 * take the semibold face; a timestamp is a link, in the tint because it can be
 * tapped, that hands its moment to [onJump].
 */
internal fun briefParagraph(
    runs: List<BriefMarkup.Run>,
    link: Color,
    stampSize: TextUnit,
    onJump: (Long) -> Unit,
): AnnotatedString = buildAnnotatedString {
    for (run in runs) {
        when (run) {
            is BriefMarkup.Run.Text ->
                if (run.bold) {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(run.text) }
                } else {
                    append(run.text)
                }

            is BriefMarkup.Run.Timestamp -> withLink(
                LinkAnnotation.Clickable(
                    tag = "moment:${run.ms}",
                    styles = TextLinkStyles(
                        style = SpanStyle(
                            color = link,
                            fontSize = stampSize,
                            fontFeatureSettings = TABULAR_FIGURES,
                        ),
                    ),
                    linkInteractionListener = { onJump(run.ms) },
                ),
            ) { append(run.label) }
        }
    }
}

/** Tabular figures, so a column of clocks lines its digits up. */
private const val TABULAR_FIGURES = "tnum"
