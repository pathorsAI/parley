package com.pathors.parley.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import com.pathors.parley.kit.LiveSuggest
import com.pathors.parley.kit.LiveSuggestCard
import com.pathors.parley.kit.LiveSuggestEngine
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/**
 * The meeting panel's two tabs — the desktop meeting window's 逐字稿 and 教練
 * (its 筆記 tab stays on the desktop: nobody types notes on a phone while
 * talking). iOS `LivePanelTab`.
 */
internal enum class LivePanelTab { TRANSCRIPT, COACH }

/**
 * The live suggestions for the meeting in progress (#804): one
 * [LiveSuggestEngine] for the process, like [com.pathors.parley.meeting.MeetingService.activeSession],
 * so leaving the record screen for the Library mid-meeting and coming back
 * finds the same coach tab, with the same cards, on the same tab. A new
 * meeting starts it afresh ([adopt]).
 *
 * The engine's requests go to Parley Cloud through [cloud], which the record
 * screen hands the app's client on arrival — iOS `CoachTransport`.
 */
internal object LiveCoach {
    @Volatile
    var cloud: CloudClient? = null

    val engine: LiveSuggestEngine by lazy {
        LiveSuggestEngine(
            send = { body ->
                val client = cloud ?: throw CloudException(status = 401, message = "Not signed in")
                client.liveSuggest(body)
            },
            // The engine is main-thread only, as the record screen ticks it.
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Main),
        )
    }

    /** 逐字稿 or 教練, over the meeting panel. */
    var panelTab by mutableStateOf(LivePanelTab.TRANSCRIPT)

    /** The meeting (and the draft it came from) the engine and the tab were last set up for. */
    private var adopted: Pair<Any, String?>? = null

    /**
     * Called as the record screen shows [meeting]: true the first time it
     * sees that meeting (or that meeting with another draft, which only the
     * demo does), when the engine is reset and the panel opens on 教練 for a
     * meeting started from a draft — the phone propped beside the laptop is
     * the cheat sheet — else on 逐字稿.
     */
    fun adopt(meeting: Any, draftId: String?): Boolean {
        val key = meeting to draftId
        if (adopted == key) return false
        val sameMeeting = adopted?.first === meeting
        adopted = key
        if (!sameMeeting) engine.reset()
        panelTab = if (draftId != null) LivePanelTab.COACH else LivePanelTab.TRANSCRIPT
        return true
    }

    /** The language the cloud answers in: "zh-TW" for a Chinese locale, else "en". */
    fun language(locale: Locale): String = if (locale.language == "zh") "zh-TW" else "en"
}

/**
 * The tab strip over the meeting panel, drawn like the desktop meeting
 * window's and iOS `LivePanelTabs`: the selected tab is the panel's own fill
 * with its top corners rounded, so it rises out of the panel; the other is
 * just its word.
 */
@Composable
internal fun LivePanelTabs(selection: LivePanelTab, onSelect: (LivePanelTab) -> Unit, fill: Color) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
        PanelTab(stringResource(R.string.meeting_tab_transcript), selection == LivePanelTab.TRANSCRIPT, fill) {
            onSelect(LivePanelTab.TRANSCRIPT)
        }
        PanelTab(stringResource(R.string.meeting_tab_coach), selection == LivePanelTab.COACH, fill) {
            onSelect(LivePanelTab.COACH)
        }
    }
}

@Composable
private fun androidx.compose.foundation.layout.RowScope.PanelTab(
    title: String,
    selected: Boolean,
    fill: Color,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .weight(1f)
            .clip(TAB_SHAPE)
            .background(if (selected) fill else Color.Transparent, TAB_SHAPE)
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(top = 10.dp, bottom = if (selected) 12.dp else 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
        )
    }
}

private val TAB_SHAPE = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp)
private val CARD_SHAPE = RoundedCornerShape(10.dp)

/**
 * 教練: the live suggestions, as the desktop meeting window's coach tab shows
 * them (iOS `LiveCoachFeed`) — the opening agenda first while it lasts, then
 * every suggestion this meeting, oldest at the top, the one on screen now
 * highlighted at the bottom. A light bulb marks a line to say after the other
 * side's sentence, a question bubble the directions offered in a lull.
 *
 * Suggestions come from a meeting started from a draft (its background,
 * agenda and playbook are what they draw on), so without one the tab says so.
 */
