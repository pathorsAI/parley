package com.pathors.parley.screenshot

import android.net.Uri
import com.pathors.parley.BuildConfig
import com.pathors.parley.cloud.CloudFolder
import com.pathors.parley.cloud.CloudInvitation
import com.pathors.parley.cloud.CloudOrg
import com.pathors.parley.cloud.CloudUser
import com.pathors.parley.cloud.HostedQuota
import com.pathors.parley.cloud.OrgRole
import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.cloud.RecordingSource
import com.pathors.parley.cloud.RecordingSummary
import com.pathors.parley.kit.CloudDraftTodo
import com.pathors.parley.kit.CloudMeetingDraft
import com.pathors.parley.kit.FilingFolderSuggestion
import com.pathors.parley.kit.FilingSuggestion
import com.pathors.parley.kit.GettingStartedState
import com.pathors.parley.kit.Lexicon
import com.pathors.parley.kit.LexiconPair
import com.pathors.parley.kit.LexiconTerm
import com.pathors.parley.kit.LiveSuggest
import com.pathors.parley.kit.LiveSuggestCard
import com.pathors.parley.kit.SampleManifest
import com.pathors.parley.kit.StageStatus
import com.pathors.parley.kit.StudyArtifact
import com.pathors.parley.study.RecordingStudy
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.library.FolderColor
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.meeting.ChosenFolder
import com.pathors.parley.meeting.DraftSnapshot
import com.pathors.parley.meeting.EndedMeeting
import com.pathors.parley.meeting.ImportFailure
import com.pathors.parley.meeting.ImportState
import com.pathors.parley.meeting.ImportTranscript
import com.pathors.parley.meeting.MeetingAgenda
import com.pathors.parley.meeting.MeetingChoices
import com.pathors.parley.meeting.MeetingState
import com.pathors.parley.onboarding.SampleRecordingStore
import java.util.Calendar
import java.util.Locale
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Deterministic demo state for Play Store screenshots — debug builds only.
 *
 * Why this exists: every screen the store listing needs is behind the sign-in
 * wall, and the wall is behind a real account. Capturing by hand means signing a
 * device into a live account, which is (a) slow, (b) impossible to reproduce
 * exactly next release, and (c) puts real customer data one mis-tap away from a
 * public store listing. This is the Android half of iOS
 * `ios/App/Parley/ScreenshotDemo.swift`, and it makes the same three promises:
 *
 *  1. **Signed in without a token.** [enabled] short-circuits the sign-in wall in
 *     `ParleyRoot`; nothing is ever written to the auth DataStore.
 *  2. **No network, ever.** Every cloud call the UI would make is answered from
 *     the fixtures below, so a reviewer's (or CI's) offline machine captures the
 *     same frames as a connected one, and production is never touched.
 *  3. **No residue.** The flag and the navigation cue live in memory only. There
 *     is no disk write, no pending-upload queue entry, no notification, no
 *     microphone. `parley://demo/off` (or a process restart) leaves the app
 *     exactly as it was.
 *
 * Driven entirely by deep links, the way iOS is driven by `simctl openurl` —
 * input automation on an emulator is unreliable, `am start` is not:
 *
 * ```
 * adb shell am start -a android.intent.action.VIEW -d "'parley://demo/library'"
 * ```
 *
 * Routes: `library` (the overview it opens on), `library-all` (the full list,
 * as See all opens it), `library-folders` (every folder, as 資料夾's See all
 * opens it), `library-folder-empty` (an empty folder's page, for its
 * empty state), `library-org` (the organization's library), the meeting
 * drafts (`library-overview-drafts`, the overview scrolled to them;
 * `library-drafts`, the full list; `library-draft` and `library-draft-short`,
 * a draft's read-only page), `transcript`,
 * `record` (alias `meeting`; a meeting in progress), `record-idle` (the record
 * screen before a meeting), `record-paused`, `record-draft` (a meeting started
 * from the 北風 draft, its draft open in the sheet), `record-coach` (the same
 * meeting on its 教練 tab, with made-up suggestions), `settled` (the result page an
 * ended meeting opens, filing card on top), `adjust` (the same, its folder
 * picker open), Settings (`settings`, alias `account`: the sheet's main page;
 * `settings-account`, its Account page; `settings-orgs`, the same with three
 * organizations; `settings-connect-ai`, its Connect AI page;
 * `settings-dictionary`, the personal dictionary over it — see
 * [SettingsScenario]), the result page's tabs (`result-summary`,
 * `result-actions`, `result-delivery`, `result-delivery-group`,
 * `result-replay`, `result-rename` — see [ResultScenario]), `movetofolder` (the transcript with the folder picker
 * open over sixteen folders — a review frame, not a store frame, the same one
 * iOS has), the import screen's endings (`import-partial`, `import-offline`,
 * `import-quota`, `import-signed-out`), the getting-started frames
 * (`checklist`, `checklist-partial`, `sample`, `share-menu` — see
 * [LAP_ROUTES]), the onboarding wizard's steps (`welcome`,
 * `onboarding-account`, `onboarding-signed-in`, `onboarding-org`,
 * `onboarding-invited`, `onboarding-joined`, `onboarding-perms`,
 * `onboarding-mic`, `onboarding-context`, `onboarding-done` — see
 * [OnboardingScenario]), and `off`.
 *
 * The meeting route takes an optional `?scenario=` naming a [MeetingScenario] —
 * the states a real meeting only reaches when a microphone is taken away or the
 * disk fills, which an emulator cannot be made to do on cue:
 *
 * ```
 * adb shell am start -a android.intent.action.VIEW -d "'parley://demo/meeting?scenario=mic-lost'"
 * ```
 *
 * Everything below is invented. No real company, person, account, or meeting is
 * represented, the only address is in the RFC-reserved `example.com`, and the
 * copy is written separately in English and Traditional Chinese — a screenshot
 * set that reads like a translation sells the product short in whichever store
 * it lands in.
 */
object DemoMode {

    /** The screens the listing needs, each addressable by its own URL. */
    enum class Screen {
        LIBRARY,
        TRANSCRIPT,
        MEETING,
        ACCOUNT,
        IMPORT,
        MOVE_TO_FOLDER,

        /** The bundled sample recording's detail screen. */
        SAMPLE,

        /** The same, with its share-and-copy menu open. */
        SHARE_MENU,

        /** The featured recording on its report face — see [ReportScenario]. */
        REPORT,

        /** The result page on one tab — see [ResultScenario]. */
        RESULT,
    }

    /** The result page's tabs a [ResultScenario] can open on. */
    enum class ResultPage { SUMMARY, ACTIONS, DELIVERY, REPLAY, NOTES, CONTEXT }

    /**
     * A frame of the result page — iOS `ScreenshotDemo`'s `summary`, `actions`,
     * `delivery`, `delivery-group`, `replay` and `rename-speaker`, under
     * `result-` names. [recordingId] is the fixture it opens; [renaming] opens
     * 回放's rename dialog on the first speaker, since nothing can tap;
     * [moreOpen] opens the 更多 ▾ menu the same way.
     */
    enum class ResultScenario(
        val route: String,
        val page: ResultPage,
        val recordingId: String = FEATURED_ID,
        val renaming: Boolean = false,
        val moreOpen: Boolean = false,
    ) {
        /** 總結, filed in Renewals. */
        SUMMARY("result-summary", ResultPage.SUMMARY),

        /** 後續行動 grouped by owner: the user, the client, someone only named, and nobody. */
        ACTIONS("result-actions", ResultPage.ACTIONS),

        /** 評分 for the user (marked), every section filled, with the desktop's tone read. */
        DELIVERY("result-delivery", ResultPage.DELIVERY),

        /** 評分 on a four-way call with no names: the speaker dropdown full. */
        DELIVERY_GROUP("result-delivery-group", ResultPage.DELIVERY, recordingId = GROUP_ID),

        /** 回放: the player and the transcript. */
        REPLAY("result-replay", ResultPage.REPLAY),

        /** 回放 with the rename dialog open on the first speaker. */
        RENAME("result-rename", ResultPage.REPLAY, renaming = true),

        /** 總結 with the 更多 ▾ menu open: 筆記 and 會議背景. */
        MORE("result-more", ResultPage.SUMMARY, moreOpen = true),

        /** 筆記, picked from 更多 ▾: the menu wears its name. */
        NOTES("result-notes", ResultPage.NOTES),

        /** 會議背景, picked from 更多 ▾. */
        CONTEXT("result-context", ResultPage.CONTEXT),
    }

    /** Which page of the Settings sheet a [SettingsScenario] opens. */
    enum class SettingsPage { MAIN, ACCOUNT, CONNECT_AI, DICTIONARY }

    /**
     * A frame of the Settings sheet (`AccountSheet`), opened without a tap.
     * [extraOrgs] gives the demo account two more organizations — an owner's
     * and a member's — beside [ORG_ID], for this frame only, so the Account
     * page's 組織 card and the account row's "N organizations" can be seen.
     */
    enum class SettingsScenario(
        val route: String,
        val page: SettingsPage,
        val extraOrgs: Boolean = false,
    ) {
        /** The main page: the account row, 錄音, 一般, 支援. */
        MAIN("settings", SettingsPage.MAIN),

        /** The Account page: who, 組織, 用量, sign out and delete. */
        ACCOUNT("settings-account", SettingsPage.ACCOUNT),

        /** The Account page with three organizations. */
        ORGS("settings-orgs", SettingsPage.ACCOUNT, extraOrgs = true),

        /** Connect AI: Add to Claude and the MCP server address. */
        CONNECT_AI("settings-connect-ai", SettingsPage.CONNECT_AI),

        /** The personal dictionary, opened over the sheet, with [lexicon]'s words. */
        DICTIONARY("settings-dictionary", SettingsPage.DICTIONARY),
    }

