import ParleyKit
import SwiftUI
import os

/// A synced recording's result page — the desktop's report
/// (`src/components/study/StudyScreen.tsx`), on a phone.
///
/// One header over five tabs. The header is the recording's own: its name,
/// large, renamed in place (with a quiet 「自動命名」 tag while the name is the
/// one the filing pass just gave it), where it is filed (`FilingRow`, which is
/// also where a folder is suggested), and the tabs — 總結 (the brief),
/// 後續行動 (action items and the brief's next steps), 筆記 and 會議背景 (the
/// meeting context the desktop synced, each only when there is one) and 回放,
/// the replay workbench: the player, the highlights and the transcript. There
/// is no 評分: the phone has no delivery data to score.
///
/// The player lives on 回放 because scrubbing is something you do while reading
/// the transcript — finding the paragraph and then hearing how it was said —
/// and nowhere else. It is pinned at the top of that tab, the transcript
/// scrolling under it, and it keeps playing when another tab is up (the tab
/// row then carries a pause).
///
/// The tabs are wired together: a timestamp on any of them switches to 回放,
/// seeks there and lights the turn for a moment (the desktop's
/// `useSeekToReplay`). Within the transcript the audio lights the turn it is
/// inside, and tapping a turn — its timecode or the words themselves — seeks
/// the audio to where it starts.
struct RecordingDetailView: View {
    @EnvironmentObject private var app: AppState
    /// The same model the library row drives, so a download started from either
    /// place is visible in both.
    @EnvironmentObject private var downloads: AudioDownloadModel
    /// "Start your first real meeting" at the end of the guided lap.
    @EnvironmentObject private var router: TabRouter
    @Environment(\.dismiss) private var dismissScreen
    let summary: CloudRecordingSummary
    /// nil = personal scope; set = org scope.
    let orgId: String?
    /// What the screen was opened *for*. The getting-started checklist opens a
    /// recording to file it or to hand it off, and landing on the transcript
    /// with nothing else happening would leave the user to find the menu the
    /// row was pointing at.
    let intent: Intent
    /// Called after the recording moves folder here, so the Library row it was
    /// opened from can show the new folder without a reload.
    let onFolderChange: ((String?) -> Void)?
    /// Called after a rename here, for the same reason.
    let onTitleChange: ((String) -> Void)?
    /// The recording the guided lap is about — the sample, or the user's only
    /// recording. The guide bar is drawn only on it. See `GuidedLap`.
    let isLapRecording: Bool
    /// Set when this page was opened because its meeting just ended on the
    /// record screen (`TabRouter.openEndedMeeting`). The page is then that
    /// meeting's result, as the desktop's report is after End: the filing
    /// suggestion runs for it here (`FilingSuggestionModel.consider`), at the
    /// top like the desktop's `FilingRow`, and the `mic_recovery` prompt is
    /// asked here. Opened any other way, neither happens.
    let endedMeeting: EndedMeeting?

    enum Intent {
        case read
        /// Ask where to file it once the transcript is up.
        case file
        /// Open the share sheet with the analysis prompt once it is up.
        case share
    }

    @State private var meta: RecordingMeta?
    @State private var error: String?
    /// Chosen once, when the recording first loads: the tab this recording was
    /// last left on in this session, else 總結 when there is any analysis to
    /// read and 回放 when there is only the transcript. After that it is the
    /// reader's — a reload must not flip the tab out from under them.
    @State private var tab: ResultTab = .replay
    @State private var tabChosen = false
    /// The tab each recording was last left on, this session. In memory on
    /// purpose: coming back to a recording a minute later should land where
    /// you were, and a recording opened next week should open on its summary.
    @MainActor private static var rememberedTabs: [String: ResultTab] = [:]
    private static let log = Logger(subsystem: ParleyLog.subsystem, category: "delivery")
    /// The turn a jump from the summary landed on, washed in the tint for a
    /// moment so the eye finds it. Also the guided lap's "this is a turn" pulse.
    @State private var litTurn: String?
    /// A jump the transcript has to scroll to. A counter beside the target
    /// so the same turn twice is still two requests.
    @State private var jumpTarget: String?
    @State private var jumpRequest = 0
    /// The recording's name as the header shows it. Seeded from the library row
    /// and changed by a rename on this screen; `summary` is a `let`.
    @State private var displayTitle: String
    /// One player per detail screen, built from the recording's id so the peaks
    /// cache and the audio it belongs to can find each other.
    @StateObject private var playback: PlaybackController
    /// Whether the transcript still follows the audio.
    ///
    /// Turned off the moment the reader scrolls themselves — they are looking for
    /// something, and having the list yank itself back under their thumb every
    /// few seconds is the single most irritating thing an auto-scrolling
    /// transcript can do. Nothing is shown for the off state: the next play,
    /// seek, or timecode tap turns it back on, so the return is an action the
    /// reader was going to take anyway rather than a pill asking them to take one.
    @State private var followsAudio = true
    /// The turn whose text is mid-flash, if any.
    ///
    /// A tap on a turn's words seeks the audio, and seeking is not something the
    /// transcript itself shows: the player moves, but the player is at the top
    /// of the screen and the thumb is halfway down it. So the tapped turn tints
    /// `Theme.primary` for a moment and goes back — the acknowledgement a button
    /// would get from its own pressed state, for a target that has no pressed
    /// state because it is a paragraph.
    @State private var flashedTurn: String?
    /// Whether the search field is up. Driven by the toolbar button, so the
    /// transcript stays a clean column of text whenever nobody is searching —
    /// a permanent search bar on a reading screen is a bar you read past every
    /// time and use once a week.
    @State private var searching = false
    /// What is being searched for. Empty is the whole of the "not searching"
    /// state: no highlights, no counter bar.
    @State private var query = ""
    /// Which hit `n of N` is pointing at, as an index into the hit list.
    ///
    /// An index rather than the `Hit` itself because the list is recomputed from
    /// scratch on every keystroke, and "the third match" survives that where a
    /// value identifying a range in a string does not. Clamped at the point of
    /// use — the list can shrink under it between renders.
    @State private var currentHit = 0
    @FocusState private var queryFocused: Bool
    /// The transcript's own width, measured off the scroll view, so the 2× hold
    /// can tell whether a press landed in one of the bands at either edge.
    @State private var transcriptWidth: CGFloat = 0
    /// Where the finger went down on the transcript, while it is down.
    ///
    /// Recorded by the drag half of the 2× gesture, because a `LongPressGesture`
    /// value is a bare `Bool` and carries no location, and the location is the
    /// whole of the question being asked.
    @State private var pressStart: CGPoint?
    /// Whether a touch is currently down on the transcript.
    ///
    /// `@GestureState` for exactly one reason: it unwinds by itself when the
    /// gesture ends, fails, or is interrupted, and that is what makes the release
    /// of 2× unmissable. A plain flag stays set when a system gesture, a context
    /// menu, or the screen going away takes the touch mid-hold, and the recording
    /// then plays at 2× with nothing holding it.
    @GestureState private var pressing = false

    /// The re-transcription confirmation, and what this recording's
    /// re-transcription is actually doing.
    ///
    /// Three states rather than a `Bool`, and that is the whole of the fix for
    /// "it says it's transcribing but it isn't". The flag this replaces was set
    /// from a `fileExists` on the queue directory, so "a run is under way" and
    /// "a manifest nobody is running" were the same answer — and the screen
    /// showed the spinner for both while the menu item that would have retried
    /// it was disabled *because* of them. iOS kills a backfill the moment the
    /// phone is locked, so the second state is the common one, and the only way
    /// out of it was to force-quit the app.
    ///
    /// Waiting and working now render differently, and only `.running` disables
    /// the action.
    @State private var confirmingReTranscribe = false
    @State private var backfill: MeetingUploader.BackfillState = .none
    /// How many hand-triggered re-runs this recording has left. Read from the
    /// ledger when the screen loads rather than on every render — the answer
    /// lives in a file, and the body is not a place to touch the disk.
    @State private var retriesRemaining = TranscriptCoverage.BackfillPolicy.standard
        .maxManualRetries
    /// Shown inline above the transcript. A re-transcription that failed must
    /// not take the transcript off the screen — the old one is still the best
    /// thing the reader has.
    @State private var reTranscribeError: String?

    /// The share sheet with the hand-off prompt. Owned here rather than by the
    /// toolbar menu because the checklist can ask for it too (`Intent.share`).
    @State private var sharingToAI = false
    /// Whether `intent` has been acted on, so a reload does not re-open it.
    @State private var intentHandled = false
    /// The folders of the recording's own scope: personal ones for a
    /// personal recording, its organization's for an org one.
    @State private var folders: [CloudFolder] = []
    /// Where the recording is filed now. Seeded from the library row and moved
    /// by this screen; the row's own `summary` is a `let`.
    @State private var currentFolderId: String?
    /// The folder picker is up. See `FolderPickerSheet`.
    @State private var choosingFolder = false
    /// The recording moved out of this library; pop once the picker is gone.
    @State private var leaveAfterMove = false

    /// The filing pass — the ended meeting's (`endedMeeting`), or else the
    /// suggestion the recording carries pending. It names the recording by
    /// itself; its folder half is offered in the header's `FilingRow`.
    @StateObject private var filing = FilingSuggestionModel()
    /// The offer has been answered on this screen; do not present it again
    /// when the folder list lands.
    @State private var suggestionRetired = false
    /// The filing row's "look here" wash, asked for by the guide bar.
    @State private var rowHighlighted = false
    /// Which recordings the filing pass named this session — the header's
    /// 「自動命名」 tag.
    @ObservedObject private var autoNamed = AutoNamedTitles.shared
    /// The delete confirmation is up, and why a delete did not happen.
    @State private var confirmingDelete = false
    @State private var deleteError: String?
    /// The menu's glyph is a checkmark for a moment after a copy — the app has
    /// no toast layer, so the control that did it says so.
    @State private var copied = false
    @State private var copiedRevert: Task<Void, Never>?

    @ObservedObject private var gettingStarted = GettingStartedStore.shared
    /// The guide bar's step and its ✓ hold. See `GuideBar`.
    @State private var lap = GuidedLap(state: GettingStartedStore.shared.state)
    /// Bumped when a ✓ hold ends, so the bar redraws on the next step.
    @State private var lapTick = 0
    /// What the last filing on this screen did, for the bar's ✓ line.
    @State private var lastFiling: (folder: String, renamed: Bool)?
    /// The ended meeting the `mic_recovery` prompt is about, while it is up.
    @State private var micPrompt: MeetingRecorder.FinishedMeeting?