@Composable
internal fun LiveCoachFeed(engine: LiveSuggestEngine, hasDraft: Boolean, signedIn: Boolean) {
    when {
        !signedIn -> CoachMessage(stringResource(R.string.coach_needs_sign_in))
        !hasDraft -> CoachMessage(stringResource(R.string.coach_needs_draft))
        else -> CoachList(engine)
    }
}

@Composable
private fun CoachList(engine: LiveSuggestEngine) {
    val log by engine.log.collectAsState()
    val current by engine.current.collectAsState()
    val opening by engine.openingAgenda.collectAsState()
    val groups = remember(log) { LiveSuggest.shownGroups(log) }
    val currentGroup = current?.let { card -> groups.indexOfLast { g -> g.items.any { it.id == card.id } } } ?: -1
    val listState = rememberLazyListState()
    // The newest suggestion is the one to read: keep it in view.
    val lastIndex = (if (opening.isEmpty()) 0 else 1) + (if (log.isEmpty() && opening.isEmpty()) 1 else 0) + groups.size - 1
    LaunchedEffect(log.size) {
        if (lastIndex >= 0) listState.animateScrollToItem(lastIndex)
    }
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (opening.isNotEmpty()) {
            item(key = "opening") { OpeningCard(opening) }
        }
        if (log.isEmpty() && opening.isEmpty()) {
            item(key = "empty") {
                Text(
                    text = stringResource(R.string.coach_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                )
            }
        }
        itemsIndexed(groups, key = { _, g -> g.items.first().id + "@" + g.atMs }) { index, group ->
            SuggestionCard(group, isCurrent = index == currentGroup)
        }
    }
}

/** 先從這些開始: the agenda's first items, held on screen while the meeting opens. */
@Composable
private fun OpeningCard(items: List<String>) {
    val primary = MaterialTheme.colorScheme.primary
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CARD_SHAPE)
            .background(MaterialTheme.colorScheme.surface, CARD_SHAPE)
            .border(1.dp, primary.copy(alpha = 0.35f), CARD_SHAPE)
            .padding(12.dp)
            .semantics(mergeDescendants = true) {},
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                imageVector = Icons.AutoMirrored.Filled.List,
                contentDescription = null,
                tint = primary,
                modifier = Modifier.size(14.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = stringResource(R.string.coach_start_with),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = primary,
            )
        }
        items.forEach { item ->
            Text(
                text = item,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

/** One card: the lines shown together (a lull's directions), its glyph, and its moment on the meeting clock. */
@Composable
private fun SuggestionCard(group: LiveSuggest.ShownGroup, isCurrent: Boolean) {
    val primary = MaterialTheme.colorScheme.primary
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CARD_SHAPE)
            .background(if (isCurrent) MaterialTheme.colorScheme.surface else Color.Transparent, CARD_SHAPE)
            .border(1.dp, if (isCurrent) primary.copy(alpha = 0.35f) else Color.Transparent, CARD_SHAPE)
            .padding(12.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.Top,
    ) {
        Icon(
            imageVector = if (group.mode == LiveSuggest.Mode.LULL) MeetingIcons.QuestionBubble else MeetingIcons.Lightbulb,
            contentDescription = null,
            tint = if (isCurrent) primary else MaterialTheme.colorScheme.outline,
            modifier = Modifier.padding(top = 2.dp).size(16.dp),
        )
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            group.items.forEach { item: LiveSuggestCard ->
                Text(
                    text = item.text,
                    style = if (isCurrent) MaterialTheme.typography.bodyLarge else MaterialTheme.typography.bodyMedium,
                    color = if (isCurrent) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = coachClock(group.atMs),
            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.colorScheme.outline,
            modifier = Modifier.padding(top = 2.dp),
        )
    }
}

/** What the tab needs before it can coach: a sign-in, or a meeting started from a draft. */
@Composable
private fun CoachMessage(text: String) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = MeetingIcons.Lightbulb,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.outline,
            modifier = Modifier.size(26.dp),
        )
        Spacer(Modifier.size(10.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

/** 1:32 — a card's moment on the meeting clock. */
private fun coachClock(ms: Long): String {
    val s = ms / 1000
    return String.format(Locale.ROOT, "%d:%02d", s / 60, s % 60)
}