    /**
     * What the report face of the featured recording shows. The study never
     * runs in demo mode (no network); these pin its statuses so each state of
     * the generation chip and the report sections can be captured.
     */
    enum class ReportScenario(val route: String) {
        /** Every artifact done: brief, action items, timeline, delivery. */
        DONE("report"),

        /** Findings done, action items and delivery generating, the brief queued behind them. */
        ANALYZING("report-analyzing"),

        /** [DONE] with the analysis menu (statuses, regenerate) open. */
        MENU("report-menu"),
    }

    /**
     * The getting-started frames. Each seeds the in-memory checklist and sample
     * entry it needs, so the frame is the same on every run and nothing is
     * written to the stores a real user's lap lives in.
     */
    enum class Lap {
        /** A new account: nothing done, no sample, nothing in the library. */
        FRESH,

        /** Two of four done, the sample loaded, the fixture library under it. */
        PARTIAL,

        /** The sample loaded and nothing else changed. */
        SAMPLE,
    }

    /**
     * Which ending the import screen shows. Not store-listing material: these
     * exist so the states a person only meets when something goes wrong can be
     * looked at — and reviewed in both languages — without breaking a relay or
     * spending an account's quota to get there.
     */
    enum class ImportEnding {
        /** Saved, but the relay died partway: the transcript finishes later. */
        PARTIAL,

        /** The same, with the upload still waiting for the network. */
        PARTIAL_OFFLINE,

        /** Stopped: the hosted transcription quota is spent. */
        QUOTA,

        /** Stopped: the relay refused the session. */
        SIGNED_OUT,
    }

    /**
     * What the demo meeting screen is showing. [LIVE] is the store screenshot;
     * the rest exist so the recovery and warning states can be captured and
     * reviewed without a device that is actually losing its microphone.
     */
    enum class MeetingScenario(val route: String) {
        LIVE("live"),

        /** The record screen before any meeting — iOS `parley://demo/record-idle`. Its own route, `record-idle`. */
        IDLE("idle"),

        /** [LIVE], paused — iOS `parley://demo/record-paused`. Its own route, `record-paused`. */
        PAUSED("paused"),
        MIC_SILENCED("mic-silenced"),
        MIC_RECOVERING("mic-recovering"),

        /** Recovering for a moment, then back — shows the "back" notice. */
        MIC_BACK("mic-back"),
        MIC_LOST("mic-lost"),
        MIC_BROKEN("mic-broken"),
        STORAGE_LOW("storage-low"),

        /** Finished because the microphone was lost, not because of Stop. */
        INTERRUPTED("interrupted"),

        /**
         * Ended and uploaded: the result page, with the filing suggestion on
         * top — iOS `parley://demo/settled`. Also its own top-level route,
         * `settled`.
         */
        SETTLED("settled"),

        /** [SETTLED] with the filing card's folder picker open — iOS `parley://demo/adjust`. */
        ADJUST("adjust"),

        /**
         * [LIVE], started from a meeting draft: named and filed after it, with
         * the record screen's meeting-draft link. The draft is
         * the one 開始 was pressed on ([Navigation.draftChoices]), or the 北風
         * draft ([draftChoices]). `record-draft` also opens its sheet.
         */
        DRAFT("draft"),
        ;

        /** The meeting is over and uploaded: the result page, with the filing offer up. */
        val isSettled: Boolean get() = this == SETTLED || this == ADJUST

        companion object {
            fun fromRoute(route: String?): MeetingScenario =
                entries.firstOrNull { it.route == route } ?: LIVE
        }
    }

    /**
     * The onboarding wizard's frames — iOS `ScreenshotDemo.OnboardingScenario`,
     * under the same route names. [signedOut] ones stand in front of the
     * sign-in wall (the welcome and the account choice); the rest cover the
     * signed-in library, as the wizard does after a sign-in. Each names its
     * step explicitly, so the step saved on the device never overrides it.
     */
    enum class OnboardingScenario(val route: String, val signedOut: Boolean = false) {
        WELCOME("welcome", signedOut = true),
        ACCOUNT("onboarding-account", signedOut = true),
        ACCOUNT_CONFIRMED("onboarding-signed-in"),
        ORG("onboarding-org"),
        ORG_INVITED("onboarding-invited"),
        ORG_JOINED("onboarding-joined"),
        PERMS("onboarding-perms"),
        MIC("onboarding-mic"),
        CONTEXT("onboarding-context"),
        DONE("onboarding-done"),
    }

    private val _onboarding = MutableStateFlow<OnboardingScenario?>(null)

    /** The onboarding frame the last `parley://demo/…` asked for, if it was one. */
    val onboarding: StateFlow<OnboardingScenario?> = _onboarding.asStateFlow()

    /** The wizard was left (Skip, or one of its last buttons): back to the library. */
    fun clearOnboarding() {
        _onboarding.value = null
    }

    /**
     * Which page of the Library a request lands on — iOS's `library-…` routes.
     * Every request lands on the library first; these say where on it.
     */
    enum class LibraryPage(val route: String?) {
        /** The personal overview. */
        OVERVIEW(null),

        /** The full list, as See all opens it over the overview. */
        ALL("library-all"),

        /** [EMPTY_FOLDER_ID]'s page, as its card opens it: the empty folder state. */
        FOLDER_EMPTY("library-folder-empty"),

        /** Every folder in the scope, as 資料夾's See all opens it over the overview. */
        FOLDERS("library-folders"),

        /** The overview of the organization's library, as the scope switcher opens it. */
        ORG("library-org"),

        /**
         * The personal overview scrolled down to its meeting drafts, so
         * 即將開始的會議, the folders and 會議草稿 with its 查看全部 are in one frame.
         */
        OVERVIEW_DRAFTS("library-overview-drafts"),

        /** Every 會議草稿, as 查看全部 opens it over the overview. */
        DRAFTS("library-drafts"),

        /** [DRAFT_FULL_ID]'s read-only page: a draft with context and an agenda. */
        DRAFT("library-draft"),

        /** [DRAFT_SHORT_ID]'s read-only page: a draft with only a time and a folder. */
        DRAFT_SHORT("library-draft-short"),
    }

    /**
     * A navigation request. [serial] makes each one distinct so firing the same
     * URL twice re-navigates instead of being swallowed as "no change".
     */
    data class Navigation(
        val screen: Screen,
        val serial: Long,
        val scenario: MeetingScenario = MeetingScenario.LIVE,
        val report: ReportScenario? = null,
        val library: LibraryPage = LibraryPage.OVERVIEW,
        val result: ResultScenario? = null,
        /** [MeetingScenario.DRAFT]: the draft's sheet opens on arrival (`record-draft`). */
        val draftSheet: Boolean = false,
        /** [MeetingScenario.DRAFT] started from a draft's 開始 ([startDraft]); null = the 北風 draft. */
        val draftChoices: MeetingChoices? = null,
        /** [MeetingScenario.DRAFT] on its 教練 tab, with [coachCards] (`record-coach`). */
        val coachTab: Boolean = false,
        /** [Screen.ACCOUNT]: which frame of the Settings sheet. */
        val settings: SettingsScenario? = null,
    )

    private val _enabled = MutableStateFlow(false)

    /** Whether the app is serving fixtures instead of the cloud. */
    val enabled: StateFlow<Boolean> = _enabled.asStateFlow()

    private val _navigation = MutableStateFlow<Navigation?>(null)

    /** The screen the last `parley://demo/…` asked for. */
    val navigation: StateFlow<Navigation?> = _navigation.asStateFlow()

    private var serial = 0L

    /** Cheap synchronous read for the non-Compose injection points. */
    val isActive: Boolean get() = _enabled.value

    private val _importEnding = MutableStateFlow(ImportEnding.PARTIAL)

    /** The ending the last `parley://demo/import-…` asked for. */
    val importEnding: StateFlow<ImportEnding> = _importEnding.asStateFlow()