    // MARK: feedback prompts

    /// Whether this visit asks about the transcript at all, decided once when
    /// the recording first loads — see `evaluateFeedbackPrompts`. Latched
    /// rather than re-read on every render because showing a prompt is what
    /// uses up its one showing per recording: re-asking the policy after that
    /// would take the prompt down the moment it went up.
    @State private var feedbackEvaluated = false
    /// `empty_transcript` may offer 「傳診斷給我們」 on this visit.
    @State private var offersEmptyReport = false
    /// `truncated_transcript`'s strip may show on this visit. Whether it
    /// *does* also depends on the transcript still being short — a
    /// re-transcription that fixes it takes the strip down with it.
    @State private var offersTruncatedReport = false
    /// A re-transcription was asked for on this screen and has not landed yet.
    /// When it lands the chips ask what was wrong with the one it replaced.
    @State private var awaitingReTranscribe = false
    @State private var showsReTranscribeChips = false
    /// The speaker whose name is being edited (tapped on 回放), and the draft.
    @State private var renamingSpeaker: TranscriptSegment?
    @State private var speakerNameDraft = ""

    init(
        summary: CloudRecordingSummary, orgId: String?, intent: Intent = .read,
        isLapRecording: Bool = false,
        endedMeeting: EndedMeeting? = nil,
        onFolderChange: ((String?) -> Void)? = nil,
        onTitleChange: ((String) -> Void)? = nil
    ) {
        self.summary = summary
        self.orgId = orgId
        self.intent = intent
        self.isLapRecording = isLapRecording
        self.endedMeeting = endedMeeting
        self.onFolderChange = onFolderChange
        self.onTitleChange = onTitleChange
        _playback = StateObject(wrappedValue: PlaybackController(recordingId: summary.id))
        _currentFolderId = State(initialValue: summary.folderId)
        _displayTitle = State(initialValue: summary.title)
    }

    /// The bundled sample: local-only, so the cloud actions are not offered on
    /// it. See `SampleRecordingStore`.
    private var isSample: Bool { SampleManifest.isSample(id: summary.id) }

