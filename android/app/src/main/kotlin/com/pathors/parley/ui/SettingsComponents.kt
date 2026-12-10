package com.pathors.parley.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.ui.theme.ParleyTheme

/**
 * The settings grammar — iOS #788's `SettingsGroup` / `SettingsDivider` /
 * `settingsRow`, for the account sheet and the screens it opens.
 *
 * A group is a header, a card of rows and an optional footer. The card is
 * [ParleyTheme.colors]`.settingsCard` on the page background, 12dp corners,
 * 16dp in from the page's edges; rows are 16dp in from the card's and at least
 * 52dp tall; a hairline divider sits between rows, inset to where the text
 * starts, and never after the last one. Header and footer text lines up with
 * the rows' text, not with the card.
 *
 * Colour is part of the grammar: an action row is `primary`, and red is only
 * for a destructive row ([SettingsActionRow] `destructive`) — the two are never
 * meant to share a group.
 */
internal object SettingsMetrics {
    /** From the page's edge to the card's. */
    val CardInset: Dp = 16.dp

    /** From the card's edge to a row's text. */
    val RowPadding: Dp = 16.dp

    val RowMinHeight: Dp = 52.dp
    val CardRadius: Dp = 12.dp

    /** Between one group's footer (or card) and the next group's header. */
    val GroupSpacing: Dp = 24.dp

    /** Header to card, card to footer. */
    val CaptionGap: Dp = 6.dp
}

/** A header, a card holding [content]'s rows, and an optional footer. */
@Composable
internal fun SettingsGroup(
    modifier: Modifier = Modifier,
    header: String? = null,
    footer: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier.fillMaxWidth()) {
        if (header != null) SettingsGroupHeader(header)
        val shape = RoundedCornerShape(SettingsMetrics.CardRadius)
        Column(
            modifier = Modifier
                .padding(horizontal = SettingsMetrics.CardInset)
                .fillMaxWidth()
                .clip(shape)
                .background(ParleyTheme.colors.settingsCard, shape),
            content = content,
        )
        if (footer != null) SettingsGroupFooter(footer)
    }
}

/** A group's title, lined up with its rows' text. Also used on its own in a lazy list. */
@Composable
internal fun SettingsGroupHeader(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = modifier
            .fillMaxWidth()
            .padding(
                start = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                end = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                bottom = SettingsMetrics.CaptionGap,
            ),
    )
}

/** The note under a group's card, lined up with its rows' text. */
@Composable
internal fun SettingsGroupFooter(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = modifier
            .fillMaxWidth()
            .padding(
                start = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                end = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                top = SettingsMetrics.CaptionGap,
            ),
    )
}

/**
 * A second page of the Settings sheet (Account, Connect AI): a back arrow and
 * the page's name, centred — the sheet's own small top bar, since the page is
 * not a route with an app bar of its own — over [content]'s groups, scrolling.
 */
@Composable
internal fun SettingsSubPage(
    title: String,
    onBack: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        SettingsSubPageTopBar(title, onBack)

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(top = 8.dp, bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(SettingsMetrics.GroupSpacing),
            content = content,
        )
    }
}

/**
 * A second page's small top bar: a back arrow and the page's name, centred.
 * [SettingsSubPage] draws it over scrolling groups; a page with a layout of
 * its own (Settings › What's New, with its tabs) draws it directly.
 */
@Composable
internal fun SettingsSubPageTopBar(title: String, onBack: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onBack) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.action_back))
        }
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        // As wide as the back button, so the title sits in the middle.
        Spacer(Modifier.size(48.dp))
    }
}