    /**
     * Handle a `parley://demo/…` deep link. Returns false for anything else — a
     * sign-in callback, or any route in a release build — so `MainActivity`'s
     * real handler still sees it.
     */
    fun handle(uri: Uri): Boolean {
        if (!BuildConfig.DEBUG) return false
        if (uri.scheme != SCHEME || uri.host != HOST) return false
        val route = uri.pathSegments.lastOrNull().orEmpty()
        if (route == ROUTE_OFF) {
            disable()
            return true
        }
        // Every other frame is of the product, not of the lap: no checklist.
        if (route !in LAP_ROUTES) resetLap()
        _onboarding.value = ONBOARDING_ROUTES[route]
        val screen = when (route) {
            in ONBOARDING_ROUTES -> Screen.LIBRARY
            "library", "recordings", in LIBRARY_ROUTES -> Screen.LIBRARY
            "transcript", "recording" -> Screen.TRANSCRIPT
            "record", "meeting", in MEETING_ROUTES -> Screen.MEETING
            ROUTE_ACCOUNT, in SETTINGS_ROUTES -> Screen.ACCOUNT
            "movetofolder" -> Screen.MOVE_TO_FOLDER
            in REPORT_ROUTES -> Screen.REPORT
            in RESULT_ROUTES -> Screen.RESULT
            in IMPORT_ROUTES -> {
                _importEnding.value = IMPORT_ROUTES.getValue(route)
                Screen.IMPORT
            }
            in LAP_ROUTES -> LAP_ROUTES.getValue(route).let { (screen, lap) ->
                seedLap(lap)
                screen
            }
            else -> return false
        }
        _enabled.value = true
        serial += 1
        _navigation.value = Navigation(
            screen = screen,
            serial = serial,
            scenario = MEETING_ROUTES[route]
                ?: MeetingScenario.fromRoute(uri.getQueryParameter(QUERY_SCENARIO)),
            report = REPORT_ROUTES[route],
            library = LIBRARY_ROUTES[route] ?: LibraryPage.OVERVIEW,
            result = RESULT_ROUTES[route],
            draftSheet = route == ROUTE_RECORD_DRAFT,
            coachTab = route == ROUTE_RECORD_COACH,
            settings = SETTINGS_ROUTES[route]
                ?: if (route == ROUTE_ACCOUNT) SettingsScenario.MAIN else null,
        )
        return true
    }

    /**
     * A draft's 開始 in the demo: no microphone and no meeting service, so the
     * demo record screen comes up as a meeting started from that draft
     * ([MeetingScenario.DRAFT]) — named and filed after it, with its button.
     * Nothing is taken into [com.pathors.parley.meeting.MeetingDraft] for a
     * real meeting, and nothing is hidden.
     */
    fun startDraft(choices: MeetingChoices) {
        if (!isActive) return
        serial += 1
        _navigation.value = Navigation(
            screen = Screen.MEETING,
            serial = serial,
            scenario = MeetingScenario.DRAFT,
            draftChoices = choices,
        )
    }

    /** Leave demo mode. In-memory only, so this is the whole clean-up. */
    fun disable() {
        _enabled.value = false
        _navigation.value = null
        _onboarding.value = null
        resetLap()
    }

    // ── getting started ──────────────────────────────────────────────────────

    /**
     * Closed, unless a lap route opens it: the store-listing frames are of the
     * product, and a checklist over them would date every screenshot.
     */
    private val STORE_FRAMES_CHECKLIST = GettingStartedState(dismissedAtMs = EPOCH_MS.toLong())

    private val _gettingStarted = MutableStateFlow(STORE_FRAMES_CHECKLIST)

    /** The checklist `GettingStartedStore` serves while demo mode is on. */
    val gettingStarted: StateFlow<GettingStartedState> = _gettingStarted.asStateFlow()

    private val _sampleEntry = MutableStateFlow<SampleRecordingStore.Entry?>(null)

    /** The sample's library entry `SampleRecordingStore` serves while demo mode is on. */
    val sampleEntry: StateFlow<SampleRecordingStore.Entry?> = _sampleEntry.asStateFlow()

    private val _emptyLibrary = MutableStateFlow(false)

    fun updateGettingStarted(transform: (GettingStartedState) -> GettingStartedState) {
        _gettingStarted.value = transform(_gettingStarted.value)
    }

    fun setSampleEntry(entry: SampleRecordingStore.Entry?) {
        _sampleEntry.value = entry
    }

    /** The `checklist` frame is a brand-new account's: the personal library lists nothing. */
    val isLibraryEmpty: Boolean get() = _emptyLibrary.value

    private fun resetLap() {
        _gettingStarted.value = STORE_FRAMES_CHECKLIST
        _sampleEntry.value = null
        _emptyLibrary.value = false
    }

    private fun seedLap(lap: Lap) {
        val sample = SampleRecordingStore.Entry(
            lang = SampleManifest.langFor(Locale.getDefault().language),
            addedAtMs = EPOCH_MS + HOUR_MS,
        )
        _emptyLibrary.value = lap == Lap.FRESH
        _sampleEntry.value = if (lap == Lap.FRESH) null else sample
        _gettingStarted.value = when (lap) {
            Lap.FRESH -> GettingStartedState()
            Lap.PARTIAL -> GettingStartedState(recorded = true, replayed = true)
            Lap.SAMPLE -> GettingStartedState(recorded = true)
        }
    }

    // ── language ─────────────────────────────────────────────────────────────

    /**
     * The demo copy follows the device locale, because the screenshot sets are
     * captured per-locale: a zh-TW capture has to be a Chinese screenshot all the
     * way down, transcript included.
     */
    private fun isChinese(locale: Locale): Boolean = locale.language == "zh"

    private fun t(locale: Locale, en: String, zh: String): String =
        if (isChinese(locale)) zh else en

    // ── account fixtures ─────────────────────────────────────────────────────

    fun user(locale: Locale = Locale.getDefault()): CloudUser = CloudUser(
        id = "demo-user",
        name = t(locale, "Alex Rivera", "李書瑋"),
        email = "alex@example.com",
    )

    fun quota(): HostedQuota = HostedQuota(
        plan = "free",
        sttSecondsUsed = 8_640.0,
        sttSecondsLimit = 36_000.0,
        llmCreditsUsed = 180.0,
        llmCreditsLimit = 500.0,
        periodResetTs = EPOCH_MS + 18 * DAY_MS,
    )

    // ── organization and folder fixtures ─────────────────────────────────────

    /** The one organization the demo account belongs to, as an admin. */
    const val ORG_ID = "demo-org"

    private const val RENEWALS_FOLDER_ID = "f-renewals"
    private const val NEW_BUSINESS_FOLDER_ID = "f-new"
    private const val PIPELINE_FOLDER_ID = "of-pipeline"
    private const val ACCOUNTS_FOLDER_ID = "of-accounts"

    /**
     * The personal folder nothing is filed in, so the overview's folder row
     * shows a card drawn without its papers, and `library-folder-empty` has an
     * empty page to open.
     */
    const val EMPTY_FOLDER_ID = "f-team"

    /**
     * The demo's folders come coloured — iOS seeds the same three — so the
     * library frames show the marks (a coloured card, its dot) without a tap.
     * Held in memory by `FolderColorStore`, never written.
     */
    val FOLDER_COLORS: Map<String, FolderColor> = mapOf(
        RENEWALS_FOLDER_ID to FolderColor.BLUE,
        NEW_BUSINESS_FOLDER_ID to FolderColor.GREEN,
        ACCOUNTS_FOLDER_ID to FolderColor.YELLOW,
    )

    fun orgs(locale: Locale = Locale.getDefault()): List<CloudOrg> {
        val team = CloudOrg(
            id = ORG_ID,
            name = t(locale, "Sales team", "業務團隊"),
            slug = "sales",
            role = OrgRole.ADMIN,
        )
        if (_navigation.value?.settings?.extraOrgs != true) return listOf(team)
        // `settings-orgs` only: one the account owns and one it is only a
        // member of, so every role label shows. No folders or recordings —
        // [orgFolders] and [orgRecordings] answer empty for them.
        return listOf(
            CloudOrg(
                id = "demo-org-studio",
                name = t(locale, "Harbor Studio", "港灣工作室"),
                slug = "harbor",
                role = OrgRole.OWNER,
            ),
            team,
            CloudOrg(
                id = "demo-org-design",
                name = t(locale, "Product design group", "產品設計小組"),
                slug = "design",
                role = OrgRole.MEMBER,
            ),
        )
    }

    /**
     * The personal dictionary the `settings-dictionary` frame (and any demo
     * run that opens the dictionary) shows instead of the phone's own: two
     * corrections in use, one still learning, and a few terms. Served, never
     * written — the real dictionary file is not touched.
     */
    fun lexicon(locale: Locale = Locale.getDefault()): Lexicon {
        val at = EPOCH_MS.toLong()
        val hour = HOUR_MS.toLong()
        return Lexicon(
            pairs = listOf(
                LexiconPair(t(locale, "parlay", "怕累"), "Parley", count = 4, updatedAt = at),
                LexiconPair(t(locale, "north wind", "北峰"), t(locale, "Northwind", "北風"), count = 2, updatedAt = at - hour),
                LexiconPair(t(locale, "Q B R", "季度會"), t(locale, "QBR", "季度檢討會"), count = 1, updatedAt = at - 2 * hour),
            ),
            terms = listOf(
                LexiconTerm(t(locale, "Alex Rivera", "李書瑋"), updatedAt = at),
                LexiconTerm(t(locale, "Northwind Sales", "北風業務部"), updatedAt = at - hour),
                LexiconTerm(t(locale, "renewal", "續約"), updatedAt = at - 2 * hour),
            ),
        )
    }

    /**
     * The invitation the onboarding's organization step offers in its
     * "invited" state — iOS `ScreenshotDemo.onboardingInvitation`. Pending with
     * no expiry, so [CloudInvitation.isLive] keeps it whatever the clock says.
     */
    fun onboardingInvitation(locale: Locale = Locale.getDefault()): CloudInvitation = CloudInvitation(
        id = "demo-invitation",
        organizationId = "demo-org-invite",
        organizationName = t(locale, "Northwind Sales", "北風業務部"),
        role = OrgRole.MEMBER,
        status = CloudInvitation.PENDING,
        expiresAtMs = null,
    )

    /**
     * What `CloudClient.myInvitations` would answer for the demo account: the
     * one [onboardingInvitation]. The organization step's other states need no
     * fixture of their own — "no invitations" is an empty list, and "joined"
     * is the names of [orgs] (or, after a demo create, the name typed in).
     */
    fun invitations(locale: Locale = Locale.getDefault()): List<CloudInvitation> =
        listOf(onboardingInvitation(locale))