    var body: some View {
        Group {
            if let meta {
                page(meta)
            } else if let error {
                ContentUnavailableView(
                    "Couldn't load", systemImage: "exclamationmark.triangle",
                    description: Text(error))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        // No title in the bar: the name is the header's, large, under it. The
        // bar keeps the back chevron and, on the right, the page's two
        // actions — the header's top row, on a phone.
        .navigationBarTitleDisplayMode(.inline)
        .background(Theme.background)
        .toolbar {
            // Left to right as declared: search (回放 only), then the desktop's
            // AskYourAi, then its 複製 menu in the outermost slot.
            //
            // Search is its own button rather than a menu row: finding a
            // phrase is something you do *while reading*, over and over. It
            // belongs to 回放, where the transcript is.
            //
            // One group, not three items: separate trailing items that come
            // and go (search off 回放) were re-ordered by the bar, putting the
            // menu before AskYourAi on some opens.
            ToolbarItemGroup(placement: .topBarTrailing) {
                searchButton
                // One item, so the two sit closer than the bar's own spacing.
                HStack(spacing: 6) {
                    askYourAI
                    moreMenu
                }
            }
        }
        .sheet(isPresented: $sharingToAI) {
            ShareSheet(items: [handoffText()]) { completed in
                sharingToAI = false
                if completed { GettingStartedStore.shared.mark(.sharedToAI) }
            }
            .presentationDetents([.medium, .large])
            .ignoresSafeArea()
        }
        // A sheet, not the action sheet it used to be: a folder is a customer,
        // and forty customers as a scrolling wall of buttons with no search
        // was the complaint. See `FolderPickerSheet`.
        .sheet(isPresented: $choosingFolder, onDismiss: {
            if leaveAfterMove { dismissScreen() }
        }) {
            folderPicker
        }
        .task {
            wireFiling()
            considerEndedMeeting()
            await loadFolders()
            presentSuggestion()
        }
        .onChange(of: gettingStarted.state) { _, state in
            lap.observe(state)
            scheduleLapRedraw()
        }
        #if DEBUG
            .onReceive(ScreenshotDemo.shared.$openFolderPicker) { open in
                guard open, ScreenshotDemo.servesFixtures else { return }
                folders = ScreenshotDemo.pickerFolders
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(800))
                    choosingFolder = true
                }
            }
            // `adjust`: the filing row's 「選其他資料夾…」, opened with nobody
            // tapping — `simctl` cannot tap.
            .onReceive(ScreenshotDemo.shared.$openFilingAdjust) { open in
                if open { choosingFolder = true }
            }
            .onReceive(ScreenshotDemo.shared.$openSpeakerRename) { open in
                guard open, let seg = readable.first else { return }
                speakerNameDraft = meta?.speakerNames[RecordingMeta.speakerKey(seg)] ?? ""
                renamingSpeaker = seg
            }
        #endif
        .confirmationDialog(
            "Delete this recording?",
            isPresented: $confirmingDelete,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) { Task { await deleteRecording() } }
        } message: {
            Text(
                "The recording, its transcript and its summary are deleted everywhere. This cannot be undone."
            )
        }
        .alert(
            deleteError ?? "",
            isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })
        ) {
            Button("OK", role: .cancel) {}
        }
        .alert(
            "Rename speaker",
            isPresented: Binding(
                get: { renamingSpeaker != nil }, set: { if !$0 { renamingSpeaker = nil } })
        ) {
            renameSpeakerFields
        } message: {
            Text("Every line of this speaker takes the new name.")
        }
        .confirmationDialog(
            "Re-transcribe this recording?",
            isPresented: $confirmingReTranscribe,
            titleVisibility: .visible
        ) {
            Button("Re-transcribe") { Task { await reTranscribe() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(
                "The whole recording is transcribed again from the start, and the transcript you have now is replaced when the new one comes back. It uses your account's transcription hours, the same as a new meeting would."
            )
        }
        // Closing the field clears the query, because a search that is out of
        // sight must not leave the transcript highlighted — the reader has no
        // bar left to explain the tint, or to clear it with.
        .onChange(of: searching) { _, open in
            queryFocused = open
            if !open { query = "" }
        }
        // A backfill landed somewhere in the app, and it may well be this one:
        // the queue drains on launch, on sign-in, on every foregrounding and on
        // the Re-transcribe tap itself, so a repaired transcript can arrive
        // while the reader is sitting on the recording it belongs to. Before
        // this, it did not — the screen kept the transcript it had fetched, and
        // the new one turned up by chance on some later visit.
        .onChange(of: app.backfillRevision) { _, _ in
            Task { await backfillLanded() }
        }
        .task { await load() }
        // Keyed on the URL, so the download landing is what opens the player:
        // the block is showing "Download to play back" until this runs, and the
        // player appears in place when it does. The nil case is the reverse —
        // the audio was removed from the phone while this screen was open — and
        // has to put the block back rather than leave a player over a file that
        // is no longer there.
        .task(id: audioURL) {
            guard let audioURL else { return playback.unload() }
            await playback.load(url: audioURL)
        }
    }

    /// Where this recording's audio is, if it is anywhere. nil is the whole of
    /// the "not on the phone" state — `PlaybackBar` draws the download button
    /// from the same model.
    private var audioURL: URL? { downloads.url(for: summary.id) }

    /// Shows and hides the search field. Absent when there is no transcript to
    /// search, and absent on every tab but 回放, because what it searches is
    /// the transcript and the field would open over a page it cannot find
    /// anything on.
    @ViewBuilder
    private var searchButton: some View {
        if !readable.isEmpty && tab == .replay {
            Button {
                searching.toggle()
            } label: {
                Label("Search transcript", systemImage: "magnifyingglass")
            }
        }
    }

    /// The search field, and the reason it is hand-built rather than
    /// `.searchable`.
    ///
    /// `.searchable(text:isPresented:)` was tried first and cannot do what this
    /// screen needs: its bar lives in the navigation drawer *permanently*, and
    /// `isPresented` governs only whether the field is focused, not whether the
    /// bar exists. That leaves a search bar sitting over the transcript on every
    /// visit — which is precisely what #367 asked to avoid, and it makes the
    /// toolbar button that is supposed to summon it redundant. (iOS 26 can
    /// minimise a `.searchable` bar into a toolbar button, but the app ships to
    /// iOS 17, and a search field that exists on some phones and not others is
    /// worse than one that behaves the same everywhere.)
    ///
    /// So: page-coloured with a hairline, the same chrome as `PlaybackBar`
    /// above it and the counter bar below, and it is simply not in the view
    /// tree when nobody is searching.
    @ViewBuilder
    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(Color(.tertiaryLabel))
                .accessibilityHidden(true)
            TextField("Search this transcript", text: $query)
                .focused($queryFocused)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                // The field is a filter, not a form: there is nothing to submit
                // because the highlights are already keeping up with the typing.
                .submitLabel(.done)
                .onSubmit { queryFocused = false }
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(Color(.tertiaryLabel))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
            }
            Button("Cancel") { searching = false }
                .font(.parley.subheadline)
        }
        .font(.parley.body)
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .background(Theme.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(Color(.separator))
                .frame(height: 0.5)
        }
    }

    /// 交給你的 AI — the desktop's AskYourAi, mapped to what the phone has: the
    /// share sheet, with the analysis prompt wrapped around the transcript.
    /// ChatGPT and Claude are both in it. (The Mac's button connects an AI over
    /// MCP instead; a phone has nothing to connect.)
    private var askYourAI: some View {
        Button {
            sharingToAI = true
        } label: {
            // Drawn like the ··· beside it: a toolbar glyph in the bar's
            // tint, with its words. The plug is the desktop's (lucide `Plug`).
            HStack(spacing: 5) {
                plugGlyph
                    .accessibilityHidden(true)
                Text("Connect AI")
                    .font(.parley.subheadline)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .disabled(readable.isEmpty)
    }

    /// Everything else the page can do, behind one glyph — the desktop's 複製
    /// menu, with the actions the phone's toolbar used to spread over three
    /// buttons: copy (the open tab, the transcript, the transcript with the
    /// analysis prompt), download, move, re-transcribe, delete.
    ///
    /// Re-transcribing and deleting sit last and behind a confirmation each:
    /// one spends transcription hours, the other cannot be undone, and neither
    /// should be one mis-tap away from "copy".
    ///
    /// Download, re-transcribe and delete are personal-scope only: they go
    /// through the personal recording endpoints, so an org recording read on
    /// this phone is offered copy and (within its organization) move.
    /// What 複製 copies on the open tab: its page, or on 回放 the transcript.
    private func openTabCopyText() -> String? {
        if tab == .replay { return readable.isEmpty ? nil : plainTranscript() }
        return pageText()
    }

    /// lucide's `Plug`, the desktop's glyph on this button, drawn from its
    /// own paths (24-unit box, round stroke) so it is the same mark.
    private var plugGlyph: some View {
        LucidePlug()
            // lucide's 2 of 24 units, at this size.
            .stroke(style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
            .frame(width: 21, height: 21)
    }

    private var moreMenu: some View {
        Menu {
            // One copy: the open tab's. The transcript with the analysis
            // prompt is what 交給你的 AI hands over, so it is not repeated here.
            if let copyText = openTabCopyText() {
                Section {
                    Button {
                        copy(copyText)
                    } label: {
                        Label(copyPageLabel, systemImage: "doc.on.doc")
                    }
                }
            }
            // No Move to folder: the folder is on the page, under the name,
            // with its own Change / Choose another folder.
            Section {
                downloadItem
            }
            // The sample's transcript is written, not transcribed, and its
            // audio is not in the cloud to be sent again.
            if orgId == nil, !isSample {
                Section {
                    Button("Re-transcribe", systemImage: "arrow.clockwise") {
                        confirmingReTranscribe = true
                    }
                    .disabled(!canReTranscribe)
                } header: {
                    // Localized on the way in by `reTranscribeNote`, so
                    // `verbatim` — a key lookup here would look up a sentence
                    // that is already the answer.
                    if let note = reTranscribeNote { Text(verbatim: note) }
                }
            }
            if orgId == nil {
                Section {
                    Button(role: .destructive) {
                        confirmingDelete = true
                    } label: {
                        // The glyph in the same red as the word, not the
                        // app's tint.
                        Label {
                            Text("Delete")
                        } icon: {
                            Image(systemName: "trash")
                        }
                        .foregroundStyle(Theme.destructive)
                    }
                    .tint(Theme.destructive)
                }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "ellipsis.circle")
                .contentTransition(.symbolEffect(.replace))
                .accessibilityLabel(copied ? Text("Copied") : Text("More"))
        }
    }

    /// Fetch this recording's audio, or say how far that has got. Nothing once
    /// the audio is here: the player on 回放 is the proof. Personal scope only,
    /// for the same reason as the library row — see
    /// `LibraryView.downloadAction`. A failed attempt falls back to the
    /// button, which is the retry.
    @ViewBuilder
    private var downloadItem: some View {
        if orgId == nil, !isSample {
            switch downloads.state(for: summary.id) {
            case .absent, .failed:
                Button("Download", systemImage: "arrow.down.circle") {
                    Task { await downloads.download(summary.id, cloud: app.cloud) }
                }
            case .downloading(let fraction):
                Button {
                } label: {
                    Label(
                        "Downloading… \(Int((fraction * 100).rounded()))%",
                        systemImage: "arrow.down.circle.dotted")
                }
                .disabled(true)
            case .local:
                EmptyView()
            }
        }
    }

    /// 「複製總結」, named after the open tab so it says what lands on the
    /// clipboard — the desktop's `study.copy.page`.
    private var copyPageLabel: LocalizedStringKey {
        switch tab {
        case .summary: "Copy Summary"
        case .actions: "Copy Actions"
        case .delivery: "Copy transcript"
        case .notes: "Copy Notes"
        case .context: "Copy Background"
        case .replay: "Copy transcript"
        }
    }

    /// The open reading tab as plain text, or nil when it has nothing on it.
    private func pageText() -> String? {
        guard let meta else { return nil }
        let text: String
        switch tab {
        case .summary:
            let split = BriefSections.split(meta.brief)
            text = ([split.lead] + split.sections.map { "## \($0.title)\n\($0.body)" })
                .filter { !$0.isEmpty }.joined(separator: "\n\n")
        case .actions:
            // As the page groups them: each owner's name on its own line, their
            // items numbered under it from 1, a blank line between owners —
            // plain text that pastes cleanly into a chat or a note.
            text = meta.actionItemsByOwner.map { group in
                let items = group.items.enumerated().map { "\($0.offset + 1). \($0.element.text)" }
                return ([group.name ?? String(localized: "Unassigned")] + items)
                    .joined(separator: "\n")
            }
            .joined(separator: "\n\n")
        case .notes: text = notes(meta)
        case .context: text = background(meta)
        case .delivery, .replay: return nil
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
    }

    /// Copy, and turn the menu's glyph into a checkmark for a moment.
    @discardableResult
    private func copy(_ payload: String) -> Bool {
        guard !payload.isEmpty else { return false }
        TranscriptClipboard.write(payload)
        withAnimation { copied = true }
        copiedRevert?.cancel()
        copiedRevert = Task {
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            withAnimation { copied = false }
        }
        return true
    }

    /// The transcript has to be loaded — it is what the queued request carries
    /// as its fallback and what the re-push preserves the rest of — and the
    /// budget has to have something left in it.
    ///
    /// Only `.running` closes the item. A `.queued` recording is one nobody is
    /// working on, and refusing it there is what left people stuck: a job iOS
    /// killed on the lock screen disabled its own retry for the life of the
    /// install. Asking again is exactly the right thing to be able to do.
    private var canReTranscribe: Bool {
        guard meta != nil, retriesRemaining > 0 else { return false }
        return backfill != .running
    }

    /// Why the item above is disabled, when it is. nil when it is not: a menu
    /// that explains an action you can simply take is noise.
    private var reTranscribeNote: String? {
        if backfill == .running {
            return String(localized: "Already re-transcribing this recording.")
        }
        if retriesRemaining <= 0 {
            return String(
                localized: "This recording has been re-transcribed as many times as allowed.")
        }
        return nil
    }

    /// Send the audio for transcription again and replace the transcript with
    /// what comes back.
    ///
    /// The audio has to be on the phone first, because the queue transcribes a
    /// local file — so a recording that was never downloaded is downloaded
    /// here, through the same model the toolbar's own button drives. That is
    /// also why there is no progress indicator of its own for this step: the
    /// download ring is already in the toolbar and is already showing it.
    private func reTranscribe() async {
        guard orgId == nil, let meta else { return }
        reTranscribeError = nil

        var source = audioURL
        if source == nil {
            await downloads.download(summary.id, cloud: app.cloud)
            source = audioURL
        }
        guard let source else {
            // `download` records the reason as the row's state; it is a better
            // message than anything this screen could invent.
            if case .failed(let message) = downloads.state(for: summary.id) {
                reTranscribeError = message
            } else {
                reTranscribeError = String(localized: "Download failed")
            }
            return
        }

        do {
            try MeetingUploader.enqueueManualBackfill(
                summary: summary, meta: meta, audioAt: source)
        } catch {
            reTranscribeError = error.localizedDescription
            refreshReTranscribeState()
            return
        }
        // The prompts about the old transcript are answered by asking for a
        // new one; the chips ask about it once the new one is here.
        offersTruncatedReport = false
        offersEmptyReport = false

        await drainNow()
    }

    /// Run the queue now, for a request that is already in it.
    ///
    /// What the "start now" button in the status panel does, and what the tail
    /// of `reTranscribe()` does once it has queued the work. Deliberately not a
    /// second `enqueueManualBackfill`: the manifest and the audio are already on
    /// disk, and re-queuing would spend another retry from the budget for a job
    /// the user has already paid for. This is the foregrounding drain, asked for
    /// by hand.
    private func drainNow() async {
        // Whatever the last attempt said is about to be answered by this one,
        // and a red line under a live spinner is the panel claiming both at
        // once.
        reTranscribeError = nil
        // Somebody asked for this run, here — so when it lands, they are the
        // person to ask how the transcript it replaced went wrong.
        awaitingReTranscribe = true
        // Optimistic, and true within the frame: the drain below is what runs
        // this recording. It is also what takes the button off the screen, so
        // the same pass cannot be asked for twice while it is under way.
        backfill = .running
        let result = await app.syncPendingBackfills(manual: true)
        refreshReTranscribeState()
        if backfill == .none {
            // Gone from the queue is the one unambiguous "it worked": the new
            // transcript is on the server, and `load()` is what puts it on the
            // screen.
            await load()
            reTranscribeLanded()
            return
        }
        // Still queued. Say what went wrong — the queue now keeps the reason
        // instead of swallowing it — and let the panel below say what happens
        // to the request next.
        reTranscribeError = failureMessage(result.failure)
    }

    /// Why a pass came back without this recording's new transcript.
    ///
    /// The queue's own reason when it kept one and it is a reason worth reading.
    /// A `CancellationError` is not: it means the app went away mid-pass, which
    /// the reader can see for themselves and which the foreground drain already
    /// takes care of.
    private func failureMessage(_ failure: Error?) -> String {
        if let failure, !(failure is CancellationError) {
            return failure.localizedDescription
        }
        return String(localized: "Re-transcribing didn't finish this time.")
    }

    /// A backfill — possibly another recording's — finished pushing.
    ///
    /// Reloading rather than matching ids: `backfillRevision` is a counter by
    /// design, and a wasted meta fetch on the recording that is on screen costs
    /// less than the bookkeeping to avoid it.
    private func backfillLanded() async {
        refreshReTranscribeState()
        if backfill == .none { reTranscribeError = nil }
        await load()
        if backfill == .none { reTranscribeLanded() }
    }

    /// `retranscribe`: a run asked for on this screen has replaced the
    /// transcript. Offer the chips, once per recording.
    private func reTranscribeLanded() {
        guard awaitingReTranscribe else { return }
        awaitingReTranscribe = false
        guard FeedbackCenter.shared.mayOffer(.retranscribe, recordingId: summary.id) else { return }
        withAnimation { showsReTranscribeChips = true }
    }

    private func refreshReTranscribeState() {
        guard orgId == nil else { return }
        backfill = MeetingUploader.backfillState(for: summary.id)
        retriesRemaining = MeetingUploader.manualRetriesRemaining(for: summary.id)
    }

    /// What the view renders, and therefore what "copy the transcript" means
    /// here: the tentative tail a live session leaves behind never reaches this
    /// screen, so it must not reach the pasteboard either.
    private var readable: [TranscriptSegment] {
        meta?.segments.filter { $0.isFinal } ?? []
    }

    private func plainTranscript() -> String {
        guard let meta else { return "" }
        return TranscriptClipboard.plainText(readable) { meta.speakerLabel(for: $0) }
    }

    /// The analysis prompt and the transcript, for the user's own AI.
    private func handoffText() -> String {
        guard let meta, !readable.isEmpty else { return "" }
        return HandoffPrompt.build(summary: summary, meta: meta)
    }

    /// The header over the tabs, and every tab built at once with only the
    /// chosen one visible and touchable.
    ///
    /// Stacked rather than swapped so each keeps its own scroll position — the
    /// reader who jumps from the summary into 回放 and comes back finds the
    /// summary where they left it (the desktop's `KeptTabs`) — and so the
    /// transcript keeps following the audio while another tab is up.
    private func page(_ meta: RecordingMeta) -> some View {
        let tabs = availableTabs(meta)
        let shown = tabs.contains(tab) ? tab : .summary
        return VStack(spacing: 0) {
            header(meta, tabs: tabs, shown: shown)
            ZStack {
                ForEach(tabs, id: \.self) { candidate in
                    tabPage(candidate, meta: meta)
                        .opacity(candidate == shown ? 1 : 0)
                        .allowsHitTesting(candidate == shown)
                        .accessibilityHidden(candidate != shown)
                }
            }
            .frame(maxHeight: .infinity)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            guideBar
        }
        // Search belongs to the transcript. Leaving 回放 closes it, which
        // also clears the query (see `onChange(of: searching)`).
        .onChange(of: tab) { _, now in
            if now != .replay { searching = false }
            Self.rememberedTabs[summary.id] = now
        }
    }

    /// The desktop's order, 筆記 and 會議背景 only when the meeting has them.
    private func availableTabs(_ meta: RecordingMeta) -> [ResultTab] {
        ResultTab.allCases.filter { candidate in
            switch candidate {
            case .notes: !notes(meta).isEmpty
            case .context: !background(meta).isEmpty
            // Something to score: at least one final line with words in it.
            case .delivery:
                readable.contains { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            default: true
            }
        }
    }

    private func notes(_ meta: RecordingMeta) -> String {
        MeetingContextParts.notes(meta.meetingContext)
    }

    private func background(_ meta: RecordingMeta) -> String {
        MeetingContextParts.background(meta.meetingContext)
    }

    /// The recording's own header: name, filing row, the prompts about the
    /// whole recording, and the tabs. It does not scroll — the tabs do, under
    /// it — so 「變更」 and the tabs are always a tap away.
    private func header(_ meta: RecordingMeta, tabs: [ResultTab], shown: ResultTab) -> some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                RecordingTitleView(
                    title: displayTitle,
                    editable: orgId == nil,
                    autoNamed: autoNamed.ids.contains(summary.id),
                    rename: rename)
                filingRow
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 4)
            .padding(.bottom, 6)
            // The ended meeting's microphone question stays near the top, as
            // the record screen's card did before End brought the user here.
            if let micPrompt {
                FeedbackPromptCard(
                    trigger: .micRecovery,
                    recordingId: micPrompt.id,
                    text: Text(
                        "The microphone dropped \(micPrompt.micRecoveries) times during this recording."),
                    send: {
                        self.micPrompt = nil
                        micPrompt.sendMicRecoveryReport()
                    },
                    close: { withAnimation { self.micPrompt = nil } })
                .padding(.horizontal, 20)
                .padding(.vertical, 6)
            }
            // Here rather than in the transcript: the strip is about the
            // whole recording, and it has to be readable from every tab.
            truncatedStrip(meta)
            if showsReTranscribeChips {
                RetranscribeChips(
                    recordingId: summary.id,
                    send: { tag in
                        showsReTranscribeChips = false
                        sendFeedback(.retranscribe, meta: meta, tags: [tag.rawValue])
                    },
                    close: { showsReTranscribeChips = false })
            }
            ResultTabBar(
                tabs: tabs,
                selection: Binding(get: { shown }, set: { tab = $0 }),
                counts: [.actions: meta.actionItems.count, .notes: noteLines(meta)],
                playingElsewhere: playback.isPlaying && shown != .replay,
                pause: { playback.pause() })
        }
        .background(Theme.background)
    }

    /// How many lines of notes were taken — the count beside 筆記.
    private func noteLines(_ meta: RecordingMeta) -> Int {
        notes(meta).split(separator: "\n").filter {
            !$0.trimmingCharacters(in: .whitespaces).isEmpty
        }.count
    }

    @ViewBuilder
    private func tabPage(_ candidate: ResultTab, meta: RecordingMeta) -> some View {
        switch candidate {
        case .summary:
            SummaryPage(
                meta: meta, canGenerate: !readable.isEmpty,
                seek: { jump(to: $0) }, generate: { sharingToAI = true })
        case .actions:
            ActionsPage(
                meta: meta, folderName: currentFolderName, canTick: isSample,
                seek: { jump(to: $0) },
                tick: { id, done in tickActionItem(id, done: done) })
        case .notes:
            ContextPage(
                caption: "Notes you took in the floating window during the meeting",
                text: notes(meta), seek: { jump(to: $0) })
        case .context:
            ContextPage(
                caption: "Prepared before the meeting; the AI reads it with the transcript",
                text: background(meta), seek: { jump(to: $0) })
        case .delivery:
            DeliveryPage(meta: meta, markSelf: markSelf, seek: { jump(to: $0) })
        case .replay:
            replay(meta)
        }
    }

    /// The rename prompt's field and buttons. The placeholder is the label the
    /// speaker falls back to, so an emptied field says what it will read.
    @ViewBuilder
    private var renameSpeakerFields: some View {
        if let seg = renamingSpeaker, let meta {
            var unnamed = meta
            let _ = unnamed.setSpeakerName(RecordingMeta.speakerKey(seg), to: "")
            TextField(unnamed.speakerLabel(for: seg), text: $speakerNameDraft)
            Button("Cancel", role: .cancel) {}
            Button("Save") { renameSpeaker(RecordingMeta.speakerKey(seg), to: speakerNameDraft) }
        }
    }

    /// The desktop's `setSpeakerName`: on the screen at once; a personal
    /// recording also writes it to the meta — read-modify-write like the self
    /// mark, so nothing the Mac changed meanwhile is lost. The sample, the demo
    /// and an organization's recordings keep the name on the screen only.
    private func renameSpeaker(_ key: String, to name: String) {
        guard meta?.setSpeakerName(key, to: name) == true else { return }
        guard orgId == nil, !isSample else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures { return }
        #endif
        let id = summary.id
        let fallback = summary
        let cloud = app.cloud
        Task {
            do {
                var fresh = try await cloud.recordingMeta(id: id)
                guard fresh.setSpeakerName(key, to: name) else { return }
                try await cloud.pushRecording(
                    id: id, summary: CloudRecordingSummary(projecting: fresh, fallback: fallback),
                    meta: fresh)
            } catch {
                Self.log.warning(
                    "saving a speaker name failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// 標記為我 on the 評分 tab: the desktop's `markSelfSpeaker`. The mark is
    /// kept on the screen at once; a personal recording also writes it to the
    /// meta (a read-modify-write, so nothing the Mac changed meanwhile is lost)
    /// — and, when the mark moved, drops the tone read, which judged whoever
    /// was the user before. The sample, the demo and an organization's
    /// recordings keep the mark on the screen only.
    private func markSelf(_ key: String?) {
        guard meta?.markSelf(key) == true else { return }
        guard orgId == nil, !isSample else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures { return }
        #endif
        let id = summary.id
        let fallback = summary
        let cloud = app.cloud
        Task {
            do {
                var fresh = try await cloud.recordingMeta(id: id)
                guard fresh.markSelf(key) else { return }
                try await cloud.pushRecording(
                    id: id, summary: CloudRecordingSummary(projecting: fresh, fallback: fallback),
                    meta: fresh)
            } catch {
                Self.log.warning(
                    "saving the self mark failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// 回放, the replay workbench: the player pinned at the top, the transcript
    /// scrolling under it with the highlights above its first turn.
    private func replay(_ meta: RecordingMeta) -> some View {
        transcript(meta)
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    PlaybackBar(
                        controller: playback, summary: summary, orgId: orgId,
                        markers: meta.findings.map { Double($0.atMs) / 1000 })
                    if searching { searchField }
                }
            }
    }

    // MARK: the guided lap

    @ViewBuilder
    private var guideBar: some View {
        let _ = lapTick
        if lap.isVisible(state: gettingStarted.state, isLapRecording: isLapRecording) {
            GuideBar(
                display: lap.display,
                recordingId: summary.id,
                questions: HandoffPrompt.questions(for: summary.id),
                filedFolder: lastFiling?.folder ?? currentFolderName,
                renamed: lastFiling?.renamed ?? false,
                hasSuggestion: filing.hasSomethingToOffer,
                showSuggestion: showSuggestion,
                openTranscript: {
                    tab = .replay
                    if let first = readable.first {
                        jumpTarget = first.id
                        jumpRequest += 1
                        light(first.id)
                    }
                },
                share: { sharingToAI = true },
                copy: {
                    let text = handoffText()
                    guard !text.isEmpty else { return }
                    TranscriptClipboard.write(text)
                    GettingStartedStore.shared.mark(.sharedToAI)
                },
                startMeeting: { router.tab = .record },
                notNow: { withAnimation { gettingStarted.dismiss() } },
                close: { withAnimation { lap.close() } })
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    /// Step 1's action: point at the filing row's suggestion, or — a recording
    /// with no suggestion pending — open the folder picker, which is the same
    /// lesson.
    private func showSuggestion() {
        guard filing.hasSomethingToOffer else {
            choosingFolder = true
            return
        }
        rowHighlighted = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.2))
            rowHighlighted = false
        }
    }

    /// One redraw when a ✓ hold ends, rather than a timer.
    private func scheduleLapRedraw() {
        guard let end = lap.holdEndsAt else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow) + 0.05))
            lapTick += 1
        }
    }

    private var currentFolderName: String? {
        guard let currentFolderId else { return nil }
        return folders.first { $0.id == currentFolderId }?.name
    }

    // MARK: the suggestion

    /// What an accepted suggestion changes on this screen, and what it
    /// retires.
    private func wireFiling() {
        filing.onApplied = { title, filed, created in
            if let created, !folders.contains(where: { $0.id == created.id }) {
                folders.append(created)
            }
            if let title {
                displayTitle = title
                meta?.title = title
                onTitleChange?(title)
            }
            // A meeting that just ended was handed here from the Record tab,
            // and the Library may be listing it under the name it landed
            // with; reload it, as the record screen's card used to ask.
            if endedMeeting != nil, title != nil || filed != nil { app.noteLibraryChanged() }
            if let filed {
                let folderId = filed.folderId
                currentFolderId = folderId
                meta?.folderId = folderId
                onFolderChange?(folderId)
                if let folderId {
                    let name = folders.first { $0.id == folderId }?.name ?? created?.name ?? ""
                    lastFiling = (name, autoNamed.ids.contains(summary.id))
                }
            }
        }
        filing.onRetired = {
            suggestionRetired = true
            meta?.filingSuggestion = nil
        }
    }

    /// The page was opened for a meeting that just ended: run (or join) the
    /// filing pass for it, and ask about the microphone if it kept dropping.
    /// `consider` spends the pass once per recording and keeps the
    /// `named`/`filed` rules, so a half answered on the live screen is not
    /// asked again.
    private func considerEndedMeeting() {
        guard let endedMeeting, orgId == nil else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures {
                ScreenshotDemo.seedEndedMeetingFiling(filing)
                return
            }
        #endif
        filing.consider(endedMeeting.settled, app: app)
        if micPrompt == nil, let finished = endedMeeting.finished,
            finished.id == summary.id, finished.offersMicRecoveryPrompt
        {
            micPrompt = finished
        }
    }

    /// Offer the recording's pending suggestion, once the meta is here — and
    /// again when the folders land, so the sample's chips can include the
    /// user's own recent folders. Personal scope only: an org recording cannot
    /// be renamed or re-filed from the phone.
    ///
    /// Not for a meeting that just ended: its pass is `considerEndedMeeting`'s,
    /// which also writes what it finds into the meta — reading that back here
    /// would offer the same suggestion a second way, without the live
    /// screen's `named`/`filed` answers.
    private func presentSuggestion() {
        guard orgId == nil, endedMeeting == nil, !suggestionRetired, let meta,
            var suggestion = meta.filingSuggestion
        else { return }
        if isSample, let manifest = SampleRecordingStore.shared.manifest,
            let composed = manifest.filingSuggestion(existingFolders: folders)
        {
            suggestion = composed
        }
        filing.present(
            suggestion, currentTitle: displayTitle, currentFolderId: currentFolderId,
            folders: folders, target: isSample ? .sample : .cloud(id: summary.id), app: app)
    }

    /// The sample keeps its ticks on the phone. A cloud recording's 後續行動
    /// does not offer the tap at all — see `ActionsPage`.
    private func tickActionItem(_ id: String, done: Bool) {
        guard isSample else { return }
        SampleRecordingStore.shared.setActionItem(id, done: done)
        meta?.setActionItem(id, done: done)
    }

    /// A moment on any tab, taken to 回放 — the desktop's `useSeekToReplay`:
    /// switch tabs, send the audio there, scroll the turn into view and light
    /// it.
    ///
    /// The scroll is asked for separately from the seek because a recording
    /// whose audio is not on the phone cannot seek, and the jump must still
    /// land on the words.
    private func jump(to ms: UInt64) {
        let segments = readable
        guard let turn = TranscriptAnchor.turn(at: ms, in: segments) else {
            tab = .replay
            return
        }
        tab = .replay
        if playback.isSeekable {
            playback.seek(to: Double(TranscriptAnchor.seekMs(for: ms, in: segments)) / 1000)
        }
        jumpTarget = turn.id
        jumpRequest += 1
        light(turn.id)
    }

    /// Wash a turn in the tint for about two seconds, then let it fade.
    private func light(_ turnID: String) {
        withAnimation(.easeOut(duration: 0.15)) { litTurn = turnID }
        #if DEBUG
            // The screenshot route holds the wash so the frame can be taken.
            if ScreenshotDemo.shared.holdsLitTurn { return }
        #endif
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            guard litTurn == turnID else { return }
            withAnimation(.easeOut(duration: 0.6)) { litTurn = nil }
        }
    }

    /// One continuous column, the way the desktop reads a transcript: turn
    /// after turn separated by whitespace. No rows, no rules, no cards — the
    /// speaker label is what marks a turn's start, so nothing else has to. The
    /// analysis appears as the compact 重點 list above the first turn and as a
    /// 💡 line under the turn each finding starts in.
    private func transcript(_ meta: RecordingMeta) -> some View {
        let segments = meta.segments.filter { $0.isFinal }
        let current = currentTurn(segments)
        let annotations = Self.annotations(meta.findings, in: segments)
        // Computed once per render and handed down two ways: the flat list is
        // what `n of N` counts and what the chevrons walk, and the grouping is
        // what each turn highlights from without re-scanning the whole list.
        let hits = TranscriptSearch.hits(in: segments, query: query)
        let byTurn = Dictionary(grouping: hits, by: { $0.segmentID })
        let active = hits.indices.contains(currentHit) ? hits[currentHit] : hits.first
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    reTranscribeStatus
                    if !meta.findings.isEmpty {
                        HighlightsStrip(findings: meta.findings) { jump(to: $0) }
                    }
                    if segments.isEmpty {
                        emptyTranscript(meta)
                    }
                    ForEach(segments, id: \.id) { seg in
                        turn(
                            seg, meta: meta, isCurrent: seg.id == current,
                            hits: byTurn[seg.id] ?? [], active: active,
                            findings: annotations[seg.id] ?? [])
                    }
                }
                .padding(20)
            }
            // A user pan turns following off. `simultaneousGesture` so the scroll
            // view still scrolls — this only wants to *know*, not to take the
            // gesture. It never fires for a programmatic `scrollTo`, which is
            // precisely the distinction that has to be made.
            .simultaneousGesture(
                DragGesture(minimumDistance: 8).onChanged { _ in followsAudio = false })
            // 2× while an edge is held, and it lives here rather than in the
            // strips it draws. An overlay is a *sibling* layered above the scroll
            // view, and hit testing — which runs before any gesture arbitration —
            // hands the touch to the topmost layer that will take it and never
            // gives it back to the one underneath. A strip that merely *might*
            // want the touch therefore takes it away from the scroll view's pan
            // outright, which is how 44pt of each edge stopped scrolling at all.
            // On the scroll view the press is in the pan's own arena and loses to
            // it by priority the moment the finger moves.
            .simultaneousGesture(twoXHold)
            // The scroll view's own width, for the edge test above.
            .background {
                GeometryReader { geo in
                    Color.clear
                        .onAppear { transcriptWidth = geo.size.width }
                        .onChange(of: geo.size.width) { _, width in transcriptWidth = width }
                }
            }
            .overlay(alignment: .top) { twoXPill }
            .overlay { edgeZones }
            // The one place 2× is released, and it is driven by the gesture state
            // unwinding rather than by an `onEnded`: a cancelled press has no end.
            .onChange(of: pressing) { _, down in
                guard !down else { return }
                playback.holdTwoX(false)
                pressStart = nil
            }
            .onChange(of: current) { _, turn in
                guard followsAudio, playback.isPlaying, let turn else { return }
                // Upper third, so there is context above and a paragraph's worth
                // of what is coming below. Once per turn change, which is what
                // keying the change on the turn id rather than on the clock buys.
                withAnimation(.easeOut(duration: 0.35)) {
                    proxy.scrollTo(turn, anchor: UnitPoint(x: 0, y: 0.3))
                }
            }
            .onChange(of: playback.isPlaying) { _, playing in
                if playing { followsAudio = true }
            }
            // A seek is not the same question as following. Following asks
            // whether the app may move the page while nobody asked it to, and
            // while paused the answer is no; a seek *is* the asking, so it takes
            // the reader there unconditionally — paused as much as playing, which
            // is the whole of dragging the timeline to a point to read what was
            // said at it.
            //
            // The target is recomputed here rather than left to `onChange(of:
            // current)` below. Both run in the same update, in modifier order,
            // and that one reads `followsAudio` before this one has written it —
            // so a discrete seek, the VoiceOver ±15 s or a short flick, is lost
            // between them. Recomputing sidesteps the ordering entirely: it does
            // not care whether `current` changed at all.
            //
            // Unanimated on purpose. A scrub emits one of these per frame, and
            // 0.35 s animations sixty times a second pile up and read as lag; a
            // seek is a jump, and the finger is already supplying the continuity.
            .onChange(of: playback.seekGeneration) { _, _ in
                followsAudio = true
                guard let turn = currentTurn(segments) else { return }
                proxy.scrollTo(turn, anchor: UnitPoint(x: 0, y: 0.3))
            }
            // A new query starts again from the top hit and takes the reader
            // there. Recomputed inside rather than closing over `hits`, so the
            // scroll target is the new query's first match and not the previous
            // keystroke's.
            .onChange(of: query) { _, typed in
                currentHit = 0
                guard let first = TranscriptSearch.hits(in: segments, query: typed).first
                else { return }
                followsAudio = false
                withAnimation(.easeOut(duration: 0.35)) {
                    proxy.scrollTo(first.segmentID, anchor: UnitPoint(x: 0, y: 0.3))
                }
            }
            // A jump from another tab. Unanimated: the tab has just
            // changed under the reader, and a scroll animating on top of that
            // reads as the page sliding about.
            .onChange(of: jumpRequest) { _, _ in
                guard let jumpTarget else { return }
                followsAudio = false
                proxy.scrollTo(jumpTarget, anchor: UnitPoint(x: 0, y: 0.3))
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                matchBar(hits: hits, proxy: proxy)
            }
        }
    }

    /// Which turn each finding starts in, for the 💡 lines. A finding before
    /// the first turn belongs to the first turn.
    private static func annotations(
        _ findings: [RecordingMeta.Finding], in segments: [TranscriptSegment]
    ) -> [String: [RecordingMeta.Finding]] {
        var byTurn: [String: [RecordingMeta.Finding]] = [:]
        for finding in findings {
            guard let turn = TranscriptAnchor.turn(at: finding.atMs, in: segments) else { continue }
            byTurn[turn.id, default: []].append(finding)
        }
        return byTurn
    }

    /// `n of N` and the two chevrons, pinned under the transcript while a query
    /// is live and gone the moment it is cleared.
    ///
    /// A `safeAreaInset` for the same reason the player is one: the transcript
    /// keeps its own scrolling and scrolls *under* the bar, so walking the hits
    /// never has the counter scroll away from the reader who is using it.
    ///
    /// Same chrome as `PlaybackBar` — page-coloured with a hairline — so the
    /// screen reads as one surface with something pinned at each end rather
    /// than a transcript wedged between two tinted bands.
    @ViewBuilder
    private func matchBar(hits: [TranscriptSearch.Hit], proxy: ScrollViewProxy) -> some View {
        if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            HStack(spacing: 18) {
                if hits.isEmpty {
                    Text("No matches")
                } else {
                    Text("\(min(currentHit, hits.count - 1) + 1) of \(hits.count)")
                        .monospacedDigit()
                }
                Spacer(minLength: 0)
                // Up and down, not left and right: the transcript is one
                // column and the previous match is above the thumb, not behind
                // it.
                chevron("chevron.up", label: "Previous match", hits: hits, step: -1, proxy: proxy)
                chevron("chevron.down", label: "Next match", hits: hits, step: 1, proxy: proxy)
            }
            .font(.parley.footnote)
            .foregroundStyle(Color(.secondaryLabel))
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(Theme.background)
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(Color(.separator))
                    .frame(height: 0.5)
            }
        }
    }

    private func chevron(
        _ symbol: String, label: LocalizedStringKey, hits: [TranscriptSearch.Hit],
        step delta: Int, proxy: ScrollViewProxy
    ) -> some View {
        Button {
            step(delta, hits: hits, proxy: proxy)
        } label: {
            Image(systemName: symbol)
                .font(.parley.footnote.weight(.semibold))
                // A caption-sized glyph is a 10pt target; the padding is what
                // makes it a thumb-sized one without making it look like a
                // button.
                .frame(width: 32, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(hits.isEmpty)
        .accessibilityLabel(label)
    }

    /// Move to the next or previous hit, wrapping at both ends.
    ///
    /// Turns following off, and that is the point of it: without this, the next
    /// turn change during playback scrolls the transcript off the hit the reader
    /// just asked to be taken to. Somebody walking matches is reading, not
    /// listening along, and the playhead has to give way.
    private func step(_ delta: Int, hits: [TranscriptSearch.Hit], proxy: ScrollViewProxy) {
        guard !hits.isEmpty else { return }
        let from = min(currentHit, hits.count - 1)
        let next = (from + delta + hits.count) % hits.count
        currentHit = next
        followsAudio = false
        withAnimation(.easeOut(duration: 0.35)) {
            proxy.scrollTo(hits[next].segmentID, anchor: UnitPoint(x: 0, y: 0.3))
        }
    }

    /// One turn. The speaker label goes **blue while the audio is inside this
    /// turn** — the same rule as the live screen, where blue means "this is
    /// happening now". On a finished recording nothing is happening until
    /// somebody presses play, and then exactly one turn is.
    private func turn(
        _ seg: TranscriptSegment, meta: RecordingMeta, isCurrent: Bool,
        hits: [TranscriptSearch.Hit], active: TranscriptSearch.Hit?,
        findings: [RecordingMeta.Finding]
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                // The desktop's speaker badge: tapping it renames the speaker
                // (every one of their lines at once); it does not seek.
                Button {
                    speakerNameDraft = meta.speakerNames[RecordingMeta.speakerKey(seg)] ?? ""
                    renamingSpeaker = seg
                } label: {
                    Text(verbatim: meta.speakerLabel(for: seg))
                        .font(.parley.footnote.weight(.semibold))
                        .foregroundStyle(isCurrent ? Theme.primary : Color(.secondaryLabel))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(Text("Tap to rename the speaker"))
                // The timecode is the way into the audio from the text. A plain
                // tertiary numeral rather than a tinted control: it is one of
                // dozens on the screen, and colouring every one of them blue
                // would spend the signal on furniture.
                Button {
                    playback.seek(to: Double(seg.startMs) / 1000)
                } label: {
                    Text(verbatim: TranscriptClipboard.clock(seg.startMs))
                        .font(.parley.caption2.monospacedDigit())
                        .foregroundStyle(Color(.tertiaryLabel))
                }
                .buttonStyle(.plain)
                .disabled(!playback.isSeekable)
            }
            Text(highlighting(seg, hits: hits, active: active))
                .font(.parley.body)
                .foregroundStyle(flashedTurn == seg.id ? Theme.primary : Color(.label))
                .textSelection(.enabled)
                // The words are the target people actually reach for — the
                // timecode is a caption-sized numeral nobody finds. A tap
                // anywhere in the paragraph seeks to where the paragraph starts.
                //
                // `onTapGesture` and not `simultaneousGesture(TapGesture())`:
                // the shared version never fires here at all, because the
                // selectable `Text` has recognizers of its own and a
                // simultaneous tap loses to them. Ordering matters too — this
                // has to come *after* `textSelection`. Nothing is given up by
                // taking the tap outright: the long press belongs to the row's
                // `contextMenu` below, which is where "Copy" has always lived
                // on this screen, and a drag still belongs to the scroll view.
                .onTapGesture { seekToTurn(seg) }
            ForEach(findings) { finding in
                annotation(finding, in: seg)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // The wash reaches past the text on every side without moving it:
        // padded out, filled, padded back.
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Theme.primary.opacity(litTurn == seg.id ? 0.12 : 0)))
        .padding(-8)
        .id(seg.id)
        // Selection alone can't reach the speaker and the clock — they are
        // separate `Text` views — so the row-level copy takes the whole turn,
        // header included.
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") {
                TranscriptClipboard.write(
                    TranscriptClipboard.plainText(
                        seg, label: meta.speakerLabel(for: seg)))
            }
        }
    }

    /// The analysis, as a margin note: a finding that starts in this turn, in
    /// secondary ink under the words, with the lightbulb the old header's
    /// finding count used. Tapping it goes to the finding's own moment.
    private func annotation(_ finding: RecordingMeta.Finding, in seg: TranscriptSegment) -> some View {
        Button {
            if playback.isSeekable { playback.seek(to: Double(finding.atMs) / 1000) }
            light(seg.id)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Image(systemName: "lightbulb")
                    .font(.parley.caption)
                    .accessibilityHidden(true)
                Text(verbatim: finding.title)
                    .font(.parley.footnote)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(Color(.secondaryLabel))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.top, 2)
        .accessibilityLabel(Text("Highlight: \(finding.title)"))
    }

    /// A turn's text with its search hits marked.
    ///
    /// Background tint rather than bold or a colour change: the transcript is a
    /// page of prose in one weight, and re-weighting words inside it makes the
    /// paragraph look mis-set. A wash behind the glyphs leaves the text exactly
    /// as it reads unsearched — which matters, because every other hit stays on
    /// screen while the reader works through them.
    ///
    /// Two strengths. Every hit gets the pale one so the reader can see how the
    /// matches are distributed; the current one gets twice that, so `n of N` is
    /// pointing at something findable without a second kind of mark.
    ///
    /// `Text(verbatim:)` is not used any more, but nothing is given up: an
    /// `AttributedString` built from a plain `String` carries no markdown
    /// parsing either, so a turn containing `*` or `_` still renders as spoken.
    private func highlighting(
        _ seg: TranscriptSegment, hits: [TranscriptSearch.Hit],
        active: TranscriptSearch.Hit?
    ) -> AttributedString {
        var text = AttributedString(seg.text)
        for hit in hits {
            guard let range = Range(hit.range, in: text) else { continue }
            text[range].backgroundColor = Theme.primary.opacity(hit == active ? 0.5 : 0.25)
        }
        return text
    }

    /// Send the audio to the start of a turn, and say so.
    ///
    /// A no-op with no visual answer when the audio is not on the phone: the
    /// timecode next to it is `.disabled` for the same reason, and a paragraph
    /// that flashed blue without the player moving would be a lie about what
    /// just happened. Seeking also re-enables following, via `seekGeneration` —
    /// somebody who taps a paragraph to hear it wants the transcript to keep up
    /// with the audio again.
    private func seekToTurn(_ seg: TranscriptSegment) {
        guard playback.isSeekable else { return }
        playback.jump(to: Double(seg.startMs) / 1000)
        withAnimation(.easeOut(duration: 0.1)) { flashedTurn = seg.id }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(250))
            // Guarded on the id so a second tap elsewhere, landing inside this
            // one's 250 ms, does not have its own flash cancelled by the first
            // tap's timer coming due.
            guard flashedTurn == seg.id else { return }
            withAnimation(.easeOut(duration: 0.2)) { flashedTurn = nil }
        }
    }

    /// The turn the playhead is inside: the last one that has started.
    ///
    /// Deliberately by `startMs` alone rather than by the `startMs…endMs` range.
    /// The ranges have gaps — a pause between turns belongs to neither — and
    /// during a pause the turn that was just spoken is the one a reader's eye is
    /// on, so it keeps the label rather than handing it back to nobody.
    private func currentTurn(_ segments: [TranscriptSegment]) -> String? {
        guard playback.duration > 0 else { return nil }
        let ms = UInt64(max(0, playback.currentTime * 1000))
        var found: String?
        for seg in segments {
            if seg.startMs <= ms { found = seg.id } else { break }
        }
        return found
    }

    /// How wide a band at either edge holds 2×. The same number twice over: the
    /// strips `edgeZones` draws, and the test `twoXHold` applies.
    private static let edgeBand: CGFloat = 44

    /// The two strips that mark where 2× can be held — YouTube's gesture, on the
    /// only part of this screen with room for it.
    ///
    /// They are a map and nothing else: `allowsHitTesting(false)`, because the
    /// gesture itself is on the scroll view. An overlay is a sibling layered
    /// above the scroll view, not a descendant of it, and hit testing runs before
    /// gesture arbitration — so a strip that takes the touch keeps it, and the
    /// pan recognizer underneath never enters the arena at all. That is not a
    /// theory: gating these on `searching` was once necessary because the
    /// right-hand strip sat on top of the "next match" chevron and swallowed
    /// taps meant for a `Button`, a far stronger claimant than a pan. Inert, the
    /// strips cannot swallow anything, and the gate is gone with them — 2× works
    /// while searching again.
    ///
    /// **Do not put the gesture back here.** It scrolls because it is over there.
    private var edgeZones: some View {
        HStack(spacing: 0) {
            edgeZone
            Spacer(minLength: 0)
            edgeZone
        }
        .allowsHitTesting(false)
    }

    private var edgeZone: some View {
        Color.clear
            .frame(width: Self.edgeBand)
            .accessibilityLabel("Playback speed")
            .accessibilityHint("Hold for 2×")
    }

    /// Hold an edge of the transcript for 2×, released on let-go.
    ///
    /// `simultaneously(with:)` and not `sequenced(before:)` because the decision
    /// needs the touch's *location* from first touch-down, and a long press
    /// carries none — the drag is there to say where, not to move. It is also
    /// what keeps the state honest: `pressing` follows the drag, which lives
    /// until the finger leaves, where the press is over the moment its 0.35 s is
    /// up.
    ///
    /// `maximumDistance` is what keeps scrolling clean. A finger already on its
    /// way fails the press at 10pt and the pan carries on; a finger that stays
    /// put for a third of a second meant it.
    ///
    /// The press's own `onEnded` is the moment 2× engages, and it has to be:
    /// a `LongPressGesture`'s value reads `true` from touch-down — it means "a
    /// press is being detected", not "a press has succeeded" — so engaging on
    /// the value would put every tap near an edge into 2× for as long as the tap
    /// lasted. `onEnded` fires when the duration is satisfied, which is the
    /// thing being asked about.
    private var twoXHold: some Gesture {
        LongPressGesture(minimumDuration: 0.35, maximumDistance: 10)
            .onEnded { _ in
                guard let start = pressStart, startedInEdgeBand(start) else { return }
                playback.holdTwoX(true)
            }
            .simultaneously(
                with: DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        // Written once per touch: `startLocation` does not move,
                        // and re-assigning it on every frame of a scroll would
                        // invalidate the whole transcript sixty times a second.
                        guard pressStart != value.startLocation else { return }
                        pressStart = value.startLocation
                    }
            )
            .updating($pressing) { value, state, _ in
                state = value.second != nil
            }
    }

    /// Whether a touch went down in one of the bands at either edge.
    ///
    /// The width guard is not paranoia: before the first layout `transcriptWidth`
    /// is 0, the right-hand test reads `x > -44`, and the whole page would be an
    /// edge band.
    private func startedInEdgeBand(_ point: CGPoint) -> Bool {
        guard transcriptWidth > 0 else { return false }
        return point.x < Self.edgeBand || point.x > transcriptWidth - Self.edgeBand
    }

    /// What YouTube shows while the same gesture is held: a small mark saying the
    /// speed is not the one you chose, so a release is obviously what ends it.
    ///
    /// A badge, so it takes no touches: it appears over the transcript in the
    /// middle of a hold, and a hit-testable one would be a hole in the page
    /// exactly where the reader is already pressing.
    @ViewBuilder
    private var twoXPill: some View {
        if playback.isHoldingTwoX {
            HStack(spacing: 4) {
                Text(verbatim: PlaybackRate.label(PlaybackController.heldRate))
                Image(systemName: "play.fill")
            }
            .font(.parley.footnote.monospacedDigit())
            .foregroundStyle(Color(.label))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                Capsule().fill(Theme.background)
                    .overlay(Capsule().stroke(Color(.separator), lineWidth: 0.5)))
            .padding(.top, 8)
            .transition(.opacity)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    /// A few lines at the top of the transcript saying what this recording's
    /// re-transcription is doing, if anything.
    ///
    /// Deliberately not a spinner over the screen and deliberately not a
    /// disabled state on the text. The job takes minutes, the transcript that
    /// is already here is readable and playable throughout, and the only thing
    /// that changes when the new one lands is the words — so the honest UI is a
    /// sentence saying so, above a document that still works.
    ///
    /// The spinner belongs to `.running` **only**. Spinning over a request that
    /// nothing is running is the whole of the reported bug: the app said it was
    /// transcribing, it was not, and there was no second thing on the screen to
    /// contradict it. Waiting therefore gets plain text, the truth about what
    /// will move it, and a button that moves it now. For the same reason the
    /// failure line and the spinner are in different branches and can never
    /// appear together.
    @ViewBuilder
    private var reTranscribeStatus: some View {
        switch backfill {
        case .running:
            statusPanel {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini)
                    Text("Re-transcribing… this can take a few minutes.")
                }
                .font(.parley.footnote)
                .foregroundStyle(Color(.secondaryLabel))
                .accessibilityElement(children: .combine)
            }
        case .queued(let lastAttempt):
            statusPanel {
                failureLine
                VStack(alignment: .leading, spacing: 6) {
                    if let lastAttempt {
                        Text(
                            "Waiting to re-transcribe. It last tried \(lastAttempt.formatted(.relative(presentation: .named))), and tries again when you open Parley or bring it back to the front."
                        )
                    } else {
                        Text(
                            "Waiting to re-transcribe. Nothing is running it yet — it starts when you open Parley or bring it back to the front."
                        )
                    }
                    Button("Start now") { Task { await drainNow() } }
                        .font(.parley.footnote.weight(.semibold))
                        .accessibilityLabel("Start re-transcribing now")
                }
                .font(.parley.footnote)
                .foregroundStyle(Color(.secondaryLabel))
                .fixedSize(horizontal: false, vertical: true)
            }
        case .none:
            // Nothing is queued, so there is nothing to report but a refusal —
            // a download that failed, or a budget that is spent — and that has
            // to stay on screen, because it is the only account of a tap that
            // did not produce a re-transcription.
            if reTranscribeError != nil {
                statusPanel { failureLine }
                    .accessibilityElement(children: .combine)
            }
        }
    }

    /// The last attempt's complaint, in the one colour this screen uses for
    /// them. `verbatim` because the message is already localized — it comes
    /// from an `Error` or from `failureMessage`.
    @ViewBuilder
    private var failureLine: some View {
        if let reTranscribeError {
            Text(verbatim: reTranscribeError)
                .font(.parley.footnote)
                .foregroundStyle(Theme.destructive)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The shape all three of those share: a left-aligned block above the
    /// header.
    ///
    /// Layout only, and no `accessibilityElement(children: .combine)` here on
    /// purpose. Combining is right for the branches that are pure prose, and
    /// wrong for the queued one, where a button folded into a paragraph is a
    /// button VoiceOver has to be talked into finding.
    private func statusPanel<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func load() async {
        defer { handleIntent() }
        // The sample is read from the bundle, never the cloud — see
        // `SampleRecordingStore`.
        if isSample {
            if let sample = SampleRecordingStore.shared.meta(for: summary.id) {
                meta = sample
                chooseTab(sample)
            } else {
                error = String(localized: "The sample recording is no longer in the library.")
            }
            return
        }
        #if DEBUG
            if ScreenshotDemo.servesFixtures {
                let demo = ScreenshotDemo.meta(for: summary.id)
                meta = demo
                chooseTab(demo)
                if let ms = ScreenshotDemo.shared.jumpOnOpen {
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(1200))
                        jump(to: ms)
                    }
                }
                return
            }
        #endif
        // Before the fetch, not after: this is local state, and a fetch that
        // fails still has to stop claiming a re-transcription is running.
        refreshReTranscribeState()
        do {
            let loaded =
                orgId == nil
                ? try await app.cloud.recordingMeta(id: summary.id)
                : try await app.cloud.orgRecordingMeta(orgId: orgId!, id: summary.id)
            meta = loaded
            // The meta's title is the recording's name — the desktop treats it
            // as the truth, and a rename lands there first. The row this screen
            // was opened with can lag it, so the meta wins, and the Library's
            // row is brought along with it.
            if !loaded.title.isEmpty, loaded.title != displayTitle {
                displayTitle = loaded.title
                onTitleChange?(loaded.title)
            }
            chooseTab(loaded)
            evaluateFeedbackPrompts(loaded)
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// The tab the recording opens on — once. See `tab`.
    private func chooseTab(_ meta: RecordingMeta) {
        // Every load, not only the first: a reload can bring a suggestion the
        // desktop has just left on the recording.
        Task { @MainActor in presentSuggestion() }
        guard !tabChosen else { return }
        tabChosen = true
        tab = Self.rememberedTabs[summary.id] ?? (meta.hasAnalysis ? .summary : .replay)
        #if DEBUG
            if let forced = ScreenshotDemo.shared.forcedTab { tab = forced }
        #endif
    }

    /// Act on what the checklist opened this screen for, once, after the
    /// transcript is up. The pause lets the push finish: a sheet presented
    /// mid-transition is dropped by UIKit without a word.
    private func handleIntent() {
        guard !intentHandled, meta != nil, intent != .read else { return }
        intentHandled = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(600))
            switch intent {
            case .share where !readable.isEmpty: sharingToAI = true
            case .file where orgId == nil: choosingFolder = true
            default: break
            }
        }
    }

    // MARK: filing

    private func loadFolders() async {
        guard app.signedIn else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures {
                folders = orgId == nil ? ScreenshotDemo.folders : ScreenshotDemo.orgFolders
                return
            }
        #endif
        if let orgId {
            folders = (try? await app.cloud.orgFolders(orgId: orgId)) ?? []
        } else {
            folders = ((try? await app.cloud.listFolders()) ?? []).filter { $0.orgId == nil }
        }
    }

    /// The organization this recording belongs to, by name.
    private var orgName: String? {
        orgId.map { id in app.orgs.first { $0.id == id }?.name ?? String(localized: "Organization") }
    }

    /// Where the recording is filed, and the folder the pass suggests for it.
    /// See `FilingRow`. An org recording with no folders to move between gets
    /// no 「變更」: its endpoint can only move it within its organization.
    private var filingRow: some View {
        FilingRow(
            model: filing,
            folderName: currentFolderName,
            orgName: orgName,
            movable: orgId == nil || !folders.isEmpty,
            offers: orgId == nil,
            highlighted: rowHighlighted,
            openPicker: { choosingFolder = true },
            file: { folder in Task { await filing.file(into: folder, app: app) } },
            dismiss: { filing.dismiss(app: app) })
    }

    /// The same picker the Library uses. A personal recording can also move to
    /// an organization's folder; an org recording only moves within its own
    /// organization, the one place its endpoint reaches.
    private var folderPicker: some View {
        let group: FolderGroup =
            orgId.map { FolderGroup(orgId: $0, name: orgName ?? "", folders: folders) }
            ?? .personal(folders)
        let orgGroups: (() async -> [FolderGroup])? =
            orgId == nil && !isSample && !app.orgs.isEmpty
            ? { await FolderGroup.organizations(app: app) } : nil
        return FolderPickerSheet(
            groups: [group],
            loadMoreGroups: orgGroups,
            current: .current(orgId: orgId, folderId: liveFolderId),
            canCreate: orgId == nil,
            onConfirm: { destination, label in try await file(to: destination, label: label) })
    }

    /// The picker's confirm. Throws back to the sheet, which stays up with the
    /// error. A suggestion still on offer is spent once the recording is filed
    /// any other way, and is retired with it.
    private func file(to destination: FolderDestination, label: String) async throws {
        try await move(to: destination, label: label)
        if currentFolderId != nil || leaveAfterMove { filing.retireAfterFiling(app: app) }
    }

    private func move(to destination: FolderDestination, label: String) async throws {
        if case .newFolder(let name) = destination {
            // The folder is created in the cloud: it is a real folder, the
            // user named it.
            let folder = try await app.cloud.createFolder(name: name)
            folders.append(folder)
            try await moveToFolder(folder.id)
        } else if destination.orgId == orgId {
            try await moveToFolder(destination.folderId)
        } else if let target = destination.orgId {
            // A personal recording into an organization is a move: share it
            // into the folder, then delete the personal original, in that
            // order, so a failure part-way leaves the original intact. The
            // recording is then no longer in the library this screen was
            // opened from, so the screen goes back to it.
            do {
                try await app.cloud.shareRecording(
                    id: summary.id, orgId: target, folderId: destination.folderId)
            } catch let e as CloudError where e.status == 403 {
                throw FilingError(
                    message: String(localized: "You don't have permission to share to “\(label)”"))
            }
            GettingStartedStore.shared.mark(.filed)
            do {
                try await app.cloud.deleteRecording(id: summary.id)
            } catch {
                throw FilingError(
                    message: String(
                        localized: "Copied to “\(label)”, but the original couldn't be removed from Personal: \(error.localizedDescription)"))
            }
            TranscriptHealthCache.forget(summary.id)
            app.noteLibraryChanged()
            leaveAfterMove = true
        }
    }

    /// File the recording, or take it back to the top level of its scope.
    ///
    /// A personal recording is a meta re-push, the same full upsert the
    /// Library's context menu does; an org recording is the org PATCH. The
    /// sample is filed locally and never pushed — see `SampleRecordingStore`.
    private func moveToFolder(_ folderId: String?) async throws {
        guard folderId != currentFolderId else { return }
        if isSample {
            SampleRecordingStore.shared.setFolder(folderId)
        } else if let orgId {
            try await app.cloud.moveOrgRecordingToFolder(
                orgId: orgId, id: summary.id, folderId: folderId)
        } else {
            // `summary` is the row this screen was opened with, and the
            // recording may have been renamed since (the filing card on
            // this very screen, or the Mac). Pushing it would put the old
            // title back in the library while the meta kept the new one,
            // so the summary is rebuilt from the meta just read.
            var fresh = try await app.cloud.recordingMeta(id: summary.id)
            fresh.folderId = folderId
            try await app.cloud.pushRecording(
                id: summary.id,
                summary: CloudRecordingSummary(projecting: fresh, fallback: summary),
                meta: fresh)
            if !fresh.title.isEmpty, fresh.title != displayTitle {
                displayTitle = fresh.title
                onTitleChange?(fresh.title)
            }
        }
        currentFolderId = folderId
        meta?.folderId = folderId
        onFolderChange?(folderId)
        if let folderId, let name = folders.first(where: { $0.id == folderId })?.name {
            lastFiling = (name, false)
        }
        if folderId != nil { GettingStartedStore.shared.mark(.filed) }
    }

    /// The folder the recording is in, as the picker should mark it: an id
    /// that is not in the live folder list is the desktop's orphan, and
    /// renders as Unfiled everywhere else in the app.
    private var liveFolderId: String? {
        guard let currentFolderId, folders.contains(where: { $0.id == currentFolderId })
        else { return nil }
        return currentFolderId
    }

    // MARK: renaming and deleting

    /// The header's rename: the meta's title (or the sample's local one),
    /// through the one write that also retires the filing suggestion's title
    /// and the 「自動命名」 tag — see `FilingSuggestionModel.rename`.
    private func rename(_ title: String) async throws {
        try await FilingSuggestionModel.rename(
            id: summary.id, to: title, isSample: isSample, cloud: app.cloud)
        displayTitle = title
        meta?.title = title
        onTitleChange?(title)
        app.noteLibraryChanged()
    }

    /// Delete the recording everywhere, then go back to the Library — or, for
    /// the sample, take it out of the Library, which is all its delete has
    /// ever meant.
    private func deleteRecording() async {
        if isSample {
            SampleRecordingStore.shared.remove()
            app.noteLibraryChanged()
            dismissScreen()
            return
        }
        do {
            try await app.cloud.deleteRecording(id: summary.id)
            TranscriptHealthCache.forget(summary.id)
            app.noteLibraryChanged()
            dismissScreen()
        } catch let e as CloudError where e.status == 403 {
            deleteError = String(
                localized: "Only the uploader or an admin can delete this recording")
        } catch {
            deleteError = String(localized: "Delete failed: \(error.localizedDescription)")
        }
    }

    // MARK: feedback

    /// The recording's length, as the transcript prompts measure it: whichever
    /// of the meta and the library row knows it to be longer. A re-transcribed
    /// recording's meta is reconciled to the job's length; a row can lag.
    private func recordingDurationMs(_ meta: RecordingMeta) -> Double {
        max(meta.durationMs, summary.durationMs)
    }

    /// Decide, once per visit, whether to ask about this recording's
    /// transcript — and remember what it looked like for the Library's
    /// `delete_failed` offer, which only has the row to go on.
    ///
    /// Not while a re-transcription is queued or running: the transcript on
    /// screen is about to be replaced, and a report about it would describe
    /// something that is already being fixed.
    private func evaluateFeedbackPrompts(_ meta: RecordingMeta) {
        let duration = recordingDurationMs(meta)
        TranscriptHealthCache.note(id: summary.id, durationMs: duration, segments: meta.segments)
        guard !feedbackEvaluated, !isSample else { return }
        feedbackEvaluated = true
        guard backfill == .none else { return }
        let center = FeedbackCenter.shared
        if FeedbackConditions.isEmptyTranscript(durationMs: duration, segments: meta.segments) {
            offersEmptyReport = center.mayOffer(.emptyTranscript, recordingId: summary.id)
        } else if FeedbackConditions.truncatedAt(durationMs: duration, segments: meta.segments)
            != nil
        {
            offersTruncatedReport = center.mayOffer(.truncatedTranscript, recordingId: summary.id)
        }
    }

    /// Re-transcribe, offered next to a report — the same confirmation the menu
    /// item leads to, and only where the menu item would be enabled.
    private var reTranscribeOffer: (() -> Void)? {
        guard orgId == nil, !isSample, canReTranscribe else { return nil }
        return { confirmingReTranscribe = true }
    }

    @ViewBuilder
    private func emptyTranscript(_ meta: RecordingMeta) -> some View {
        let duration = recordingDurationMs(meta)
        if FeedbackConditions.isEmptyTranscript(durationMs: duration, segments: meta.segments),
            !isSample
        {
            EmptyTranscriptState(
                recordingId: summary.id,
                durationMs: duration,
                offersReport: offersEmptyReport && backfill == .none,
                reTranscribe: backfill == .none ? reTranscribeOffer : nil,
                send: { sendFeedback(.emptyTranscript, meta: meta) })
        } else {
            Text("This recording has no transcript.")
                .font(.parley.subheadline)
                .foregroundStyle(Color(.secondaryLabel))
        }
    }

    /// 「逐字稿只到 {mm:ss}，後面沒有轉出來。」 — shown while the transcript on
    /// screen still stops short, and gone the moment a re-transcription fixes
    /// it.
    @ViewBuilder
    private func truncatedStrip(_ meta: RecordingMeta) -> some View {
        if offersTruncatedReport, backfill == .none,
            let stopsAt = FeedbackConditions.truncatedAt(
                durationMs: recordingDurationMs(meta), segments: meta.segments)
        {
            FeedbackPromptCard(
                trigger: .truncatedTranscript,
                recordingId: summary.id,
                text: Text(
                    "The transcript stops at \(FeedbackConditions.clock(stopsAt)). The rest wasn't transcribed."
                ),
                secondary: reTranscribeOffer.map { action in ("Re-transcribe", action) },
                send: {
                    offersTruncatedReport = false
                    sendFeedback(.truncatedTranscript, meta: meta)
                },
                close: { withAnimation { offersTruncatedReport = false } })
            .padding(.horizontal, 20)
            .padding(.vertical, 6)
        }
    }

    /// One tap, one report: the recording by id and by numbers — never its
    /// words.
    private func sendFeedback(_ trigger: FeedbackTrigger, meta: RecordingMeta, tags: [String]? = nil) {
        let context = FeedbackDiagnostics.Context(
            recordingId: summary.id,
            recordingDurationMs: Int(recordingDurationMs(meta)),
            transcriptSegments: FeedbackConditions.transcriptSegmentCount(meta.segments),
            lastSegmentEndMs: Int(FeedbackConditions.lastSegmentEndMs(meta.segments)))
        Task {
            await FeedbackCenter.shared.send(
                trigger, recordingId: summary.id, context: context, tags: tags)
        }
    }

    static func duration(_ ms: Double) -> String {
        let s = Int(ms / 1000)
        if s >= 3600 { return String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) }
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}


/// lucide's `plug` icon (ISC licence): two prongs, the body, the cord.
private struct LucidePlug: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: 9, y: 2)); p.addLine(to: CGPoint(x: 9, y: 8))
        p.move(to: CGPoint(x: 15, y: 2)); p.addLine(to: CGPoint(x: 15, y: 8))
        p.move(to: CGPoint(x: 12, y: 17)); p.addLine(to: CGPoint(x: 12, y: 22))
        // M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z
        p.move(to: CGPoint(x: 12, y: 8))
        p.addArc(tangent1End: CGPoint(x: 18, y: 8), tangent2End: CGPoint(x: 18, y: 17), radius: 1)
        p.addArc(tangent1End: CGPoint(x: 18, y: 17), tangent2End: CGPoint(x: 6, y: 17), radius: 4)
        p.addArc(tangent1End: CGPoint(x: 6, y: 17), tangent2End: CGPoint(x: 6, y: 8), radius: 4)
        p.addArc(tangent1End: CGPoint(x: 6, y: 8), tangent2End: CGPoint(x: 18, y: 8), radius: 1)
        p.closeSubpath()
        let scale = min(rect.width, rect.height) / 24
        return p.applying(
            CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: scale, y: scale))
    }
}
