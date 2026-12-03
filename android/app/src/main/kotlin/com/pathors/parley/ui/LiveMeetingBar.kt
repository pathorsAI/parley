package com.pathors.parley.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.meeting.MeetingService
import com.pathors.parley.meeting.MeetingState
import com.pathors.parley.meeting.isInProgress
import com.pathors.parley.ui.theme.ParleyTheme

/**
 * The way back to a meeting that is still recording (#803), iOS
 * `RecordingReturnBar`: along the bottom of the Library (and of a recording
 * opened from it) while the record screen is left for them mid-meeting — the
 * way Voice Memos does it. The recording screen's clock dot (red and pulsing,
 * grey and still once paused), 錄音中 or 已暫停 in the text colour, the time
 * ticking in grey in the clock's own type, a chevron up; a tap returns to the
 * recording screen. A solid capsule in the page's colour with a hairline and a
 * soft shadow — it floats over the page rather than being a part of it.
 *
 * Draws nothing unless a meeting is in progress ([MeetingService.activeSession]),
 * so it can be placed unconditionally.
 */
@Composable
internal fun RecordingReturnBar(onReturn: () -> Unit, modifier: Modifier = Modifier) {
    val session by MeetingService.activeSession.collectAsState()
    val meeting = session ?: return
    val state by meeting.state.collectAsState()
    if (!state.isInProgress) return
    val elapsed by meeting.elapsedMs.collectAsState()
    val paused = state == MeetingState.Paused
    val dot = if (paused) MaterialTheme.colorScheme.outline else ParleyTheme.colors.recording
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    val word = stringResource(if (paused) R.string.meeting_paused else R.string.meeting_recording)
    val time = formatElapsed(elapsed)
    val hint = stringResource(R.string.meeting_return_hint)
    val dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f
    val still = rememberAnimationsRemoved()
    val pulse = if (!paused && !still) {
        rememberInfiniteTransition(label = "return-bar-glyph").animateFloat(
            initialValue = 1f,
            targetValue = 0.35f,
            animationSpec = infiniteRepeatable(tween(RETURN_PULSE_MS), RepeatMode.Reverse),
            label = "return-bar-glyph-alpha",
        ).value
    } else {
        1f
    }
    Row(
        modifier = modifier
            .padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 10.dp)
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .shadow(
                elevation = 8.dp,
                shape = CircleShape,
                ambientColor = Color.Black.copy(alpha = 0.10f),
                spotColor = Color.Black.copy(alpha = 0.10f),
            )
            .clip(CircleShape)
            .background(if (dark) RETURN_BAR_DARK else RETURN_BAR_LIGHT, CircleShape)
            .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape)
            .clickable(role = Role.Button, onClickLabel = hint, onClick = onReturn)
            .semantics(mergeDescendants = true) { contentDescription = "$word $time" }
            .padding(horizontal = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // The recording screen's clock dot: red and pulsing, grey and still
        // once paused.
        Box(
            Modifier
                .size(9.dp)
                .alpha(pulse)
                .clip(CircleShape)
                .background(dot),
        )
        Spacer(Modifier.width(10.dp))
        Text(
            text = word,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
        )
        Spacer(Modifier.weight(1f).widthIn(min = 8.dp))
        // The time in the recording clock's own type (`ClockPill`), in grey.
        Text(
            text = time,
            style = MaterialTheme.typography.titleSmall.copy(fontFeatureSettings = "tnum"),
            fontWeight = FontWeight.Medium,
            color = grey,
            maxLines = 1,
        )
        Spacer(Modifier.width(10.dp))
        Icon(
            imageVector = Icons.Default.KeyboardArrowUp,
            contentDescription = null,
            tint = grey,
            modifier = Modifier.size(18.dp),
        )
    }
}

/** 4:05, or 1:04:05 past the hour — iOS `RecordingReturnBar.format`. */
internal fun formatElapsed(ms: Long): String {
    val s = (ms / 1000).coerceAtLeast(0L)
    return if (s >= 3600) {
        String.format(java.util.Locale.ROOT, "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
    } else {
        String.format(java.util.Locale.ROOT, "%d:%02d", s / 60, s % 60)
    }
}

private const val RETURN_PULSE_MS = 900

/**
 * The bar's solid white (the page's navy in dark mode, fully opaque), iOS
 * `systemBackground`.
 */
private val RETURN_BAR_LIGHT = Color(0xFFFFFFFF)
private val RETURN_BAR_DARK = Color(0xFF0C1620)