    /**
     * The personal folders the overview's cards and the chip row show — iOS
     * `ScreenshotDemo.folders`: two with recordings in them and [EMPTY_FOLDER_ID],
     * which also makes the card row run past the screen's edge.
     */
    fun folders(locale: Locale = Locale.getDefault()): List<CloudFolder> = listOf(
        CloudFolder(id = RENEWALS_FOLDER_ID, name = t(locale, "Renewals", "續約")),
        CloudFolder(id = NEW_BUSINESS_FOLDER_ID, name = t(locale, "New business", "新客戶")),
        CloudFolder(id = EMPTY_FOLDER_ID, name = t(locale, "Team syncs", "團隊週會")),
    )

    /**
     * Enough folders that the picker has to scroll and its search earns its
     * place. The first two are the library's own, so the featured recording's
     * folder is ticked. Same names as iOS `ScreenshotDemo.pickerFolders`.
     */
    fun pickerFolders(locale: Locale = Locale.getDefault()): List<CloudFolder> {
        val more = listOf(
            "Halcyon Labs" to "晴光實驗室", "Meridian" to "子午線",
            "Acme Logistics" to "頂峰物流", "Blue Harbor Hotels" to "藍港酒店",
            "Café Luna" to "月光咖啡", "Evergreen Clinics" to "長青診所",
            "Foxglove Retail" to "毛地黃零售", "Granite Insurance" to "磐石保險",
            "Harbourline Freight" to "港線貨運", "Ironwood Motors" to "鐵木汽車",
            "Juniper Schools" to "杜松教育", "Kestrel Energy" to "紅隼能源",
            "Lumen Dental" to "流明牙醫",
        )
        return folders(locale) + more.mapIndexed { index, (en, zh) ->
            CloudFolder(id = "f-picker-$index", name = t(locale, en, zh))
        }
    }

    /** The organization's own folders. */
    fun orgFolders(orgId: String, locale: Locale = Locale.getDefault()): List<CloudFolder> =
        if (orgId != ORG_ID) {
            emptyList()
        } else {
            listOf(
                CloudFolder(
                    id = PIPELINE_FOLDER_ID,
                    name = t(locale, "Pipeline review", "業務檢討"),
                    orgId = ORG_ID,
                ),
                CloudFolder(
                    id = ACCOUNTS_FOLDER_ID,
                    name = t(locale, "Key accounts", "重點客戶"),
                    orgId = ORG_ID,
                ),
            )
        }

    /**
     * The team library — iOS `ScreenshotDemo.orgRecordings`: a different set
     * from the personal one, so switching the Library's scope to the
     * organization visibly changes the page — filed in the org's own folders,
     * one of them left outside a folder.
     */
    fun orgRecordings(orgId: String, locale: Locale = Locale.getDefault()): List<RecordingSummary> =
        if (orgId != ORG_ID) {
            emptyList()
        } else {
            listOf(
                RecordingSummary(
                    id = "demo-org-pipeline",
                    title = t(locale, "Weekly pipeline review", "每週業務檢討"),
                    source = RecordingSource.LIVE,
                    createdAt = EPOCH_MS - 2 * DAY_MS,
                    durationMs = 2_410_000.0,
                    speakerCount = 5,
                    hasAudio = true,
                    folderId = PIPELINE_FOLDER_ID,
                    snippet = t(
                        locale,
                        "Three deals slip to next quarter; Northwind renewal is the priority.",
                        "三個案子延到下一季；北風續約列為優先。",
                    ),
                ),
                RecordingSummary(
                    id = "demo-org-account",
                    title = t(locale, "Account plan — Halcyon Labs", "客戶經營規劃 — 晴光實驗室"),
                    source = RecordingSource.UPLOAD,
                    createdAt = EPOCH_MS - 6 * DAY_MS,
                    durationMs = 1_580_000.0,
                    speakerCount = 3,
                    hasAudio = true,
                    folderId = ACCOUNTS_FOLDER_ID,
                    snippet = t(
                        locale,
                        "Expand to the second business unit after the security review.",
                        "資安審查通過後，擴展到第二個事業部。",
                    ),
                ),
                RecordingSummary(
                    id = "demo-org-kickoff",
                    title = t(locale, "Quarter kickoff", "季度開工會議"),
                    source = RecordingSource.LIVE,
                    createdAt = EPOCH_MS - 15 * DAY_MS,
                    durationMs = 3_120_000.0,
                    speakerCount = 8,
                    hasAudio = false,
                    snippet = t(
                        locale,
                        "Targets set per region; weekly reviews move to Tuesdays.",
                        "各區目標確定；每週檢討改到週二。",
                    ),
                ),
            )
        }

    /**
     * What the account sheet's "Default save location" shows in demo mode —
     * the organization, into one of its folders, because that is the choice the
     * section's footer exists to explain.
     */
    fun saveDestination(): SaveDestination =
        SaveDestination(orgId = ORG_ID, folderId = PIPELINE_FOLDER_ID)

    // ── meeting drafts ───────────────────────────────────────────────────────

    /** The draft `library-draft` opens: the meeting starting soon, with context and an agenda. */
    const val DRAFT_FULL_ID = "demo-draft-northwind"

    /** The draft `library-draft-short` opens: the weekly sync, only a time and a folder. */
    const val DRAFT_SHORT_ID = "demo-draft-weekly"

    /**
     * The overview's meeting drafts — iOS `ScreenshotDemo.drafts`, draft for
     * draft: one starting within the hour, so 即將開始的會議 shows, and five
     * for 會議草稿 — tomorrow, later in the week, and one with no time yet —
     * one more than the section shows, so 查看全部 is there to open.
     *
     * Relative to [nowMs] rather than to the fixed epoch the recordings use,
     * because which section a draft sits in depends on the clock. Read-only,
     * as on a real phone.
     */
    fun drafts(
        locale: Locale = Locale.getDefault(),
        nowMs: Long = System.currentTimeMillis(),
    ): List<CloudMeetingDraft> {
        val minute = 60_000L
        val day = 24 * 60 * minute
        val now = nowMs / minute * minute
        // Tomorrow and later on a round half hour, as the desktop's time
        // picker offers them.
        fun on(days: Int, hour: Int, minuteOfHour: Int): Long =
            Calendar.getInstance().apply {
                timeInMillis = now + days * day
                set(Calendar.HOUR_OF_DAY, hour)
                set(Calendar.MINUTE, minuteOfHour)
                set(Calendar.SECOND, 0)
                set(Calendar.MILLISECOND, 0)
            }.timeInMillis
        fun todo(id: String, en: String, zh: String) = CloudDraftTodo(id = id, text = t(locale, en, zh))
        return listOf(
            CloudMeetingDraft(
                id = DRAFT_FULL_ID,
                title = t(locale, "Northwind renewal — pricing call", "北風工業續約 — 報價會議"),
                meetingAt = now + 25 * minute,
                meetingEndAt = now + 85 * minute,
                meetingContext = t(
                    locale,
                    "Lin Mei-hua (procurement lead) and Chen Wei (plant manager) from Northwind. Last month " +
                        "they asked for a two-year term at this year's price; finance can go to a 4% discount on " +
                        "two years, not more. Their main worry is delivery lead times after the Q3 delays.",
                    "北風工業採購主管林美華、廠長陳偉。上個月他們提出想簽兩年約、價格維持今年的水準；" +
                        "財務那邊兩年約最多能給 4% 折扣，再多不行。他們最在意的是第三季延遲之後的交期。",
                ),
                todos = listOf(
                    todo("t1", "Confirm the two-year term and start date", "確認兩年約與起約日"),
                    todo("t2", "Walk through the new delivery schedule", "說明新的交期安排"),
                    todo("t3", "Ask what volume they expect next year", "詢問明年預估用量"),
                ),
                meetingFolderId = RENEWALS_FOLDER_ID,
                updatedAt = now - 2 * day,
            ),
            CloudMeetingDraft(
                id = "demo-draft-harbor",
                title = t(locale, "Blue Harbor Hotels — first meeting", "藍港酒店 — 初次拜訪"),
                meetingAt = on(1, 10, 30),
                meetingEndAt = on(1, 11, 30),
                meetingContext = t(
                    locale,
                    "Referred by Northwind. Twelve properties, front desk calls handled in-house. " +
                        "Find out who signs off on new tools.",
                    "北風工業介紹。旗下十二間飯店，櫃台電話目前自己接。先弄清楚導入新工具由誰拍板。",
                ),
                todos = listOf(todo("t1", "Who decides, and by when", "誰決定、何時決定")),
                meetingFolderId = NEW_BUSINESS_FOLDER_ID,
                updatedAt = now - day,
            ),
            CloudMeetingDraft(
                id = DRAFT_SHORT_ID,
                title = t(locale, "Sales weekly sync", "業務週會"),
                meetingAt = on(3, 9, 0),
                meetingEndAt = on(3, 10, 0),
                meetingFolderId = EMPTY_FOLDER_ID,
                updatedAt = now - 3 * day,
            ),
            CloudMeetingDraft(
                id = "demo-draft-halcyon",
                title = t(locale, "Halcyon Labs — security review", "晴光實驗室 — 資安審查"),
                meetingAt = on(4, 14, 0),
                meetingEndAt = on(4, 15, 0),
                meetingFolderId = NEW_BUSINESS_FOLDER_ID,
                updatedAt = now - 2 * day,
            ),
            CloudMeetingDraft(
                id = "demo-draft-quarterly",
                title = t(locale, "Quarterly planning", "季度規劃"),
                meetingAt = on(6, 13, 30),
                meetingEndAt = on(6, 15, 0),
                meetingFolderId = EMPTY_FOLDER_ID,
                updatedAt = now - 5 * day,
            ),
            CloudMeetingDraft(
                id = "demo-draft-meridian",
                title = t(locale, "Meridian — contract questions", "子午線 — 合約問題"),
                meetingContext = t(
                    locale,
                    "They have questions on the data-retention clause. No date yet.",
                    "對方對資料保存條款有疑問，時間還沒約。",
                ),
                updatedAt = now - 4 * day,
            ),
        )
    }

