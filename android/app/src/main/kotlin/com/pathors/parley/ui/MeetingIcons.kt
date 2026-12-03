package com.pathors.parley.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/**
 * The live meeting's glyphs the core Material icon set does not have, drawn
 * by hand for the same reason as [LibraryIcons]: `material-icons-extended`
 * would be thousands of classes for a few paths.
 */
internal object MeetingIcons {

    /**
     * A bolt in a ring — "the live transcript is over", iOS's
     * `bolt.horizontal.circle` on the same line. A ring and a bolt rather than a
     * warning triangle, because the recording is fine and only the live words
     * stopped.
     */
    val TranscriptStopped: ImageVector by lazy {
        ImageVector.Builder(
            name = "TranscriptStopped",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes(
                // The ring: two circles, the inner one cut out by even-odd.
                "M2,12a10,10 0 1,0 20,0a10,10 0 1,0 -20,0z" +
                    "M3.8,12a8.2,8.2 0 1,0 16.4,0a8.2,8.2 0 1,0 -16.4,0z" +
                    // The bolt, inside the cut-out, so even-odd fills it again.
                    "M13,6.5L8,13h3.5l-0.7,4.5L16,11h-3.6z",
            ),
            pathFillType = PathFillType.EvenOdd,
            fill = SolidColor(Color.Black),
        ).build()
    }

    /** Two bars — Pause, iOS's `pause.fill`; the core set has only Play. */
    val Pause: ImageVector by lazy {
        ImageVector.Builder(
            name = "Pause",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes("M6,5h4v14H6zM14,5h4v14h-4z"),
            fill = SolidColor(Color.Black),
        ).build()
    }

    /** A light bulb — a line to say after the other side's sentence, iOS's `lightbulb` (the coach). */
    val Lightbulb: ImageVector by lazy {
        ImageVector.Builder(
            name = "Lightbulb",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes(
                "M9,21c0,0.55 0.45,1 1,1h4c0.55,0 1,-0.45 1,-1v-1H9v1z" +
                    "M12,2C8.14,2 5,5.14 5,9c0,2.38 1.19,4.47 3,5.74V17c0,0.55 0.45,1 1,1h6" +
                    "c0.55,0 1,-0.45 1,-1v-2.26c1.81,-1.27 3,-3.36 3,-5.74 0,-3.86 -3.14,-7 -7,-7z" +
                    "M14.85,13.1l-0.85,0.6V16h-4v-2.3l-0.85,-0.6C7.8,12.16 7,10.63 7,9" +
                    "c0,-2.76 2.24,-5 5,-5s5,2.24 5,5c0,1.63 -0.8,3.16 -2.15,4.1z",
            ),
            fill = SolidColor(Color.Black),
        ).build()
    }

    /** A question in a speech bubble — directions offered in a lull, iOS's `questionmark.bubble`. */
    val QuestionBubble: ImageVector by lazy {
        ImageVector.Builder(
            name = "QuestionBubble",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes(
                "M19,2H5c-1.11,0 -2,0.9 -2,2v14c0,1.1 0.89,2 2,2h4l3,3 3,-3h4c1.1,0 2,-0.9 2,-2V4" +
                    "c0,-1.1 -0.9,-2 -2,-2zM19,18h-4.83l-0.59,0.59L12,20.17l-1.59,-1.59 -0.58,-0.58H5V4h14v14z" +
                    "M11,15h2v2h-2zM12,6c-2.21,0 -4,1.79 -4,4h2c0,-1.1 0.9,-2 2,-2s2,0.9 2,2" +
                    "c0,2 -3,1.75 -3,5h2c0,-2.25 3,-2.5 3,-5 0,-2.21 -1.79,-4 -4,-4z",
            ),
            fill = SolidColor(Color.Black),
        ).build()
    }
}