/** The hairline between two rows of a card, inset to where the text starts. */
@Composable
internal fun SettingsDivider() {
    val hairline = (1f / LocalDensity.current.density).dp
    HorizontalDivider(
        modifier = Modifier.padding(start = SettingsMetrics.RowPadding),
        thickness = hairline,
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}

/**
 * Where a row sits in a card that a lazy list draws one item at a time: each
 * item paints its own slice of the card (the corners only on the ends) and the
 * divider under it unless it is the last.
 */
internal enum class CardSlice {
    ONLY,
    FIRST,
    MIDDLE,
    LAST,
    ;

    companion object {
        fun of(index: Int, count: Int): CardSlice = when {
            count <= 1 -> ONLY
            index == 0 -> FIRST
            index == count - 1 -> LAST
            else -> MIDDLE
        }
    }
}

/** One item's slice of a card, for a lazy list — see [CardSlice]. */
@Composable
internal fun SettingsCardSlice(
    slice: CardSlice,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val radius = SettingsMetrics.CardRadius
    val shape: Shape = when (slice) {
        CardSlice.ONLY -> RoundedCornerShape(radius)
        CardSlice.FIRST -> RoundedCornerShape(topStart = radius, topEnd = radius)
        CardSlice.LAST -> RoundedCornerShape(bottomStart = radius, bottomEnd = radius)
        CardSlice.MIDDLE -> RectangleShape
    }
    Column(
        modifier = modifier
            .padding(horizontal = SettingsMetrics.CardInset)
            .fillMaxWidth()
            .clip(shape)
            .background(ParleyTheme.colors.settingsCard, shape),
    ) {
        content()
        if (slice == CardSlice.FIRST || slice == CardSlice.MIDDLE) SettingsDivider()
    }
}

/**
 * One row of a card: the padding, the minimum height and, when [onClick] is
 * given, the whole row as the touch target.
 */
@Composable
internal fun SettingsRow(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    enabled: Boolean = true,
    role: Role = Role.Button,
    content: @Composable RowScope.() -> Unit,
) {
    val clickable = if (onClick != null) {
        Modifier.clickable(enabled = enabled, role = role, onClick = onClick)
    } else {
        Modifier
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(clickable)
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(horizontal = SettingsMetrics.RowPadding, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** A row's main text. */
@Composable
internal fun SettingsLabel(text: String, modifier: Modifier = Modifier, color: Color = Color.Unspecified) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyLarge,
        color = color,
        modifier = modifier,
    )
}

/** The value on the trailing side of a row, in the quiet colour. */
@Composable
internal fun SettingsValue(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier,
    )
}

/** A label over a caption, taking the row's free width. */
@Composable
private fun RowScope.LabelWithCaption(label: String, caption: String?) {
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        SettingsLabel(label)
        if (caption != null) {
            Text(
                text = caption,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** A row that opens a page: the label, an optional current value, and a chevron. */
@Composable
internal fun SettingsNavRow(label: String, value: String? = null, onClick: () -> Unit) {
    SettingsRow(onClick = onClick) {
        SettingsLabel(label, Modifier.weight(1f))
        if (value != null) SettingsValue(value)
        Icon(
            imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** A switch with its label and, under the label, an optional caption. The whole row toggles. */
@Composable
internal fun SettingsSwitchRow(
    label: String,
    caption: String? = null,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(value = checked, role = Role.Switch, onValueChange = onCheckedChange)
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(horizontal = SettingsMetrics.RowPadding, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LabelWithCaption(label, caption)
        Switch(checked = checked, onCheckedChange = null)
    }
}

/**
 * An action as a whole row of tinted text: `primary`, or `error` when it is
 * [destructive] (sign out, delete account — nothing else in Settings).
 */
@Composable
internal fun SettingsActionRow(
    label: String,
    destructive: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val color = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
    SettingsRow(onClick = onClick, enabled = enabled) {
        SettingsLabel(
            text = label,
            color = color,
            modifier = Modifier
                .weight(1f)
                .alpha(if (enabled) 1f else DISABLED_ALPHA),
        )
    }
}

/** A label and a read-only value on the trailing side — Version. */
@Composable
internal fun SettingsValueRow(label: String, value: String) {
    SettingsRow {
        SettingsLabel(label, Modifier.weight(1f))
        SettingsValue(value)
    }
}

/**
 * A setting with a few choices: the label, the current choice on the trailing
 * side with a drop-down arrow, and the choices in a menu anchored to the
 * trailing edge of the row.
 */
@Composable
internal fun SettingsMenuRow(
    label: String,
    value: String,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    menu: @Composable ColumnScope.() -> Unit,
) {
    Box(Modifier.fillMaxWidth()) {
        SettingsRow(onClick = { onExpandedChange(true) }) {
            SettingsLabel(label)
            Row(
                modifier = Modifier.weight(1f),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SettingsValue(value, Modifier.weight(1f, fill = false))
                Icon(
                    imageVector = Icons.Default.ArrowDropDown,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Box(Modifier.align(Alignment.BottomEnd)) {
            DropdownMenu(expanded = expanded, onDismissRequest = { onExpandedChange(false) }, content = menu)
        }
    }
}

/**
 * The two glyphs Settings needs that the core icon set lacks — Material
 * Symbols paths drawn by hand, as [LibraryIcons] does and for the same reason.
 */
internal object SettingsIcons {

    /** A cloud with an up arrow — recordings waiting to sync (iOS `icloud.and.arrow.up`). */
    val CloudUpload: ImageVector by lazy {
        icon(
            "CloudUpload",
            "M19.35,10.04C18.67,6.59 15.64,4 12,4 9.11,4 6.6,5.64 5.35,8.04 2.34,8.36 0,10.91 0,14" +
                "c0,3.31 2.69,6 6,6h13c2.76,0 5,-2.24 5,-5 0,-2.64 -2.05,-4.78 -4.65,-4.96z" +
                "M14,13v4h-4v-4H7l5,-5 5,5h-3z",
        )
    }

    /** A box with an arrow leaving it — the row opens somewhere outside the app. */
    val OpenInNew: ImageVector by lazy {
        icon(
            "OpenInNew",
            "M19,19H5V5h7V3H5c-1.11,0 -2,0.9 -2,2v14c0,1.1 0.89,2 2,2h14c1.1,0 2,-0.9 2,-2v-7h-2v7z" +
                "M14,3v2h3.59l-9.83,9.83 1.41,1.41L19,6.41V10h2V3h-7z",
        )
    }

    private fun icon(name: String, path: String): ImageVector =
        ImageVector.Builder(
            name = name,
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes(path),
            fill = SolidColor(Color.Black),
        ).build()
}

/** Material's disabled-content alpha. */
private const val DISABLED_ALPHA = 0.38f