    // ── library fixtures ─────────────────────────────────────────────────────

    /** The recording the `transcript` route opens: the fully analyzed one. */
    const val FEATURED_ID = "demo-renewal"

    private const val DISCOVERY_ID = "demo-discovery"

    /**
     * Not in the library: the featured meeting re-diarized over four unnamed
     * speakers, the user marked as B — what 評分's switch looks like full
     * (iOS `delivery-group`).
     */
    const val GROUP_ID = "demo-group"
    private const val REVIEW_ID = "demo-review"

    fun recordings(locale: Locale = Locale.getDefault()): List<RecordingSummary> = listOf(
        RecordingSummary(
            id = FEATURED_ID,
            title = t(locale, "Renewal terms — Northwind", "續約條件討論 — 北風工業"),
            source = RecordingSource.LIVE,
            createdAt = EPOCH_MS,
            durationMs = 1_122_000.0,
            speakerCount = 2,
            findingsCount = 3,
            actionItemsCount = 5,
            hasAudio = true,
            folderId = RENEWALS_FOLDER_ID,
            snippet = t(
                locale,
                "Forty seats against an eighty-seat quote; price held through the next renewal.",
                "四十席對上八十席的報價；價格鎖到下一次續約。",
            ),
        ),
        RecordingSummary(
            id = DISCOVERY_ID,
            title = t(locale, "Discovery call — Halcyon Labs", "新客戶需求訪談 — 晴光實驗室"),
            source = RecordingSource.LIVE,
            createdAt = EPOCH_MS - DAY_MS,
            durationMs = 1_925_000.0,
            speakerCount = 3,
            findingsCount = 2,
            actionItemsCount = 1,
            hasAudio = true,
            folderId = NEW_BUSINESS_FOLDER_ID,
            snippet = t(
                locale,
                "Security questionnaire due Friday; invoicing split across two cost centres.",
                "資安問卷週五前回覆；請款要拆成兩個成本中心。",
            ),
        ),
        RecordingSummary(
            id = REVIEW_ID,
            title = t(locale, "Quarterly review — Meridian", "季度檢討 — 子午線"),
            source = RecordingSource.UPLOAD,
            createdAt = EPOCH_MS - 5 * DAY_MS,
            durationMs = 2_831_000.0,
            speakerCount = 2,
            findingsCount = 0,
            actionItemsCount = 0,
            hasAudio = true,
            snippet = t(
                locale,
                "Usage up 22% quarter on quarter; two action items carried over.",
                "使用量季增 22%；兩項待辦順延到下一季。",
            ),
        ),
        // Two more, as on iOS, so the overview's four recent rows are full and
        // the full list behind See all has more than they show.
        RecordingSummary(
            id = "demo-pricing",
            title = t(locale, "Pricing follow-up — Northwind", "報價追蹤 — 北風工業"),
            source = RecordingSource.LIVE,
            createdAt = EPOCH_MS - 8 * DAY_MS,
            durationMs = 742_000.0,
            speakerCount = 2,
            findingsCount = 0,
            actionItemsCount = 0,
            hasAudio = true,
            folderId = RENEWALS_FOLDER_ID,
            snippet = t(locale, "Volume discount approved above sixty seats.", "六十席以上的量價折扣已核准。"),
        ),
        RecordingSummary(
            id = "demo-intro",
            title = t(locale, "Intro call — Blue Harbor Hotels", "初次接觸 — 藍港酒店"),
            source = RecordingSource.UPLOAD,
            createdAt = EPOCH_MS - 12 * DAY_MS,
            durationMs = 1_310_000.0,
            speakerCount = 2,
            findingsCount = 0,
            actionItemsCount = 0,
            hasAudio = true,
            folderId = NEW_BUSINESS_FOLDER_ID,
            snippet = t(
                locale,
                "Twelve properties; front desk wants call summaries in the PMS.",
                "旗下十二間飯店；櫃檯希望通話摘要能寫回 PMS。",
            ),
        ),
    )

    /** The meta the detail screen renders, or null for an id we don't have. */
    fun meta(id: String, locale: Locale = Locale.getDefault()): RecordingMeta? {
        if (id == GROUP_ID) return groupMeta(locale)
        val summary = (recordings(locale) + orgRecordings(ORG_ID, locale)).firstOrNull { it.id == id } ?: return null
        val transcript = lines(id, locale) + if (id == FEATURED_ID) laterLines(locale) else emptyList()
        return RecordingMeta(
            buildJsonObject {
                put("id", summary.id)
                put("title", summary.title)
                put("source", summary.source)
                put("createdAt", summary.createdAt.toLong())
                put("durationMs", summary.durationMs.toLong())
                put("audio", "audio.ogg")
                put("analyzed", summary.findingsCount != 0)
                summary.folderId?.let { put("folderId", it) }
                putJsonObject("speakerNames") {
                    speakerNames(id, locale).forEach { (key, name) -> put(key, name) }
                }
                putJsonArray("segments") {
                    transcript.forEach { line ->
                        addJsonObject {
                            put("id", "mix-${line.index}")
                            put("source", "mix")
                            put("speaker", line.speaker)
                            put("text", line.text)
                            put("isFinal", true)
                            put("startMs", line.atMs)
                            put("endMs", line.endMs ?: (line.atMs + LINE_LENGTH_MS))
                        }
                    }
                }
                putJsonArray("findings") {
                    findings(id, locale).forEachIndexed { index, finding ->
                        addJsonObject {
                            put("id", "$id-finding-$index")
                            put("atMs", finding.atMs)
                            finding.side?.let { put("side", it) }
                            put("severity", finding.severity)
                            put("source", "extra")
                            put("title", finding.title)
                            put("detail", finding.detail)
                            finding.resolution?.let {
                                put("resolved", true)
                                put("resolution", it)
                            }
                        }
                    }
                }
                putJsonArray("actionItems") {
                    actionItems(id, locale).forEachIndexed { index, item ->
                        addJsonObject {
                            put("id", "$id-action-$index")
                            put("text", item.text)
                            put("rationale", item.rationale)
                            put("done", false)
                            item.atMs?.let { put("atMs", it) }
                            item.owner?.let { put("owner", it) }
                        }
                    }
                }
                analysis(id, locale)?.let { analysis ->
                    put("meetingKind", analysis.kind)
                    put("brief", analysis.brief)
                    put("briefFailed", false)
                    putJsonObject("deliveryAssessment") {
                        put("tone", analysis.tone)
                        put("toneEvidence", analysis.toneEvidence)
                        putJsonObject("fillers") {
                            put("level", analysis.fillerLevel)
                            putJsonArray("examples") { analysis.fillerExamples.forEach { add(JsonPrimitive(it)) } }
                            put("note", analysis.fillerNote)
                        }
                        put("pace", "comfortable")
                        put("summary", analysis.deliverySummary)
                    }
                    // The user is speaker B — 評分 opens on them, with this tone read.
                    put("selfSpeaker", "mix-2")
                    analysis.meetingContext?.let { put("meetingContext", it) }
                }
            }
        )
    }

    private fun speakerNames(id: String, locale: Locale): Map<String, String> = when (id) {
        DISCOVERY_ID -> mapOf(
            "mix-1" to t(locale, "Head of platform", "平台負責人"),
            "mix-2" to t(locale, "You", "我"),
            "mix-3" to t(locale, "Security lead", "資安主管"),
        )

        else -> mapOf(
            "mix-1" to t(locale, "Client lead", "客戶窗口"),
            "mix-2" to t(locale, "You", "我"),
        )
    }

    // ── transcript fixtures ──────────────────────────────────────────────────

    private data class Line(
        val index: Int,
        val speaker: Int,
        val atMs: Long,
        val text: String,
        /** Where the line ends; [LINE_LENGTH_MS] after [atMs] when not given. */
        val endMs: Long? = null,
    )

    /**
     * The conversations, written the way B2B calls actually sound — a seat count
     * against a quote, a price hold, an onboarding estimate with a condition
     * attached. A screenshot reading "test test test" tells a reviewer nothing
     * about what the product does.
     */
    private fun lines(id: String, locale: Locale): List<Line> = when (id) {
        DISCOVERY_ID -> listOf(
            Line(
                1, 1, 9_000,
                t(
                    locale,
                    "We run about thirty calls a week across two teams, and nobody writes them up. That's the problem we're trying to solve.",
                    "我們兩個團隊一週大概三十通會議，但沒有人做紀錄，這就是我們想解決的問題。",
                ),
            ),
            Line(
                2, 2, 31_000,
                t(
                    locale,
                    "Then the place to start is the transcript, not the summary — people trust a summary once they can check it against what was said.",
                    "那就從逐字稿開始，而不是摘要——大家要能對照原話，才會信任摘要。",
                ),
            ),
            Line(
                3, 3, 52_000,
                t(
                    locale,
                    "Before any of that, I need the security questionnaire back. Friday, or this slips to next quarter.",
                    "在那之前，我需要先拿回資安問卷。週五前，不然就要拖到下一季。",
                ),
            ),
            Line(
                4, 2, 74_000,
                t(
                    locale,
                    "Friday works. One thing to flag: your invoicing has to be split across two cost centres, so I'll set that up before the trial starts.",
                    "週五沒問題。有一件事要先講：你們的請款要拆成兩個成本中心，我會在試用開始前先設定好。",
                ),
            ),
        )

        REVIEW_ID -> listOf(
            Line(
                1, 1, 14_000,
                t(
                    locale,
                    "Usage is up twenty-two percent quarter on quarter, and almost all of it came from the two teams that onboarded in March.",
                    "使用量季增二十二個百分點，而且幾乎都來自三月導入的那兩個團隊。",
                ),
            ),
            Line(
                2, 2, 38_000,
                t(
                    locale,
                    "That matches what we saw. The two action items from last quarter are still open — both are waiting on your IT team.",
                    "跟我們看到的一致。上一季的兩項待辦還沒關掉，兩件都卡在你們的 IT。",
                ),
            ),
            Line(
                3, 1, 61_000,
                t(
                    locale,
                    "Carry them over. I'd rather close them properly next quarter than mark them done today.",
                    "順延吧。我寧可下一季好好收掉，也不要今天硬把它們標成完成。",
                ),
            ),
        )

        else -> listOf(
            Line(
                1, 1, 12_000,
                t(
                    locale,
                    "We're happy with the platform overall. The blocker is the seat count — we budgeted for forty and the quote came back at eighty.",
                    "平台整體我們用得很滿意，卡住的是席次——我們編了四十席，但報價回來是八十席。",
                ),
            ),
            Line(
                2, 2, 27_000,
                t(
                    locale,
                    "Forty is the floor on the enterprise tier, so I can't go under it. What I can do is hold this year's price through the next renewal.",
                    "四十席是企業版的最低門檻，我沒辦法再往下。我能做的是把今年的價格鎖到下一次續約。",
                ),
            ),
            Line(
                3, 1, 44_000,
                t(
                    locale,
                    "A price hold helps. What about the onboarding time you mentioned last week — you said two weeks?",
                    "鎖價有幫助。那你上週提到的導入時間呢，你說兩週？",
                ),
            ),
            Line(
                4, 2, 58_000,
                t(
                    locale,
                    "Two weeks assumes your SSO is already on Okta. If it isn't, add a week for the identity mapping.",
                    "兩週的前提是你們的 SSO 已經在 Okta 上。如果不是，身分對應要再加一週。",
                ),
            ),
            Line(
                5, 1, 76_000,
                t(
                    locale,
                    "It is. Send the revised quote with the price hold in writing and I'll take it to finance on Thursday.",
                    "是在 Okta 上。你把含鎖價條款的修訂報價寄來，我週四拿去給財務。",
                ),
            ),
            Line(
                6, 2, 92_000,
                t(
                    locale,
                    "I'll have it to you tomorrow morning, and I'll include the security questionnaire your team asked for.",
                    "明天早上寄給你，並附上你們團隊要的資安問卷。",
                ),
            ),
        )
    }

    /**
     * How the renewal goes on past the six turns the live screen and the bundled
     * audio speak — iOS `ScreenshotDemo.laterLines`: the walk through onboarding
     * and pricing, with the user (speaker 2) talking in runs, so 評分 has a pace
     * line with several points, pauses between the user's own lines, the fillers
     * a real explanation carries (然後, 就是, 那個 / like, you know) and one
     * stumble repeated back to back. Only the result page's meta carries them.
     */
    private fun laterLines(locale: Locale): List<Line> = listOf(
        Line(
            7, 1, 110_000,
            t(
                locale,
                "Before you send it, can you walk me through what the first month looks like?",
                "寄之前，可以先跟我講一下第一個月會怎麼進行嗎？",
            ),
            endMs = 118_000,
        ),
        Line(
            8, 2, 120_000,
            t(
                locale,
                "Sure. So the first week, like, we set up the accounts, and then we, you know, connect your Okta.",
                "好，那個第一週我們會先開帳號，然後就是把你們的 Okta 接起來。",
            ),
            endMs = 134_000,
        ),
        Line(
            9, 2, 137_000,
            t(
                locale,
                "The second week is basically training. We can split it into two sessions so the the whole team fits in.",
                "然後第二週其實就是教育訓練，我們可以我們可以分兩梯，讓不同部門都排得進來。",
            ),
            endMs = 150_000,
        ),
        Line(
            10, 2, 154_000,
            t(
                locale,
                "Week three is go-live, and basically anything that comes up, you come straight to me.",
                "第三週開始就是正式上線，那個期間有問題都可以直接找我。",
            ),
            endMs = 166_000,
        ),
        Line(
            11, 1, 168_000,
            t(
                locale,
                "That works. What finance will ask is how you got from the eighty-seat number to forty.",
                "聽起來可以。財務一定會問的是，八十席跟四十席的價差你們怎麼算。",
            ),
            endMs = 178_000,
        ),
        Line(
            12, 2, 180_000,
            t(
                locale,
                "Right, I actually have that ready. Forty is the enterprise unit price, and, like, the price hold goes in an addendum.",
                "對，這個我其實有準備。就是四十席是用企業版的單價，然後鎖價的部分會寫在附約裡。",
            ),
            endMs = 196_000,
        ),
        Line(
            13, 2, 198_500,
            t(
                locale,
                "And if you add seats next year, it's this year's unit price, you know, no new quote.",
                "然後如果明年你們要加席次，就是照今年的單價往上加，不會重新報價。",
            ),
            endMs = 212_000,
        ),
        Line(14, 1, 214_000, t(locale, "Good. That needs to be in writing.", "好，這個要寫清楚。"), endMs = 222_000),
        Line(
            15, 2, 224_000,
            t(
                locale,
                "No problem. I'll put that clause in and, like, send it all over tomorrow.",
                "沒問題，我會把那個條款寫進去，然後明天一起寄給你。",
            ),
            endMs = 236_000,
        ),
        Line(
            16, 2, 241_000,
            t(
                locale,
                "Actually, I can send a draft first so your legal team can take a look.",
                "其實我也可以先寄一份草稿，你們法務可以先看。",
            ),
            endMs = 252_000,
        ),
        Line(17, 1, 254_000, t(locale, "Even better. Send the draft first.", "那更好，先寄草稿吧。"), endMs = 262_000),
        Line(
            18, 2, 264_000,
            t(locale, "Great, so that's the plan. Thanks for your time today.", "好，那就這樣，謝謝你今天的時間。"),
            endMs = 274_000,
        ),
    )

    /**
     * [GROUP_ID]: the featured meeting's lines spread over four diarized
     * speakers with no names, the user marked as B, nothing analysed — iOS
     * `delivery-group`.
     */
    private fun groupMeta(locale: Locale): RecordingMeta {
        val pattern = listOf(2, 1, 2, 3, 4, 1, 2, 3, 4, 2, 1, 3)
        val featured = recordings(locale).first { it.id == FEATURED_ID }
        val transcript = lines(FEATURED_ID, locale) + laterLines(locale)
        return RecordingMeta(
            buildJsonObject {
                put("id", GROUP_ID)
                put("title", featured.title)
                put("source", featured.source)
                put("createdAt", featured.createdAt.toLong())
                put("durationMs", featured.durationMs.toLong())
                put("audio", "audio.ogg")
                featured.folderId?.let { put("folderId", it) }
                putJsonObject("speakerNames") {}
                put("selfSpeaker", "mix-2")
                putJsonArray("segments") {
                    transcript.forEachIndexed { index, line ->
                        addJsonObject {
                            put("id", "mix-${line.index}")
                            put("source", "mix")
                            put("speaker", pattern[index % pattern.size])
                            put("text", line.text)
                            put("isFinal", true)
                            put("startMs", line.atMs)
                            put("endMs", line.endMs ?: (line.atMs + LINE_LENGTH_MS))
                        }
                    }
                }
            },
        )
    }

    // ── analysis fixtures ────────────────────────────────────────────────────

    private data class Finding(
        val title: String,
        val detail: String,
        val atMs: Long,
        /** The desktop's severities: info / warn / critical. */
        val severity: String,
        /** me / them — the featured recording is a negotiation (adversarial lens). */
        val side: String? = null,
        /** How ME handled it: the finding is resolved, drawn green. */
        val resolution: String? = null,
    )

    private data class ActionItem(
        val text: String,
        val rationale: String,
        val atMs: Long? = null,
        /** Whose it is, by the name the meeting used; null when nobody was named. */
        val owner: String? = null,
    )

    /** The rest of a fully analysed recording: its kind, brief, delivery read and context. */
    private data class Analysis(
        val kind: String,
        val brief: String,
        val tone: String,
        val toneEvidence: String,
        val fillerLevel: String,
        val fillerExamples: List<String>,
        val fillerNote: String,
        val deliverySummary: String,
        /** What the desktop synced before and during the meeting: the background, then the notes. */
        val meetingContext: String? = null,
    )

    private fun analysis(id: String, locale: Locale): Analysis? = when (id) {
        FEATURED_ID -> Analysis(
            kind = "pricing",
            // The desktop brief's shape: English `## ` headings the page
            // translates (in either language — the model keeps the prompt's),
            // and a "Next steps" section 後續行動 shows instead of 總結.
            brief = t(
                locale,
                "## Where this landed\nRenewal held at forty seats, the enterprise floor. The client budgeted forty against an eighty-seat quote [0:12]; forty is the minimum, so the lever became a price hold through the next renewal [0:27].\n\n## Their pain and objections\n- Eighty seats is double what finance approved [0:12]\n- Onboarding time decides whether they can go live this quarter [0:44]\n\n## Next steps\n- Send the revised quote with the price hold in writing [1:32]\n- Confirm onboarding is two weeks, since SSO is already on Okta [0:58]",
                "## Where this landed\n續約鎖在四十席，企業版的底線。客戶編了四十席、報價是八十席 [0:12]；四十席已是最低門檻，可談的變成把價格鎖到下一次續約 [0:27]。\n\n## Their pain and objections\n- 八十席是財務核准的兩倍 [0:12]\n- 導入時間決定這一季能不能上線 [0:44]\n\n## Next steps\n- 寄出含鎖價條款的修訂報價 [1:32]\n- SSO 已在 Okta 上，確認導入兩週 [0:58]",
            ),
            tone = "warm",
            toneEvidence = t(locale, "No problem. I'll put that clause in", "沒問題，我會把那個條款寫進去"),
            fillerLevel = "frequent",
            fillerExamples = if (isChinese(locale)) listOf("然後", "就是") else listOf("like", "you know"),
            fillerNote = t(
                locale,
                "“Like” and “you know” stack up while walking through onboarding.",
                "說明導入流程時「然後」「就是」接連出現。",
            ),
            deliverySummary = t(
                locale,
                "Warm and well prepared, with a clear account of the pricing. Fillers pile up when walking through the plan — a beat of silence between points would land better.",
                "語氣親和、回答有準備，價格說明清楚；講流程時贅字偏多，可以在每一點之間先停一下再接下一點。",
            ),
            meetingContext = t(
                locale,
                "Northwind renewal. Their budget is forty seats; last year they churned a pilot over onboarding time.\n\nNotes taken during the meeting:\n- Forty seats is firm on their side\n- Ask for the price hold in writing\n- Okta confirmed [0:58]",
                "北風工業續約。對方預算是四十席；去年有一個試用因為導入太久而流失。\n\n會議中的筆記：\n- 四十席是對方的底線\n- 鎖價要寫進報價\n- 已確認在 Okta 上 [0:58]",
            ),
        )

        else -> null
    }

    private fun findings(id: String, locale: Locale): List<Finding> = when (id) {
        FEATURED_ID -> listOf(
            Finding(
                t(locale, "Seat count is the only blocker", "唯一的卡點是席次"),
                t(
                    locale,
                    "Forty seats budgeted against an eighty-seat quote. Everything else about the renewal was already agreed.",
                    "編列四十席，報價卻是八十席。續約的其他條件其實都談定了。",
                ),
                12_000, "critical", side = "them",
            ),
            Finding(
                t(locale, "A price hold replaced a discount", "用鎖價取代了折扣"),
                t(
                    locale,
                    "Holding this year's rate through the next renewal kept the conversation moving without cutting below the enterprise seat floor.",
                    "把今年的價格鎖到下一次續約，讓談判繼續往前，又不必跌破企業版的席次門檻。",
                ),
                27_000, "warn", side = "them",
                resolution = t(
                    locale,
                    "Offered to hold this year's rate instead of cutting the price.",
                    "以鎖住今年價格取代降價。",
                ),
            ),
            Finding(
                t(locale, "The onboarding estimate has a condition", "導入時程附帶條件"),
                t(
                    locale,
                    "Two weeks assumes SSO is already on Okta; add a week for identity mapping if it isn't. The customer confirmed it is.",
                    "兩週的前提是 SSO 已在 Okta 上；若不是，身分對應要再加一週。客戶已確認是。",
                ),
                58_000, "info", side = "me",
            ),
        )

        DISCOVERY_ID -> listOf(
            Finding(
                t(locale, "The security questionnaire gates the timeline", "資安問卷決定了時程"),
                t(
                    locale,
                    "Friday is a hard date — missing it pushes the whole evaluation into next quarter.",
                    "週五是硬期限，錯過就整個評估拖到下一季。",
                ),
                52_000, "critical", side = "them",
            ),
            Finding(
                t(locale, "Billing needs two cost centres", "請款需要拆成兩個成本中心"),
                t(
                    locale,
                    "Raised as an aside, but it has to be set up before the trial starts or the first invoice bounces internally.",
                    "只是順口提到，但要在試用開始前設定好，否則第一張帳單在他們內部就會被退。",
                ),
                74_000, "warn", side = "them",
            ),
        )

        else -> emptyList()
    }

    private fun actionItems(id: String, locale: Locale): List<ActionItem> = when (id) {
        // 後續行動 by owner: the user (speaker B, named 我 / You), the client
        // lead who spoke, their legal team who only came up, and one nobody
        // was named for — iOS `ScreenshotDemo.actionItems`, plus the named one.
        FEATURED_ID -> listOf(
            ActionItem(
                t(locale, "Send the revised quote with the price hold in writing", "寄出含鎖價條款的修訂報價"),
                t(
                    locale,
                    "Finance reviews it on Thursday, so it has to land Wednesday at the latest.",
                    "財務週四要審，最晚週三要送到。",
                ),
                atMs = 92_000,
                owner = t(locale, "You", "我"),
            ),
            ActionItem(
                t(locale, "Send a draft of the addendum first", "先寄附約草稿"),
                t(locale, "So their legal team can start early.", "讓對方法務可以先看。"),
                atMs = 241_000,
                owner = t(locale, "You", "我"),
            ),
            ActionItem(
                t(locale, "Take the revised quote to finance on Thursday", "週四把修訂報價交給財務"),
                t(locale, "Their sign-off runs through finance.", "對方的核准要經過財務。"),
                atMs = 76_000,
                owner = t(locale, "Client lead", "客戶窗口"),
            ),
            ActionItem(
                t(locale, "Review the draft addendum", "審閱附約草稿"),
                t(locale, "Named as the next reader of the draft.", "被點名先看草稿。"),
                atMs = 254_000,
                owner = t(locale, "Legal team", "法務團隊"),
            ),
            ActionItem(
                t(locale, "Attach the security questionnaire", "附上資安問卷"),
                t(
                    locale,
                    "Their team asked for it directly, and it gates their internal sign-off.",
                    "對方團隊直接要的，而且他們的內部核准卡在這份文件。",
                ),
            ),
        )

        DISCOVERY_ID -> listOf(
            ActionItem(
                t(locale, "Return the security questionnaire by Friday", "週五前回覆資安問卷"),
                t(
                    locale,
                    "Named as the gate on the whole evaluation timeline.",
                    "對方明講這是整個評估時程的關卡。",
                ),
            ),
        )

        else -> emptyList()
    }

    // ── live meeting fixture ─────────────────────────────────────────────────

    /**
     * The renewal conversation again, this time as live segments for
     * [DemoMeetingSession] to play back on a timer — the live screen has to be
     * capturable on an emulator with no microphone and no audio input.
     */
    fun liveScript(locale: Locale = Locale.getDefault()): List<TranscriptSegment> =
        lines(FEATURED_ID, locale).map { line ->
            TranscriptSegment(
                id = "mix-${line.index}",
                source = "mix",
                speaker = line.speaker,
                text = line.text,
                isFinal = true,
                startMs = line.atMs,
                endMs = line.atMs + LINE_LENGTH_MS,
            )
        }

    /** The unfinished tail: what the relay has heard but not settled yet. */
    fun liveTail(locale: Locale = Locale.getDefault()): TranscriptSegment = TranscriptSegment(
        id = "mix-tail",
        source = "mix",
        speaker = 1,
        text = t(
            locale,
            "So if we sign this week, when could your team actually",
            "所以如果我們這週簽，你們團隊實際上什麼時候能",
        ),
        isFinal = false,
        startMs = 108_000,
        endMs = 112_000,
    )

    // ── filing suggestion fixture ────────────────────────────────────────────

    /**
     * What the live meeting is called when it lands: the clock name every
     * phone recording starts with, and the thing the suggestion replaces.
     */
    fun settledTitle(locale: Locale = Locale.getDefault()): String =
        t(locale, "Meeting Sep 18, 2025, 3:20 PM", "會議 2025年9月18日 下午3:20")

    /**
     * What the filing pass proposes for the live script: a name that says who
     * and what, the Renewals folder with its reason, and a runner-up from the
     * user's own folders — what the shared filing prompt asks for
     * (`shared/prompts/filing.json`): a new folder only when none fits, so
     * never beside a good fit.
     */
    fun filingSuggestion(locale: Locale = Locale.getDefault()): FilingSuggestion = FilingSuggestion(
        title = t(locale, "Northwind renewal — seat count and price hold", "北風工業續約：席次與鎖價"),
        folders = listOf(
            FilingFolderSuggestion(
                folderId = RENEWALS_FOLDER_ID,
                name = t(locale, "Renewals", "續約"),
                reason = t(
                    locale,
                    "An existing customer negotiating next year's seats and price.",
                    "既有客戶在談明年的席次與價格。",
                ),
            ),
            FilingFolderSuggestion(
                folderId = NEW_BUSINESS_FOLDER_ID,
                name = t(locale, "New business", "新客戶"),
                reason = t(
                    locale,
                    "Pricing for a larger seat tier, the way a new deal is scoped.",
                    "談到更高席次的報價，像新案的範圍評估。",
                ),
            ),
        ),
    )

    /**
     * The top-level routes that name a meeting scenario: the record screen
     * before a meeting and paused, and the result page an ended meeting opens.
     */
    private val MEETING_ROUTES = mapOf(
        "record-idle" to MeetingScenario.IDLE,
        "record-paused" to MeetingScenario.PAUSED,
        ROUTE_RECORD_FROM_DRAFT to MeetingScenario.DRAFT,
        ROUTE_RECORD_DRAFT to MeetingScenario.DRAFT,
        ROUTE_RECORD_COACH to MeetingScenario.DRAFT,
        MeetingScenario.SETTLED.route to MeetingScenario.SETTLED,
        MeetingScenario.ADJUST.route to MeetingScenario.ADJUST,
    )

    /**
     * The demo meeting as the record screen names and files it while it
     * records — iOS `ScreenshotDemo.seedLive`: the featured recording's name,
     * and its Renewals folder.
     */
    fun liveChoices(locale: Locale = Locale.getDefault()): MeetingChoices = MeetingChoices(
        title = recordings(locale).first { it.id == FEATURED_ID }.title,
        folder = ChosenFolder(
            destination = SaveDestination(folderId = RENEWALS_FOLDER_ID),
            label = t(locale, "Renewals", "續約"),
        ),
    )

    /**
     * The demo meeting started from the 北風 draft ([DRAFT_FULL_ID]), as a
     * draft's 開始 loads it: the draft's name, its Renewals folder, its context
     * and the draft itself, for the record screen's sheet.
     */
    fun draftChoices(locale: Locale = Locale.getDefault()): MeetingChoices {
        val draft = drafts(locale).first { it.id == DRAFT_FULL_ID }
        val renewals = t(locale, "Renewals", "續約")
        return MeetingChoices(
            title = draft.title.trim(),
            folder = ChosenFolder(destination = SaveDestination(folderId = RENEWALS_FOLDER_ID), label = renewals),
            meetingContext = draft.meetingContext,
            draftId = draft.id,
            draft = DraftSnapshot(draft, renewals),
            // The first item already ticked, so the frames show a done item.
            agenda = MeetingAgenda.fromDraft(draft.todos).let { agenda ->
                agenda.firstOrNull()?.let { MeetingAgenda.toggle(agenda, it.id) } ?: agenda
            },
        )
    }

    /**
     * The coach tab's made-up cards for the 北風 renewal meeting (#804), iOS
     * `ScreenshotDemo.coachCards`: a line to say after the customer's
     * question, a lull's three directions, and the line on screen now.
     */
    fun coachCards(locale: Locale = Locale.getDefault()): List<LiveSuggestCard> = listOf(
        LiveSuggestCard(
            id = "demo-1",
            kind = "generated",
            text = t(
                locale,
                "Ask whether two years would let them lock this year's price at 40 seats.",
                "可以問：如果簽兩年約，四十席能不能鎖今年的價格？",
            ),
            mode = LiveSuggest.Mode.TURN,
            atMs = 27_000,
        ),
        LiveSuggestCard(
            id = "demo-2",
            kind = "question",
            text = t(locale, "Confirm what the Q3 delivery delay changes for them", "確認交期延到第三季後對他們的影響"),
            mode = LiveSuggest.Mode.LULL,
            atMs = 65_000,
        ),
        LiveSuggestCard(
            id = "demo-3",
            kind = "topic",
            text = t(locale, "Ask when finance signs off", "問財務核准的時程"),
            mode = LiveSuggest.Mode.LULL,
            atMs = 65_000,
        ),
        LiveSuggestCard(
            id = "demo-4",
            kind = "branch",
            text = t(locale, "Bring up the two-year discount ceiling", "提出兩年約的折扣上限"),
            mode = LiveSuggest.Mode.LULL,
            atMs = 65_000,
        ),
        LiveSuggestCard(
            id = "demo-5",
            kind = "branch",
            text = t(
                locale,
                "Say 4% is the most for two years, in exchange for flexible delivery.",
                "回應價格：兩年約最多 4%，換取交期的彈性。",
            ),
            mode = LiveSuggest.Mode.TURN,
            atMs = 92_000,
        ),
    )

    /**
     * The meeting that has just landed, as the record screen hands it to its
     * result page: the featured recording, named on the record screen while it
     * recorded but left without a folder (so the card offers folders, and no
     * rename), every turn final. iOS `ScreenshotDemo.endedMeetingFixture`.
     */
    fun endedMeeting(locale: Locale = Locale.getDefault()): EndedMeeting = EndedMeeting(
        recordingId = FEATURED_ID,
        finished = MeetingState.Finished(
            recordingId = FEATURED_ID,
            pendingUpload = false,
            dropped = false,
            namedByUser = true,
        ),
        segments = liveScript(locale),
        elapsedMs = 1_122_000L,
    )

    // ── import fixture ───────────────────────────────────────────────────────

    /** The picked file's name, as the import screen shows it. */
    fun importTitle(locale: Locale = Locale.getDefault()): String =
        t(locale, "Supplier call, Sep 18.m4a", "供應商電話 9月18日.m4a")

    /** The state the import screen renders for [ending]. */
    fun importState(ending: ImportEnding): ImportState = when (ending) {
        ImportEnding.PARTIAL -> ImportState.Finished(
            recordingId = IMPORT_ID,
            pendingUpload = false,
            transcript = ImportTranscript.COMPLETES_IN_BACKGROUND,
        )
        ImportEnding.PARTIAL_OFFLINE -> ImportState.Finished(
            recordingId = IMPORT_ID,
            pendingUpload = true,
            transcript = ImportTranscript.COMPLETES_IN_BACKGROUND,
        )
        ImportEnding.QUOTA -> ImportState.Failed(ImportFailure.QUOTA_EXHAUSTED)
        ImportEnding.SIGNED_OUT -> ImportState.Failed(ImportFailure.SESSION_EXPIRED)
    }

    private val REPORT_ROUTES = ReportScenario.entries.associateBy { it.route }

    private val RESULT_ROUTES = ResultScenario.entries.associateBy { it.route }

    private val SETTINGS_ROUTES = SettingsScenario.entries.associateBy { it.route }

    /** The Settings sheet's older name, kept as an alias of `settings`. */
    private const val ROUTE_ACCOUNT = "account"

    private val LIBRARY_ROUTES = LibraryPage.entries.filter { it.route != null }.associateBy { it.route!! }

    /**
     * The study as the report face of [id] shows it in a screenshot run: the
     * featured recording's, pinned to the requested [ReportScenario]; null for
     * every other recording (no chip).
     */
    fun study(id: String): RecordingStudy? {
        if (id != FEATURED_ID) return null
        val scenario = _navigation.value?.report ?: ReportScenario.DONE
        val statuses = when (scenario) {
            ReportScenario.ANALYZING -> mapOf(
                StudyArtifact.FINDINGS to StageStatus.DONE,
                StudyArtifact.ACTIONS to StageStatus.RUNNING,
                StudyArtifact.BRIEF to StageStatus.IDLE,
                StudyArtifact.DELIVERY to StageStatus.RUNNING,
            )
            else -> StudyArtifact.entries.associateWith { StageStatus.DONE }
        }
        return RecordingStudy(statuses = statuses, hasTranscript = true, autoAnalysis = true, canSpend = true)
    }

    private val IMPORT_ROUTES = mapOf(
        "import" to ImportEnding.PARTIAL,
        "import-partial" to ImportEnding.PARTIAL,
        "import-offline" to ImportEnding.PARTIAL_OFFLINE,
        "import-quota" to ImportEnding.QUOTA,
        "import-signed-out" to ImportEnding.SIGNED_OUT,
    )

    private const val IMPORT_ID = "demo-import"

    private val LAP_ROUTES = mapOf(
        "checklist" to (Screen.LIBRARY to Lap.FRESH),
        "checklist-partial" to (Screen.LIBRARY to Lap.PARTIAL),
        "sample" to (Screen.SAMPLE to Lap.SAMPLE),
        "share-menu" to (Screen.SHARE_MENU to Lap.SAMPLE),
    )

    private val ONBOARDING_ROUTES = OnboardingScenario.entries.associateBy { it.route }

    private const val SCHEME = "parley"
    private const val HOST = "demo"
    private const val ROUTE_OFF = "off"
    private const val QUERY_SCENARIO = "scenario"
    private const val ROUTE_RECORD_DRAFT = "record-draft"

    /** The same meeting as [ROUTE_RECORD_DRAFT], its sheet closed: the record screen itself. */
    private const val ROUTE_RECORD_FROM_DRAFT = "record-from-draft"

    /** The same meeting on its 教練 tab, with [coachCards]. */
    private const val ROUTE_RECORD_COACH = "record-coach"

    /** A fixed clock, so a re-capture months later produces identical frames. */
    private const val EPOCH_MS = 1_786_498_800_000.0

    private const val DAY_MS = 86_400_000.0
    private const val HOUR_MS = 3_600_000.0
    private const val LINE_LENGTH_MS = 12_000L
}
