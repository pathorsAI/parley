import ParleyKit
import SwiftUI
import UniformTypeIdentifiers
import os

/// Library — phone mirror of the desktop History window: personal + org
/// scopes, one-level folders, and the same move semantics:
/// - share to org  = server-side COPY (original untouched)
/// - move to org   = share, then delete the personal original (that order —
///                   a mid-way failure must leave the original intact)
/// - personal folder move = meta re-push (POST full upsert)
/// - org folder move      = dedicated PATCH …/folder
struct LibraryView: View {
    @EnvironmentObject private var app: AppState
    /// Shared with the recording screen, so a download started from a row is the
    /// same download the detail toolbar is showing.
    @EnvironmentObject private var downloads: AudioDownloadModel
    /// Settings sends the user here to see the getting-started list it just
    /// brought back; see `takeChecklistRequest`.
    @EnvironmentObject private var router: TabRouter

    /// nil = personal scope; else an org id.
    @State private var scope: String?
    /// nil = every folder; `Self.unfiledPage` = the personal root; else a folder
    /// id. Written by a chip tap and by the folder swipe, which move through
    /// `folderPages` in order.
    @State private var folderFilter: String?
    /// Where the rows and the chip strip are, for `folderSwipe` to tell a
    /// row's swipe from the page's.
    @State private var swipeGeometry = SwipeGeometry()
    @State private var recordings: [CloudRecordingSummary] = []
    @State private var folders: [CloudFolder] = []
    /// Each folder's colour mark, read by the cards and the chips.
    private let folderColors = FolderColorStore.shared
    /// 資料夾's 查看全部 lays the folders out as rows instead of cards.
    @AppStorage("ParleyFoldersAsList") private var foldersAsList = false
    /// The account's meeting drafts, read-only (#772). Personal: the cloud
    /// keeps drafts per account, not per organization, so an org's scope
    /// shows none. Empty when they could not be loaded — a draft list that
    /// failed is not worth an error over the library.
    @State private var drafts: [CloudMeetingDraft] = []
    @State private var loading = false
    @State private var error: String?
    /// Bumped by every `load()`; only the newest one writes what it fetched,
    /// so an older load finishing late can't put stale rows or a stale error
    /// back on screen.
    @State private var loadGeneration = 0
    @State private var busyId: String?
    @State private var search = ""
    /// One importer for the whole screen, so every door — the toolbar button
    /// and the empty state — drives the same single in-flight import.
    @StateObject private var importer = RecordingImporter()
    @State private var importing = false
    /// A picked file long enough to need splitting, while the library asks
    /// whether to go ahead.
    @State private var confirmingSplit: RecordingImporter.Picked?
    /// What the last finished import landed, shown above the list until the
    /// user moves on. Failures go to `error` instead, with everything else.
    @State private var notice: String?
    /// The getting-started checklist above the list, and the sample recording
    /// it can put in it. Both are local to this phone.
    @ObservedObject private var gettingStarted = GettingStartedStore.shared
    @ObservedObject private var sample = SampleRecordingStore.shared
    /// Whether the personal library has loaded at least once. The checklist
    /// waits for it, so it never flashes up over a library still on its way
    /// from the cloud — and so the existing-user check has run first.
    @State private var personalLoaded = false
    /// What is pushed on the Library's stack: the full list (from See all or a
    /// folder card), and the recording a row or the checklist opened, and what
    /// for. A path rather than destination-closure links, so the stack can be
    /// popped from here — the checklist request has to land on the overview,
    /// not on whatever recording was left open.
    @State private var path: [LibraryRoute] = []
    /// The last `TabRouter.checklistRequest` acted on.
    @State private var handledChecklistRequest = 0
    /// The last `TabRouter.endedMeetingRequest` acted on.
    @State private var handledEndedMeetingRequest = 0
    /// "Walk through the sample" was tapped and its 1.5 s "Transcribing…" is up.
    @State private var walkingThrough = false
    /// The recording the folder picker is moving, while it is up.
    @State private var moving: CloudRecordingSummary?
    /// The recording whose delete is waiting on the confirmation dialog. A cloud
    /// delete takes the transcript and summary with it on every device, and
    /// there is no trash to fish it out of, so neither the swipe nor the
    /// context menu deletes on the first gesture.
    @State private var confirmingDelete: CloudRecordingSummary?
    /// "Move to organization", waiting on its dialog. The same confirmation for
    /// the same reason: the move ends in deleting the personal original.
    @State private var confirmingOrgMove: PendingOrgMove?
    /// The chip row's "+" or a chip's Rename, while its name alert is up.
    @State private var namingFolder: FolderNaming?
    /// The alert's text field. State of its own rather than part of
    /// `namingFolder`: the alert binds to it while it is up.
    @State private var folderNameDraft = ""
    /// The rename alert's second field: the user's note on what goes in a
    /// personal folder, which the filing pass reads when it picks a home.
    @State private var folderNoteDraft = ""
    /// A chip's Delete, waiting on its dialog. Deleting a folder deletes no
    /// recording, but it does empty a place someone filed things into, and on an
    /// org that is everyone's place — so it asks first, like a recording does.
    @State private var confirmingFolderDelete: CloudFolder?
    /// Meetings (the cloud library, everything below) or Voice typing (what was
    /// dictated on this phone, `DictationHistoryList`).
    @State private var section: LibrarySection = .meetings
    /// The list of recordings still on this phone, opened from the
    /// "not uploaded" row.
    @State private var showingUploadQueue = false
    #if DEBUG
        @ObservedObject private var demo = ScreenshotDemo.shared
    #endif

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                TabPageHeader(title: "Library") {
                    if section == .meetings { libraryActions }
                }
                PageSearchField(
                    text: $search,
                    prompt: section == .meetings
                        ? Text("Search titles and snippets") : Text("Search voice typing"))
                    .padding(.horizontal, 20)
                    .padding(.bottom, 6)
                sectionPicker
                switch section {
                case .meetings:
                    Group {
                        if !app.signedIn {
                            unavailable
                        } else if !search.isEmpty && !showsFullList {
                            // Searching from the overview searches the whole
                            // library, the way the Library always has.
                            list(chips: true)
                        } else {
                            overview
                        }
                    }
                    // Here rather than on the stack: pulling the voice-typing
                    // list must not reload the cloud library behind it.
                    .refreshable { await Task { await load() }.value }
                case .voiceTyping:
                    // Local to this phone, so it needs no account and no
                    // network — it is drawn signed out and offline too.
                    DictationHistoryList(search: search)
                }
            }
            // The overview's light bars reach the top edge of the window, behind
            // the large title, the search field and the tabs, as the desktop's
            // run from the top of its page. Only on the overview: the voice
            // typing list and a search's results are plain pages.
            .background {
                ZStack(alignment: .top) {
                    Theme.background
                    if showsBackdrop { OverviewBackdrop().transition(.opacity) }
                }
                .ignoresSafeArea()
                .animation(.easeInOut(duration: 0.25), value: showsBackdrop)
            }
            // Settings' "Show the getting-started list again" lands on the
            // checklist, which lives in Meetings; the overview then takes the
            // request on appearing (`takeChecklistRequest`).
            .onChange(of: router.checklistRequest) { _, _ in section = .meetings }
            // A tap on the Library tab: back to the overview, like home.
            .onChange(of: router.libraryRootRequest) { _, _ in path = [] }
            // The title, actions and search are the page's own (`TabPageHeader`,
            // as on every tab); the title stays for VoiceOver and the back
            // button of pages pushed from here, which bring their bar back.
            .navigationTitle("Library")
            .toolbar(.hidden, for: .navigationBar)
            // `.audio` is the whole family — mp3, m4a, wav, aac, caf and the
            // rest — which is what the desktop's extension list adds up to.
            // Single selection: a transcription run takes one file, the same
            // arbitration the desktop settled on.
            .fileImporter(
                isPresented: $importing,
                allowedContentTypes: [.audio],
                allowsMultipleSelection: false
            ) { result in
                Task { await runImport(result) }
            }
            .navigationDestination(for: LibraryRoute.self) { route in
                switch route {
                case .recording(let target):
                    if let rec = allRecordings.first(where: { $0.id == target.id }) {
                        RecordingDetailView(
                            summary: rec, orgId: target.orgId, intent: target.intent,
                            isLapRecording: target.guided
                                || isLapRecording(rec, orgId: target.orgId),
                            endedMeeting: target.endedMeeting
                                ? router.endedMeeting.flatMap { $0.id == rec.id ? $0 : nil } : nil,
                            onFolderChange: folderChanged(rec.id),
                            onTitleChange: titleChanged(rec.id))
                    }
                case .recordings(let folder):
                    fullList(inFolder: folder != nil)
                case .drafts:
                    allDrafts
                case .folders:
                    allFolders
                case .draft(let id):
                    if let draft = drafts.first(where: { $0.id == id }) {
                        MeetingDraftDetailView(
                            draft: draft, folder: personalFolderName(draft.meetingFolderId),
                            onStart: { startMeeting(from: draft) })
                    }
                }
            }
            .task(id: "\(scope ?? "personal")-\(app.signedIn)") { await load() }
            #if DEBUG
                .task { await runDemoImport() }
            #endif
            // A recording renamed or filed from another tab (the record
            // screen's filing card): reload, so the row shows the new name.
            .onChange(of: app.libraryRevision) { _, _ in Task { await load() } }
            // Leaving the full list leaves its search and its folder behind:
            // the overview is not filtered by either.
            .onChange(of: path) { old, new in
                if old.contains(where: \.isFullList) && !new.contains(where: \.isFullList) {
                    search = ""
                    folderFilter = nil
                }
            }
            // `parley://demo/transcript` pushes the demo recording, so the
            // transcript frame is captured through the real navigation stack
            // (back chevron and all) rather than as a detached view.
            #if DEBUG
                .navigationDestination(isPresented: $demo.showTranscript) {
                    RecordingDetailView(summary: ScreenshotDemo.pushed, orgId: nil)
                }
                .navigationDestination(isPresented: $demo.showSample) {
                    if let summary = sample.summary {
                        RecordingDetailView(summary: summary, orgId: nil, isLapRecording: true)
                    }
                }
                // `-ParleyDemoRoute voicehistory` lands on the Voice typing list.
                .onChange(of: demo.showVoiceTyping, initial: true) { _, show in
                    if show { section = .voiceTyping }
                }
                // `-ParleyDemoRoute library-all` lands on the full list.
                .onChange(of: demo.showAllRecordings, initial: true) { _, show in
                    if show && !showsFullList { openFullList(nil) }
                }
                // `-ParleyDemoRoute library-org` switches to the demo org.
                .onChange(of: demo.showOrg, initial: true) { _, show in
                    if show { scope = ScreenshotDemo.orgs.first?.id }
                }
                // `-ParleyDemoRoute draft` (or `draft-short`) opens a demo draft's page.
                .onChange(of: demo.showDraft, initial: true) { _, show in
                    guard show, let first = ScreenshotDemo.drafts.first(where: { $0.id == demo.draftID })
                    else { return }
                    drafts = ScreenshotDemo.drafts
                    folders = ScreenshotDemo.folders
                    if !path.contains(.draft(first.id)) { path.append(.draft(first.id)) }
                }
                // `-ParleyDemoRoute library-folder-empty` lands on an empty folder.
                .onChange(of: demo.showFolder, initial: true) { _, folder in
                    if let folder, !showsFullList { openFullList(folder) }
                }
                // `-ParleyDemoRoute library-folders` lands on every folder.
                .onChange(of: demo.showFolders, initial: true) { _, show in
                    if show, !path.contains(.folders) { path.append(.folders) }
                }
            #endif
        }
        // The dialogs and sheets hang off the stack itself rather than its root
        // page, because the rows that raise them live on two pages — the
        // overview and the full list pushed over it — and a presentation
        // attached to a page that has been pushed under another one is not
        // guaranteed to come up.
        .sheet(item: $moving) { rec in folderPicker(for: rec) }
        .sheet(isPresented: $showingUploadQueue) { UploadQueueSheet() }
        // A long import asks before it is cut into parts (#750).
        .modifier(splitConfirmation)
        // Attached once here, not per row: every row's swipe and context
        // menu only sets the state, and this one dialog answers for all of
        // them.
        .confirmationDialog(
            "Delete this recording?",
            isPresented: Binding(
                get: { confirmingDelete != nil },
                set: { if !$0 { confirmingDelete = nil } }),
            titleVisibility: .visible,
            presenting: confirmingDelete
        ) { rec in
            Button("Delete", role: .destructive) { Task { await remove(rec) } }
        } message: { _ in
            Text(
                "The recording, its transcript and its summary are deleted everywhere. This cannot be undone."
            )
        }
        .confirmationDialog(
            confirmingOrgMove.map { Text("Move to \($0.org.name)?") } ?? Text(verbatim: ""),
            isPresented: Binding(
                get: { confirmingOrgMove != nil },
                set: { if !$0 { confirmingOrgMove = nil } }),
            titleVisibility: .visible,
            presenting: confirmingOrgMove
        ) { move in
            Button("Move", role: .destructive) {
                Task { await shareToOrg(move.recording, org: move.org, thenDelete: true) }
            }
        } message: { _ in
            Text("A copy goes to the organization, and the recording leaves your personal library.")
        }
        .alert(
            namingFolder?.title ?? Text(verbatim: ""),
            isPresented: Binding(
                get: { namingFolder != nil },
                set: { if !$0 { namingFolder = nil } }),
            presenting: namingFolder
        ) { naming in
            TextField("Folder name", text: $folderNameDraft)
            if naming.editsNote, scope == nil {
                TextField("What goes in this folder, e.g. watching shows to practice English", text: $folderNoteDraft)
            }
            Button("Cancel", role: .cancel) {}
            Button(naming.confirmLabel) { Task { await commitFolderName(naming) } }
                .disabled(trimmedFolderName.isEmpty)
        }
        .onChange(of: folderNoteDraft) { _, note in
            // The server's cap, in code points like every other limit here.
            let limit = FilingPrompt.maxFolderNoteCharacters
            if note.unicodeScalars.count > limit {
                var clipped = String.UnicodeScalarView()
                clipped.append(contentsOf: note.unicodeScalars.prefix(limit))
                folderNoteDraft = String(clipped)
            }
        }
        .confirmationDialog(
            confirmingFolderDelete.map { Text("Delete “\($0.name)”?") } ?? Text(verbatim: ""),
            isPresented: Binding(
                get: { confirmingFolderDelete != nil },
                set: { if !$0 { confirmingFolderDelete = nil } }),
            titleVisibility: .visible,
            presenting: confirmingFolderDelete
        ) { folder in
            Button("Delete", role: .destructive) { Task { await deleteFolder(folder) } }
        } message: { folder in
            // Says what happens to what is in it, because "delete" next to a
            // folder of recordings reads as deleting them. The count is what this
            // phone has loaded, which is the library the user is looking at.
            let count = recordingCount(in: folder)
            if count == 0 {
                Text("The folder is empty.")
            } else {
                Text("\(count) recordings in it move to Unfiled. No recording is deleted.")
            }
        }
        // On the stack rather than inside it: the root list is covered while a
        // recording is pushed, and this has to run then too. Runs on the
        // Library's first appearance as well as on each change, because the
        // tab may be built by the very switch that carries the request.
        .task(id: router.endedMeetingRequest) { await takeEndedMeetingRequest() }
    }

    /// Meetings / Voice typing, above everything else on the page. Both are
    /// "what I said, kept", and the Library is where someone goes looking for
    /// either, so they share the page as two tabs rather than two places.
    ///
    /// Drawn in the library's own tab language rather than the system's grey
    /// segmented control: a label, blue and semibold when it is the one shown,
    /// over a blue rule that slides to the other label — the folder chips'
    /// underline at a larger size, and the onboarding header's progress line.
    private var sectionPicker: some View {
        LibrarySectionTabs(selection: $section)
            .padding(.horizontal, 20)
            .padding(.top, 2)
            .padding(.bottom, 4)
    }

    /// Whether the light bars are behind the page: the Meetings overview,
    /// signed in, not searching.
    private var showsBackdrop: Bool {
        section == .meetings && app.signedIn && search.isEmpty
    }

    /// The library is the account's cloud recordings, so it needs a confirmed
    /// session — not just a stored token. Holding a token but failing `me()`
    /// means offline, which is a different message from being signed out.
    private var unavailable: some View {
        let title: String =
            app.hasAccount
            ? String(localized: "Can't reach the cloud right now")
            : String(localized: "Not signed in")
        let detail: String =
            app.hasAccount
            ? String(localized: "Your recordings load automatically once the network is back.")
            : String(localized: "Sign in under Settings → Account and your cloud recordings show up here.")
        return ContentUnavailableView(
            title, systemImage: "icloud.slash", description: Text(detail))
    }

    // MARK: overview (desktop 總覽, phone-sized)

    /// How many recordings 最近錄音 shows before See all takes over — the
    /// desktop's number. Four is a shortcut, not a browser.
    private static let recentCount = 4

    /// What Meetings opens on: the desktop's 總覽 — the light bars behind the
    /// top of the page, the getting-started list, the meeting drafts (personal
    /// scope only, read-only), the folders as cards in one sideways row, and
    /// the four newest recordings. Everything else in the library is
    /// one tap away on the full list (`fullList`), pushed by See all or a
    /// folder card, which is the list this tab used to open on, unchanged.
    ///
    /// Both follow the scope menu: switching to an organization re-targets the
    /// folders and the recent rows to its library.
    private var overview: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 28) {
                    overviewStatus
                    if showsChecklist {
                        GettingStartedList(
                            state: gettingStarted.state,
                            action: checklistAction,
                            transcribing: walkingThrough,
                            walkThrough: walkThroughSample,
                            continueLap: continueLap,
                            dismiss: { withAnimation { gettingStarted.dismiss() } })
                            .padding(.horizontal, 20)
                            .id(Self.checklistID)
                    }
                    // 即將開始的會議 → 資料夾 → 會議草稿 → 最近錄音.
                    if scope == nil, hasDrafts(.startingSoon) {
                        draftSection(.startingSoon)
                            .padding(.horizontal, 20)
                    }
                    foldersSection
                    if scope == nil, hasDrafts(.later) {
                        draftSection(.later, limit: Self.recentCount) {
                            path.append(.drafts)
                        }
                            .padding(.horizontal, 20)
                    }
                    recentSection
                        .padding(.horizontal, 20)
                }
                .padding(.top, 16)
                .padding(.bottom, 32)
            }
            .onAppear { takeChecklistRequest(proxy) }
            .onChange(of: router.checklistRequest) { _, _ in takeChecklistRequest(proxy) }
        }
    }

    /// What the full list says above its rows, said on the overview too so it
    /// is not missed: recordings still on the phone, an import in flight or
    /// just landed, and the last failure.
    @ViewBuilder
    private var overviewStatus: some View {
        let queue = scope == nil && app.pendingUploadCount > 0
        let importShown = importer.isRunning || notice != nil
        if queue || importShown || error != nil {
            VStack(alignment: .leading, spacing: 10) {
                if queue {
                    UploadQueueRow(pending: app.pendingUploadCount, parked: app.parkedUploads) {
                        showingUploadQueue = true
                    }
                }
                if importShown { importStatus }
                if let error {
                    Text(error)
                        .font(.parley.caption)
                        .foregroundStyle(Theme.destructive)
                }
            }
            .padding(.horizontal, 20)
        }
    }

    /// 即將開始的會議 (above the folders) or 會議草稿 (under them): the
    /// meetings the desktop prepared, each opening a read-only page. Nothing
    /// at all when the part has no drafts.
    /// 會議草稿 shows as many rows as 最近錄音 (`recentCount`); the rest are a
    /// 查看全部 away.
    private func draftSection(
        _ part: OverviewDraftSections<NavigationLinkRow>.Part, limit: Int? = nil,
        seeAll: (() -> Void)? = nil, showsHeading: Bool = true
    ) -> some View {
        OverviewDraftSections(
            drafts: shownDrafts, part: part, limit: limit, seeAll: seeAll,
            showsHeading: showsHeading, folderName: personalFolderName
        ) { draft, row in
            // 開始 on the row only where the meeting is about to happen; a
            // later draft is started from its page.
            NavigationLinkRow(
                id: draft.id, row: row,
                onStart: part == .startingSoon ? { startMeeting(from: draft) } : nil)
        }
    }

    /// The drafts the overview lists: all of them but those a meeting was
    /// started from on this phone, which the phone hides because it cannot
    /// delete them (`TabRouter.startedDraftIDs`).
    private var shownDrafts: [CloudMeetingDraft] {
        drafts.filter { !router.startedDraftIDs.contains($0.id) }
    }

    /// A draft's 開始: the desktop's `startDraft`. The draft's title, folder
    /// and context go to the Record tab, which starts the meeting — or, with
    /// one already going, only comes up (`LiveView.takeDraftStart`). The
    /// folder carries over only when it is one of the personal folders, as
    /// the record screen's picker would have offered it.
    private func startMeeting(from draft: CloudMeetingDraft) {
        let folder = draft.meetingFolderId.flatMap { id in
            folders.first { $0.id == id && $0.orgId == nil }
        }
        let chosen = folder.flatMap { f in
            SaveDestination(.folder(id: f.id, orgId: nil)).map {
                MeetingRecorder.ChosenFolder(destination: $0, label: f.name)
            }
        }
        // Off the draft's page, so coming back to the Library does not land
        // on the page of a draft that is now hidden.
        path.removeAll { $0 == .draft(draft.id) }
        router.startDraft(
            DraftStart(
                draftId: draft.id,
                title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines),
                folder: scope == nil ? chosen : nil,
                context: draft.meetingContext,
                draft: draft,
                folderName: personalFolderName(draft.meetingFolderId)))
    }

    /// 會議草稿's 查看全部: every draft that is not starting soon, soonest first.
    private var allDrafts: some View {
        ScrollView {
            draftSection(.later, showsHeading: false)
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 32)
        }
        .navigationTitle(Text("Meeting drafts"))
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Whether a draft section has anything, so an empty one leaves no gap.
    /// Read when the overview renders; the section itself re-splits every
    /// 30 s, so a draft crossing into the hour moves at the next render.
    private func hasDrafts(_ part: OverviewDraftSections<NavigationLinkRow>.Part) -> Bool {
        let split = MeetingDraftSchedule.split(shownDrafts, now: Date().timeIntervalSince1970 * 1000)
        return part == .startingSoon ? !split.startingSoon.isEmpty : !split.later.isEmpty
    }

    /// A personal folder's name, for a draft's folder. The overview's folders
    /// are the personal ones whenever drafts are shown.
    private func personalFolderName(_ id: String?) -> String? {
        guard scope == nil, let id else { return nil }
        return folders.first { $0.id == id }?.name
    }

    /// 資料夾: a "new folder" card, then a card per folder in the scope, in one
    /// row that scrolls sideways and runs to both edges of the screen.
    private var foldersSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            // A folder is made from the heading, not from a card in the row:
            // the row is for the folders there are. The "+" sits on the title
            // it adds to; the trailing end is left to 查看全部, the way on, as
            // on 會議草稿.
            HStack(spacing: 6) {
                Text("Folders")
                    .font(.parley.caption.weight(.semibold))
                    .foregroundStyle(Color(.secondaryLabel))
                    .accessibilityAddTraits(.isHeader)
                Button {
                    folderNameDraft = ""
                    namingFolder = .create
                } label: {
                    Image(systemName: "plus")
                        .font(.parley.caption.weight(.semibold))
                        .foregroundStyle(Theme.primary)
                        // The platform's 44pt target without making the
                        // heading taller for it.
                        .contentShape(Rectangle().inset(by: -14))
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(Text("Add folder"))
                Spacer(minLength: 8)
                // The row shows a few cards at a time; every folder is a
                // page of its own, as every draft is.
                if !folders.isEmpty {
                    Button {
                        path.append(.folders)
                    } label: {
                        HStack(spacing: 3) {
                            Text("See all")
                            Image(systemName: "arrow.right").imageScale(.small)
                        }
                        .font(.parley.caption)
                    }
                    .buttonStyle(.borderless)
                }
            }
            .frame(minHeight: 24)
            .padding(.horizontal, 20)
            ScrollView(.horizontal, showsIndicators: false) {
                // The cards' 16pt gaps are their own 8pt margins: the margin is
                // inside the long-press preview, so the lifted card has room for
                // the papers rising out of the top and the name at the bottom
                // instead of being cut at the card's own edges.
                HStack(spacing: 0) {
                    ForEach(folders) { folderCard($0) }
                }
                .padding(.horizontal, 20 - Self.folderCardMargin)
                .padding(.vertical, 4 - Self.folderCardMargin)
            }
            // A long-press lifts the card with a shadow that grows past the
            // row; unclipped, it spreads over the page instead of being cut
            // off flat at the row's top and bottom. The row already runs to
            // both screen edges, so nothing shows sideways that didn't before.
            .scrollClipDisabled()
        }
    }

    private static let folderCardMargin: CGFloat = 8

    /// A folder's card, on the overview's row and on the all-folders page:
    /// opens the folder, long-press for rename, colour and delete.
    private func folderCard(_ f: CloudFolder) -> some View {
        FolderCard(
            name: f.name, count: recordingCount(in: f),
            color: folderColors.color(for: f.id)
        ) {
            openFullList(f.id)
        }
        .padding(Self.folderCardMargin)
        .contentShape(
            .contextMenuPreview,
            RoundedRectangle(cornerRadius: 16, style: .continuous))
        // The chips' long-press, on the card.
        .contextMenu {
            Button("Rename", systemImage: "pencil") { requestRename(f) }
            FolderColorMenu(folderId: f.id)
            FolderDeleteMenuButton { confirmingFolderDelete = f }
        }
    }

    /// 資料夾's 查看全部: every folder in the scope, as the overview's cards in
    /// a grid or as hairline-split rows (the toolbar switches, remembered), with
    /// the same long-press either way, and a "+" for a new one.
    private var allFolders: some View {
        ScrollView {
            // A create or rename that failed says so here too, not only on the
            // pages under this one.
            if let error {
                Text(error)
                    .font(.parley.caption)
                    .foregroundStyle(Theme.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
            }
            if foldersAsList {
                folderRows
            } else {
                folderGrid
            }
        }
        .background(Theme.background)
        .navigationTitle(Text("Folders"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) { foldersAsList.toggle() }
                } label: {
                    // Shows the layout a tap switches to.
                    Label(
                        foldersAsList ? "Show as icons" : "Show as list",
                        systemImage: foldersAsList ? "square.grid.2x2" : "list.bullet")
                }
                Button("Add folder", systemImage: "plus") {
                    folderNameDraft = ""
                    namingFolder = .create
                }
            }
        }
    }

    private var folderGrid: some View {
        LazyVGrid(
            columns: [
                GridItem(
                    .adaptive(minimum: FolderCardMetrics.shown.width + 2 * Self.folderCardMargin),
                    spacing: 0)
            ],
            spacing: 8
        ) {
            ForEach(folders) { folderCard($0) }
        }
        .padding(.horizontal, 20 - Self.folderCardMargin)
        .padding(.top, 8)
        .padding(.bottom, 32)
    }

    /// The list layout: a folder glyph (in the folder's colour, when it has
    /// one), the name, the count, a chevron — one row per folder.
    private var folderRows: some View {
        HairlineList(items: folders) { f in
            Button {
                openFullList(f.id)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "folder.fill")
                        .font(.parley.body)
                        .foregroundStyle(folderColors.color(for: f.id)?.dot ?? Color(.tertiaryLabel))
                        .frame(width: 24)
                        .accessibilityHidden(true)
                    Text(verbatim: f.name)
                        .font(.parley.body)
                        .foregroundStyle(Color(.label))
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text("\(recordingCount(in: f)) recordings")
                        .font(.parley.caption)
                        .foregroundStyle(Color(.secondaryLabel))
                    Image(systemName: "chevron.right")
                        .font(.parley.caption.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .accessibilityHidden(true)
                }
                .padding(.vertical, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button("Rename", systemImage: "pencil") { requestRename(f) }
                FolderColorMenu(folderId: f.id)
                FolderDeleteMenuButton { confirmingFolderDelete = f }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .padding(.bottom, 32)
    }

    /// 最近錄音: the newest four in the scope, as hairline-split rows that open
    /// the recording exactly as the full list's rows do, with the same
    /// long-press actions. No swipe actions: this is a shortcut, and deleting
    /// from it would make the four rows shuffle under the finger.
    private var recentSection: some View {
        let recent = Array(filtered(nil).prefix(Self.recentCount))
        return VStack(alignment: .leading, spacing: 6) {
            OverviewHeading(title: "Recent recordings") {
                if !recent.isEmpty {
                    Button {
                        openFullList(nil)
                    } label: {
                        HStack(spacing: 3) {
                            Text("See all")
                            Image(systemName: "arrow.right").imageScale(.small)
                        }
                        .font(.parley.caption)
                    }
                    .buttonStyle(.borderless)
                }
            }
            if !recent.isEmpty {
                HairlineList(items: recent) { rec in
                    NavigationLink(value: LibraryRoute.recording(opened(rec))) {
                        RecentRecordingRow(summary: rec)
                    }
                    .buttonStyle(.plain)
                    .contextMenu { actions(for: rec) }
                    .disabled(busyId == rec.id)
                    .opacity(busyId == rec.id ? 0.5 : 1)
                }
            } else if loading {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
            } else {
                // The checklist already offers the sample — don't say it twice.
                RecentEmptyBox(
                    offersSample: scope == nil && !showsChecklist && SampleRecordingStore.isBundled,
                    transcribing: walkingThrough,
                    useSample: walkThroughSample)
            }
        }
    }

    /// The full list, pushed over the overview: the rows with their swipes
    /// and long-press menus, the search, pull to refresh. Opened from See all
    /// it is the page this tab used to open on, chips and all. Opened from a
    /// folder card it is that folder and nothing else — one recording after
    /// another, no chip row and no swipe to the next folder: the folders were
    /// already chosen between on the overview.
    private func fullList(inFolder: Bool) -> some View {
        list(chips: !inFolder)
            .background(Theme.background)
            .navigationTitle(fullListTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // A coloured folder's page carries its mark beside the title.
                if let color = folderFilter.flatMap(folderColors.color(for:)) {
                    ToolbarItem(placement: .principal) {
                        HStack(spacing: 6) {
                            FolderColorDot(color: color)
                            Text(verbatim: fullListTitle)
                                .font(.parley.bodyEmphasized)
                                .lineLimit(1)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isHeader)
                    }
                }
            }
            .searchable(text: $search, prompt: Text("Search titles and snippets"))
            .refreshable { await Task { await load() }.value }
    }

    /// Named after the page the chips are on, so the title follows a swipe.
    private var fullListTitle: String {
        switch folderFilter {
        case nil: return String(localized: "All recordings")
        case Self.unfiledPage: return String(localized: "Unfiled")
        case let id?: return folders.first { $0.id == id }?.name ?? String(localized: "All recordings")
        }
    }

    private var showsFullList: Bool { path.contains(where: \.isFullList) }

    /// See all (`nil`) or a folder card: the full list, on that folder.
    private func openFullList(_ folder: String?) {
        folderFilter = folder
        path.append(.recordings(folder: folder))
    }

    /// A row's tap, from either page.
    private func opened(_ rec: CloudRecordingSummary) -> OpenedRecording {
        OpenedRecording(id: rec.id, orgId: scope, intent: .read)
    }

    /// The live folder's name, by the same orphan→root rule the list files by.
    private func folderName(_ id: String?) -> String? {
        id.flatMap { id in folders.first { $0.id == id }?.name }
    }

    // MARK: getting started

    /// The personal scope's list with the sample merged in. The sample is
    /// local-only and belongs to no organization, so an org scope never shows
    /// it. See `SampleRecordingStore`.
    private var allRecordings: [CloudRecordingSummary] {
        guard scope == nil, let entry = sample.summary else { return recordings }
        return recordings + [entry]
    }

    /// Personal scope, not searching — and then the checklist's own rule
    /// (`GettingStartedState.showsInLibrary`, unit-tested in ParleyKit).
    ///
    /// The list used to wait for the personal library to come back from the
    /// cloud every time the screen was built, so after "Show the
    /// getting-started list again" the Library came up with a spinner and the
    /// list arrived a network round trip later — or never, offline. It now
    /// waits only while the once-per-install existing-user check is pending;
    /// after that it is local state, drawn at once, and the recordings fill in
    /// underneath.
    private var showsChecklist: Bool {
        #if DEBUG
            if ScreenshotDemo.servesFixtures && !demo.allowsChecklist { return false }
        #endif
        guard scope == nil, search.isEmpty else { return false }
        return gettingStarted.state.showsInLibrary(
            libraryLoaded: personalLoaded,
            existingUserChecked: gettingStarted.existingUserChecked,
            libraryIsEmpty: allRecordings.isEmpty)
    }

    private static let checklistID = "getting-started"

    /// Settings asked for the checklist ("Show the getting-started list
    /// again"). Everything that would keep it off screen goes: a pushed
    /// recording, an org scope, a folder page, a search. Then the list is
    /// scrolled to the top of the page.
    ///
    /// Called from the list's `onAppear` as well as on the change, because the
    /// Library may not have been built when the request was made — a tab is
    /// built on its first visit — and the counter is compared rather than
    /// consumed, so neither path can act twice.
    private func takeChecklistRequest(_ proxy: ScrollViewProxy) {
        guard router.checklistRequest != handledChecklistRequest else { return }
        handledChecklistRequest = router.checklistRequest
        path = []
        search = ""
        if scope != nil {
            scope = nil
            notice = nil
        }
        folderFilter = nil
        // A beat for the pop and the tab switch to settle: a scroll issued
        // mid-transition is dropped.
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(350))
            withAnimation { proxy.scrollTo(Self.checklistID, anchor: .top) }
        }
    }

    /// A meeting has just ended and landed (`TabRouter.openEndedMeeting`):
    /// open its result page, as the desktop opens a recording's report when
    /// End finishes saving.
    ///
    /// Back to the personal Meetings list first, with whatever was pushed
    /// popped, then a reload — the recording is minutes old, and the detail
    /// page is looked up in `allRecordings` — then the push. A recording the
    /// reload still does not list (a slow listing, a failed one) is left at
    /// that: the user is on the Library, where it will appear, and nothing
    /// retries or spins. The counter is compared rather than consumed, like
    /// `takeChecklistRequest`, so a request is acted on once.
    private func takeEndedMeetingRequest() async {
        guard router.endedMeetingRequest != handledEndedMeetingRequest,
            let meeting = router.endedMeeting
        else { return }
        handledEndedMeetingRequest = router.endedMeetingRequest
        path = []
        section = .meetings
        search = ""
        folderFilter = nil
        if scope != nil {
            scope = nil
            notice = nil
        }
        await load()
        guard allRecordings.contains(where: { $0.id == meeting.id }) else { return }
        path = [
            .recording(
                OpenedRecording(id: meeting.id, orgId: nil, intent: .read, endedMeeting: true))
        ]
    }

    /// The recording the guided lap is about: the sample when it is in the
    /// Library, else the user's only recording, else the newest one.
    private var lapRecording: CloudRecordingSummary? {
        if let sample = sample.summary { return sample }
        if recordings.count == 1 { return recordings[0] }
        return allRecordings.max { $0.createdAt < $1.createdAt }
    }

    /// Whether a row opens with the guide bar: the sample, or the user's only
    /// recording. On the fortieth recording the lap would be noise.
    private func isLapRecording(_ rec: CloudRecordingSummary, orgId: String?) -> Bool {
        guard orgId == nil else { return false }
        if SampleManifest.isSample(id: rec.id) { return true }
        return recordings.count == 1 && recordings[0].id == rec.id
    }

    /// The checklist header's one action. "Walk through the sample" while
    /// nothing has been recorded (or there is nothing left to continue on),
    /// "Continue" once there is a lap recording to go back to.
    private var checklistAction: GettingStartedList.Action {
        if gettingStarted.state.recorded, lapRecording != nil { return .continueLap }
        return SampleRecordingStore.isBundled ? .walkThrough : .none
    }

    /// 用範例錄音走一遍: a moment of "Transcribing…" on the list, then the
    /// sample opens on its summary with its suggestion waiting.
    ///
    /// The pause is theatre, and deliberately so. The sample is transcribed
    /// already; opening it instantly made the name, the folder and the summary
    /// read as fixtures that were always there, where the point of the lap is
    /// that Parley *made* them from a recording. A second and a half is enough
    /// to see the step happen and short enough not to be a wait.
    private func walkThroughSample() {
        guard !walkingThrough else { return }
        walkingThrough = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            walkingThrough = false
            guard let summary = sample.load() else { return }
            select(nil)
            path.append(
                .recording(OpenedRecording(id: summary.id, orgId: nil, intent: .read, guided: true)))
        }
    }

    /// 繼續 →: back into the lap recording.
    private func continueLap() {
        guard let rec = lapRecording else { return }
        path.append(.recording(OpenedRecording(id: rec.id, orgId: nil, intent: .read, guided: true)))
    }

    /// Keeps a row's folder in step with a move made inside the recording, so
    /// going back does not show where it used to be. The sample needs nothing:
    /// its folder lives in `SampleRecordingStore`, which this view observes.
    private func folderChanged(_ id: String) -> (String?) -> Void {
        { folderId in
            guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
            recordings[index].folderId = folderId
        }
    }

    /// The same for a rename.
    private func titleChanged(_ id: String) -> (String) -> Void {
        { title in
            guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
            recordings[index].title = title
        }
    }

    // MARK: import (desktop History "+ Import", phone-sized)

    /// Import and the scope switcher, in the header's glass capsule.
    @ViewBuilder
    private var libraryActions: some View {
        HeaderActions {
            if scope == nil { importButton }
            scopeMenu
        }
    }

    /// Personal scope only. An org library is a different container, and the
    /// upload path files into the personal library first and shares from there
    /// — offering the button under an org would promise a destination the flow
    /// does not have.
    ///
    /// Icon-only, and declared before the scope menu so the scope switcher
    /// stays where it has always been: last, at the trailing edge, with room
    /// for an org name beside it on a small phone.
    ///
    /// `arrow.up.doc`: a file going up into the library — the same glyph the
    /// rows use for a recording that came in this way (`RecordingSourceIcon`),
    /// so the button and what it makes look alike. Not `square.and.arrow.up`,
    /// which is Share on iOS, and nothing like the download's
    /// `arrow.down.circle`.
    private var importButton: some View {
        Button {
            importing = true
        } label: {
            Image(systemName: "arrow.up.doc")
        }
        .accessibilityLabel(Text("Import audio"))
        .disabled(importer.isRunning)
    }

    private var scopeMenu: some View {
        Menu {
            Button {
                scope = nil
                folderFilter = nil
                notice = nil
            } label: {
                Label("Personal", systemImage: scope == nil ? "checkmark" : "person")
            }
            ForEach(app.orgs) { org in
                Button {
                    scope = org.id
                    folderFilter = nil
                    notice = nil
                } label: {
                    Label(
                        org.name,
                        systemImage: scope == org.id ? "checkmark" : "person.2")
                }
            }
        } label: {
            HStack(spacing: 4) {
                // One person for the personal library, people for an organization's.
                Image(systemName: scope == nil ? "person" : "person.2")
                Text(verbatim: scopeName)
                    .font(.parley.subheadlineEmphasized)
            }
        }
    }

    private var scopeName: String {
        scope.flatMap { id in app.orgs.first { $0.id == id }?.name }
            ?? String(localized: "Personal")
    }

    // MARK: list

    /// Chip row above, one folder's worth of recordings below, and a horizontal
    /// swipe moves between folders — from anywhere on the page except a
    /// recording row, which keeps its own swipe (leading download, trailing
    /// delete).
    ///
    /// **A `TabView(selection:)` in `.page` style was tried first and it does not
    /// work here.** It pages beautifully, and it takes the rows' swipe actions
    /// with it: the paging scroll view wins the horizontal pan, so neither the
    /// leading download nor the trailing delete can be opened by a drag that
    /// starts on a row. Measured, not guessed — an XCUITest drove a measured drag
    /// on a row with the pager in place (both actions failed to open) and again
    /// with the pager bypassed (both opened). Losing delete to gain paging is not
    /// a trade worth making.
    ///
    /// So the page reads the drag instead of paging on it: `folderSwipe` sits on
    /// this whole container as a simultaneous gesture, which claims nothing —
    /// the rows, the list's scroll and the chips all get the touch exactly as
    /// before — and when the drag ends it asks where the finger went down. On a
    /// row (every visible row reports its frame into `swipeGeometry`), the
    /// swipe was the row's and the folder stays. Anywhere else — the space under
    /// the last row, the gaps between rows (kept outside every cell, see
    /// `RecordingRow.spacing`), the chips while they fit, the empty state, the
    /// checklist — it steps to the neighbouring folder. The decision itself is
    /// `FolderSwipe.step`, unit-tested in ParleyKit.
    ///
    /// Not covered: the navigation bar (title, search field) and the
    /// Meetings / Voice typing picker. The first is UIKit's, outside this
    /// view; the second already turns a horizontal drag into its own
    /// selection change.
    ///
    /// The chip row stays put instead of scrolling away with the list, so the
    /// selected folder is always named on screen while the list under it
    /// changes.
    ///
    /// The row is up whenever there is a folder, or once a load has finished
    /// without one: with no folders it is only the "+", which is the one place an
    /// org scope can make its first folder. It waits out the first load so the
    /// lone "+" does not flash up ahead of the chips it belongs after.
    @ViewBuilder
    private func list(chips: Bool) -> some View {
        if chips {
            VStack(spacing: 0) {
                if !folders.isEmpty || !loading {
                    folderChips
                }
                folderList(folderFilter)
            }
            .simultaneousGesture(folderSwipe)
        } else {
            folderList(folderFilter)
        }
    }

    /// One folder's worth of the library. The getting-started checklist is
    /// not here: it lives on the overview, under the stack this list is
    /// pushed onto.
    private func folderList(_ folder: String?) -> some View {
        folderRows(filtered(folder), showsQueue: folder == nil && scope == nil)
    }

    private func folderRows(_ items: [CloudRecordingSummary], showsQueue: Bool) -> some View {
        List {
            // Recordings on this phone that the cloud does not have yet — the
            // only place outside Settings they show up. Personal scope, every
            // folder: a queued recording has not been filed anywhere yet.
            if showsQueue && app.pendingUploadCount > 0 {
                UploadQueueRow(pending: app.pendingUploadCount, parked: app.parkedUploads) {
                    showingUploadQueue = true
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 20))
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }
            if importer.isRunning || notice != nil {
                importStatus
                    .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
            if let error {
                Text(error)
                    .font(.parley.caption)
                    .foregroundStyle(Theme.destructive)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
            ForEach(items) { rec in
                NavigationLink(value: LibraryRoute.recording(opened(rec))) {
                    RecordingCard(summary: rec, audio: downloads.state(for: rec.id))
                }
                .onGeometryChange(for: CGRect.self) { proxy in
                    proxy.frame(in: .global)
                } action: { frame in
                    swipeGeometry.rows[rec.id] = frame
                }
                .onDisappear { swipeGeometry.rows[rec.id] = nil }
                .modifier(RecordingRow())
                // No full swipe: a long drag across the row used to delete
                // outright. Now the swipe only reveals the button, and the
                // button asks first (`requestDelete`).
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button("Delete", systemImage: "trash", role: .destructive) {
                        requestDelete(rec)
                    }
                    // The quick way to re-file, next to Delete rather than in
                    // the long-press menu alone. Not a tap target that moves
                    // anything: it opens the picker, which asks for a confirm.
                    if canMove {
                        Button("Move", systemImage: "folder") { moving = rec }
                            .tint(Theme.primary)
                    }
                }
                // Leading, so the destructive edge stays the one it has always
                // been. Nothing on this edge deletes anything: both actions here
                // are about the copy on the phone, and the cloud keeps its own.
                .swipeActions(edge: .leading) { downloadAction(for: rec) }
                .contextMenu { actions(for: rec) }
                .disabled(busyId == rec.id)
                .opacity(busyId == rec.id ? 0.5 : 1)
            }
            if !loading && items.isEmpty && error == nil {
                emptyState
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        // The gap between rows lives here, outside every cell — see
        // `RecordingRow.spacing` — and the list's own top and bottom margins
        // stand in for the half-gap the first and last row used to carry.
        .listRowSpacing(RecordingRow.spacing)
        .contentMargins(.vertical, RecordingRow.spacing / 2, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .onGeometryChange(for: CGRect.self) { proxy in
            proxy.frame(in: .global)
        } action: {
            swipeGeometry.list = $0
        }
        .overlay { if loading && recordings.isEmpty { ProgressView() } }
    }

    /// An import in flight, or the one that just landed.
    ///
    /// Decoding knows how far along it is, so it gets a real bar. Transcription
    /// does not — the cloud is polled until the job finishes, and on an hour of
    /// audio that is minutes — so it gets a spinner, which is the one thing on
    /// screen that visibly keeps moving while nothing else changes.
    @ViewBuilder
    private var importStatus: some View {
        switch importer.stage {
        case .decoding(let fraction):
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: importer.statusLabel)
                    .font(.parley.caption)
                    .foregroundStyle(Color(.secondaryLabel))
                // No tint named: the bar inherits the app's, which is the
                // signal blue, and this is a thing happening right now.
                ProgressView(value: fraction)
            }
        case .transcribing, .filing:
            HStack(spacing: 10) {
                ProgressView()
                Text(verbatim: importer.statusLabel)
                    .font(.parley.caption)
                    .foregroundStyle(Color(.secondaryLabel))
            }
        case .idle:
            if let notice {
                Text(verbatim: notice)
                    .font(.parley.caption)
                    .foregroundStyle(Theme.success)
            }
        }
    }

    /// The desktop's empty state (`EmptyRecordsView`): the empty box, a title
    /// and a hint, chosen the way the desktop's `emptyStateCopy` chooses them —
    /// a search that found nothing, an empty folder, an organization with
    /// nothing shared, the unfiled page with everything filed, or a library
    /// with nothing in it yet. The hints name the phone's own gestures where the
    /// desktop's name its buttons.
    ///
    /// A personal library with nothing in it is also the second door into
    /// import, so it opens the very same `.fileImporter` the toolbar button
    /// does — one flow, two doors.
    @ViewBuilder
    private var emptyState: some View {
        Group {
            if !search.isEmpty {
                EmptyRecordsView(
                    title: "No matching recordings",
                    hint: "Try another keyword, or clear the search to go back to folders.")
            } else if let folder = folderFilter, folder != Self.unfiledPage {
                EmptyRecordsView(
                    title: "No recordings in this folder yet",
                    hint: "Long-press a recording and choose Move to… to put it here.")
            } else if scope != nil {
                EmptyRecordsView(
                    title: "No recordings shared in this organization yet",
                    hint: "Long-press a personal recording and choose Share to organization to copy it here.")
            } else if folderFilter == Self.unfiledPage {
                EmptyRecordsView(
                    title: "All filed",
                    hint: "New recordings that aren't in a folder yet show up here.")
            } else {
                EmptyRecordsView(
                    title: "No recordings yet",
                    hint: "Start a meeting or import a recording, and each one lines up here by date."
                ) {
                    Button {
                        importing = true
                    } label: {
                        // Same glyph as the toolbar button it duplicates.
                        Label("Import an audio file", systemImage: "arrow.up.doc")
                            .font(.parley.subheadlineEmphasized)
                    }
                    .disabled(importer.isRunning)
                }
            }
        }
        .padding(.top, 56)
        .padding(.bottom, 24)
    }

    /// The pages, in the order the chips and the swipe both run: everything,
    /// then the personal root, then the folders as the server ordered them.
    private var folderPages: [String] {
        [Self.allPage, Self.unfiledPage] + folders.map(\.id)
    }

    /// Swipe left for the next folder, right for the previous one — unless the
    /// drag started on a recording row, whose swipe actions it was.
    ///
    /// `simultaneousGesture` on the whole page (see `list`), so the rows, the
    /// list's scroll and the chips all still get their touches — this reads the
    /// drag, it does not claim it.
    ///
    /// Measured in `.global`, the space the rows and the chip strip report
    /// their frames in. Not a named space on `list`: a name set outside the
    /// `List` does not reach into its cells, so a row asked for its frame in it
    /// answers in window coordinates, and the hit test came out shifted by the
    /// height of everything above the list — row swipes switched folder and the
    /// blank area did not.
    ///
    /// The ends are ends: at `All` a rightward swipe has nowhere to go and the
    /// selection stays where it is, which is what the chip row already shows.
    private var folderSwipe: some Gesture {
        DragGesture(minimumDistance: 20, coordinateSpace: .global)
            .onEnded { drag in
                guard
                    let delta = FolderSwipe.step(
                        start: drag.startLocation, translation: drag.translation,
                        rows: swipeGeometry.rows.values, list: swipeGeometry.list,
                        scrollingStrip: swipeGeometry.scrollingChipStrip)
                else { return }
                step(delta)
            }
    }

    private func step(_ delta: Int) {
        // No folders, no chips (the row is only its "+"), nothing to switch
        // between: `Unfiled` and `All` are the same list, and moving between
        // them invisibly would read as the library having lost something.
        guard !folders.isEmpty else { return }
        let pages = folderPages
        let current = pages.firstIndex(of: folderFilter ?? Self.allPage) ?? 0
        let next = current + delta
        guard pages.indices.contains(next) else { return }
        select(pages[next] == Self.allPage ? nil : pages[next])
    }

    static let allPage = "all"
    /// Recordings with no folder — the same value the desktop's root filter uses.
    static let unfiledPage = "root"

    /// Tap or swipe, the selection is the same state, so the underline follows
    /// either one. The chip row scrolls itself so the selected chip is on screen:
    /// paging past the fourth folder would otherwise move the underline to a chip
    /// that had scrolled out of the row.
    private var folderChips: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    // With no folders, `All` and `Unfiled` are the same list
                    // (see `step`), so the row is only the "+".
                    if !folders.isEmpty {
                        chip(String(localized: "All"), selected: folderFilter == nil) {
                            select(nil)
                        }
                        .id(Self.allPage)
                        chip(
                            String(localized: "Unfiled"),
                            selected: folderFilter == Self.unfiledPage
                        ) {
                            select(Self.unfiledPage)
                        }
                        .id(Self.unfiledPage)
                    }
                    ForEach(folders) { f in
                        chip(
                            f.name, selected: folderFilter == f.id,
                            color: folderColors.color(for: f.id)
                        ) { select(f.id) }
                            .id(f.id)
                            // Long-press, the platform's door to "more about this
                            // one", so the row itself stays chips and nothing
                            // else. Real folders only: `All` and `Unfiled` are
                            // views of the library, not things anyone made.
                            .contextMenu {
                                Button("Rename", systemImage: "pencil") { requestRename(f) }
                                FolderColorMenu(folderId: f.id)
                                FolderDeleteMenuButton { confirmingFolderDelete = f }
                            }
                    }
                    newFolderButton
                }
                .padding(.vertical, 4)
                .padding(.horizontal, 2)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: {
                    swipeGeometry.chipsWidth = $0
                }
            }
            // While the chips fit, a swipe across them is a folder switch (see
            // `SwipeGeometry.scrollingChipStrip`), and the strip rubber-banding
            // under the finger at the same time would read as a scroll that
            // went nowhere. Once they overflow, the strip scrolls as it always
            // has and the switch is left to the rest of the page.
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onGeometryChange(for: CGRect.self) { proxy in
                proxy.frame(in: .global)
            } action: {
                swipeGeometry.chipStrip = $0
            }
            .onChange(of: folderFilter) { _, _ in
                withAnimation(.easeInOut(duration: 0.2)) {
                    proxy.scrollTo(folderFilter ?? Self.allPage, anchor: .center)
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 4)
        // The padding round the strip is page too, so a swipe that misses the
        // chips still switches folder.
        .contentShape(Rectangle())
        // Carries the underline and the semibold to the new chip instead of
        // snapping them across.
        .animation(.easeInOut(duration: 0.2), value: folderFilter)
    }

    /// A tap on a chip is the same move as a swipe, animated the same way, so
    /// the two cannot look like different features.
    private func select(_ page: String?) {
        withAnimation(.easeInOut(duration: 0.25)) { folderFilter = page }
    }

    /// `label` is either an already-localized chip name or a user-created folder
    /// name, so it renders verbatim either way.
    ///
    /// Selection is a blue label over a 1pt blue rule, not a filled pill. The
    /// pill was a fill behind content and it made the folder row the loudest
    /// thing above the list; an underline says "this one" using the same signal
    /// colour and no area at all. The rule is always laid out, transparent when
    /// unselected, so a chip does not change height on tap.
    private func chip(
        _ label: String, selected: Bool, color: FolderColor? = nil, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                HStack(spacing: 4) {
                    if let color { FolderColorDot(color: color, size: 6) }
                    Text(verbatim: label)
                        .font(.parley.caption.weight(selected ? .semibold : .regular))
                        .foregroundStyle(selected ? Theme.primary : Color(.secondaryLabel))
                }
                Rectangle()
                    .fill(selected ? Theme.primary : Color.clear)
                    .frame(height: 1)
            }
            .padding(.horizontal, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// The trailing "+": a new folder in whatever scope is showing.
    ///
    /// Drawn like an unselected chip — caption size, secondary label, no fill —
    /// so it reads as the end of the row rather than a button laid on top of it.
    /// The glyph is small, so the tap target is the platform's 44pt minimum
    /// around it. Inside the scrolling strip, after the last folder, so it
    /// counts toward `chipsWidth` (an overflowing row still scrolls to reach
    /// it) and takes no part in `folderPages` or the selected-chip scroll.
    private var newFolderButton: some View {
        Button {
            folderNameDraft = ""
            namingFolder = .create
        } label: {
            // Laid out like a chip — glyph over the transparent 1pt rule — so it
            // sits on the chips' baseline and the row keeps its height. The
            // 44pt target comes from the content shape instead of the frame:
            // a 44pt-tall "+" would have made the whole row taller for it.
            VStack(spacing: 5) {
                Image(systemName: "plus")
                    .font(.parley.caption.weight(.semibold))
                    .foregroundStyle(Color(.secondaryLabel))
                Color.clear.frame(height: 1)
            }
            .frame(minWidth: 44)
            .contentShape(Rectangle().inset(by: -11))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("New folder")
    }

    // MARK: folder management (chip row)

    private var trimmedFolderName: String {
        folderNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func requestRename(_ folder: CloudFolder) {
        folderNameDraft = folder.name
        folderNoteDraft = folder.note ?? ""
        namingFolder = .rename(folder)
    }

    /// What the delete dialog says will move: the loaded rows filed in it,
    /// the sample included when it is there.
    private func recordingCount(in folder: CloudFolder) -> Int {
        allRecordings.filter { $0.folderId == folder.id }.count
    }

    /// Create or rename, after the server has answered. Not optimistic: an org
    /// folder's id is the server's, and a rename an org can refuse would have to
    /// be walked back on screen — so the row changes once, to what is true.
    ///
    /// The scope is read before the call and checked after it. Switching scope
    /// mid-request replaces `folders` with the other library's, and a folder
    /// landing in it would be a folder from somewhere else.
    private func commitFolderName(_ naming: FolderNaming) async {
        let name = trimmedFolderName
        guard !name.isEmpty else { return }
        let orgId = scope
        error = nil
        #if DEBUG
            // The demo has no cloud to ask: the folder is made or renamed on
            // screen, so the flow can be walked through end to end.
            if ScreenshotDemo.servesFixtures {
                switch naming {
                case .create:
                    folders.append(
                        CloudFolder(
                            id: "demo-\(UUID().uuidString)", name: name, orgId: orgId,
                            createdAt: Date().timeIntervalSince1970 * 1000, updatedAt: nil))
                case .rename(let folder):
                    if let index = folders.firstIndex(where: { $0.id == folder.id }) {
                        folders[index].name = name
                    }
                }
                return
            }
        #endif
        do {
            switch naming {
            case .create:
                let folder: CloudFolder
                if let orgId {
                    folder = try await app.cloud.createOrgFolder(orgId: orgId, name: name)
                } else {
                    folder = try await app.cloud.createFolder(name: name)
                }
                guard scope == orgId else { return }
                folders.append(folder)
                // Onto the new folder's page when a list is showing; the
                // overview has no page to move, and the new card is enough.
                if showsFullList || !search.isEmpty { select(folder.id) }
            case .rename(let folder):
                if let orgId {
                    guard name != folder.name else { return }
                    try await app.cloud.renameOrgFolder(orgId: orgId, id: folder.id, name: name)
                    guard scope == orgId,
                        let index = folders.firstIndex(where: { $0.id == folder.id })
                    else { return }
                    folders[index].name = name
                    return
                }
                // Personal: name and note change independently, and only what
                // changed is sent. A blank note clears it; the server trims.
                let note = folderNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                let oldNote = (folder.note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let nameChanged = name != folder.name
                let noteUpdate: CloudClient.FolderNoteUpdate =
                    note == oldNote ? .unchanged : (note.isEmpty ? .clear : .set(note))
                guard nameChanged || noteUpdate != .unchanged else { return }
                try await app.cloud.updateFolder(
                    id: folder.id, name: nameChanged ? name : nil, note: noteUpdate)
                guard scope == orgId,
                    let index = folders.firstIndex(where: { $0.id == folder.id })
                else { return }
                folders[index].name = name
                if noteUpdate != .unchanged { folders[index].note = note.isEmpty ? nil : note }
            }
        } catch {
            guard scope == orgId else { return }
            self.error = folderFailure(error)
        }
    }

    /// The server re-homes the folder's recordings to the scope's root and
    /// tombstones the folder; this does the same to what is on screen, so the
    /// rows land in Unfiled without a reload. If the folder was the page being
    /// shown, the page goes back to `All` — the recordings that were on it are
    /// still there, just no longer under a name.
    private func deleteFolder(_ folder: CloudFolder) async {
        let orgId = scope
        error = nil
        do {
            #if DEBUG
                // The demo has no cloud: the folder goes on screen only.
                let local = ScreenshotDemo.servesFixtures
            #else
                let local = false
            #endif
            if local {
                // Nothing to ask.
            } else if let orgId {
                try await app.cloud.deleteOrgFolder(orgId: orgId, id: folder.id)
            } else {
                try await app.cloud.deleteFolder(id: folder.id)
            }
            guard scope == orgId else { return }
            folders.removeAll { $0.id == folder.id }
            for index in recordings.indices where recordings[index].folderId == folder.id {
                recordings[index].folderId = nil
            }
            // The sample is filed on this phone only (`SampleRecordingStore`),
            // so the server's re-home never reaches it.
            if orgId == nil, sample.summary?.folderId == folder.id {
                sample.setFolder(nil)
            }
            if folderFilter == folder.id { select(nil) }
        } catch {
            guard scope == orgId else { return }
            self.error = folderFailure(error)
        }
    }

    /// A 403 is the org's rule, not a fault: only the folder's creator or an
    /// admin may change it, and saying so tells the user who can. Everything
    /// else is the same retryable failure.
    private func folderFailure(_ error: Error) -> String {
        if let e = error as? CloudError, e.status == 403 {
            return String(localized: "Only the folder's creator or an organization admin can change it.")
        }
        return String(localized: "Couldn't update the folder. Try again.")
    }

    /// The rows one folder shows. Takes the folder as a parameter so the list
    /// is plainly a function of the selection it is drawn for.
    ///
    /// The search text is deliberately not a parameter: it is one query across
    /// the whole library, so a search with the folder filter on "All" and the
    /// same search two chips over are the same search, narrowed.
    private func filtered(_ folderFilter: String?) -> [CloudRecordingSummary] {
        var items = allRecordings
        if let folderFilter {
            // Desktop orphan→root rule: an id not in the live folder list
            // renders at root.
            let live = Set(folders.map(\.id))
            items = items.filter { rec in
                let fid = rec.folderId.flatMap { live.contains($0) ? $0 : nil }
                return folderFilter == Self.unfiledPage ? fid == nil : fid == folderFilter
            }
        }
        if !search.isEmpty {
            items = items.filter {
                $0.title.localizedCaseInsensitiveContains(search)
                    || ($0.snippet ?? "").localizedCaseInsensitiveContains(search)
            }
        }
        return RecordingOrder.newestFirst(items)
    }

    // MARK: audio on this phone

    /// The leading-swipe action, and the same two buttons the context menu
    /// carries — one function, so the edge and the long-press cannot offer
    /// different words for the same thing.
    ///
    /// Personal scope only. `downloadAudio` reads `recordings/<id>/audio`, which
    /// is the personal endpoint; an org recording's audio lives behind an org
    /// path this client does not speak yet, and an action that would 404 is worse
    /// than no action at all. The `iphone` indicator is not gated the same way —
    /// it states a fact about the file, whatever scope the row is read in.
    ///
    /// Blue on the download because it is a tap, grey on the removal because it
    /// is not destructive: the cloud copy is untouched, and the red that
    /// `.destructive` would paint it says a recording is about to be lost.
    @ViewBuilder
    private func downloadAction(for rec: CloudRecordingSummary) -> some View {
        // The sample's audio is in the app bundle: there is nothing to fetch
        // and nothing to give back.
        if scope == nil && !SampleManifest.isSample(id: rec.id) {
            switch downloads.state(for: rec.id) {
            case .local:
                Button {
                    downloads.removeDownload(rec.id)
                } label: {
                    Label("Remove download", systemImage: "xmark.circle")
                }
                .tint(Color(.secondaryLabel))
            case .downloading:
                EmptyView()
            case .absent, .failed:
                Button {
                    Task { await downloads.download(rec.id, cloud: app.cloud) }
                } label: {
                    Label("Download", systemImage: "arrow.down.circle")
                }
                .tint(Theme.primary)
            }
        }
    }

    // MARK: actions (mirror of the desktop MoveMenu / ShareMenu / MoveDialog)

    @ViewBuilder
    private func actions(for rec: CloudRecordingSummary) -> some View {
        downloadAction(for: rec)
        // The picker sheet rather than a submenu of every folder: a submenu
        // has no search and no way to add the customer you have just met.
        if canMove {
            Button("Move to…", systemImage: "folder") { moving = rec }
        }
        // Not for the sample: sharing is a server-side copy of something the
        // server does not have.
        if scope == nil && !app.orgs.isEmpty && !SampleManifest.isSample(id: rec.id) {
            Menu("Share to organization (copy)") {
                ForEach(app.orgs) { org in
                    Button(org.name) { Task { await shareToOrg(rec, org: org, thenDelete: false) } }
                }
            }
            Menu("Move to organization") {
                ForEach(app.orgs) { org in
                    // Asks first, unlike the copy above: this one deletes the
                    // personal original once the copy lands.
                    Button(org.name) { confirmingOrgMove = PendingOrgMove(recording: rec, org: org) }
                }
            }
        }
        Button("Delete", systemImage: "trash", role: .destructive) {
            requestDelete(rec)
        }
    }

    /// Personal scope can create a folder, and can share into an
    /// organization's, so it always has somewhere to go; an org scope's
    /// picker does neither (its folders are made from the chip row's "+"),
    /// so it needs folders.
    private var canMove: Bool { scope == nil || !folders.isEmpty }

    /// The one entry point for the row's Delete, from either the swipe or the
    /// context menu. The sample skips the dialog: removing it only takes it out
    /// of the Library, and the checklist can load it again.
    private func requestDelete(_ rec: CloudRecordingSummary) {
        if SampleManifest.isSample(id: rec.id) {
            Task { await remove(rec) }
        } else {
            confirmingDelete = rec
        }
    }

    /// The same picker the recording screen uses. A personal recording sees
    /// its own folders and every organization's (a copy is shared there); an
    /// org recording sees its organization's folders, the only ones its
    /// endpoint can move it between.
    private func folderPicker(for rec: CloudRecordingSummary) -> some View {
        // The orphan→root rule the list renders by, so the "here now" mark
        // agrees with the page the row is on.
        let current = rec.folderId.flatMap { id in folders.contains { $0.id == id } ? id : nil }
        let isSample = SampleManifest.isSample(id: rec.id)
        let group: FolderGroup =
            scope.map { orgId in
                FolderGroup(orgId: orgId, name: scopeName, folders: folders)
            } ?? .personal(folders)
        // The sample is not on the server, so there is nothing to share.
        let orgGroups: (() async -> [FolderGroup])? =
            scope == nil && !isSample && !app.orgs.isEmpty
            ? { await FolderGroup.organizations(app: app) } : nil
        return FolderPickerSheet(
            groups: [group],
            loadMoreGroups: orgGroups,
            current: .current(orgId: scope, folderId: current),
            canCreate: scope == nil,
            onConfirm: { destination, label in
                try await file(rec, to: destination, label: label)
            })
    }

    // MARK: data ops

    /// THE import door. Both affordances call this and nothing else, so the
    /// accepted formats, the one-at-a-time rule, and what happens afterwards
    /// cannot drift between them.
    ///
    /// The list is reloaded rather than patched: the recording that landed
    /// carries a server-side `updatedAt` and may have been auto-shared to an
    /// org, and re-reading is the only way to show what is actually there.
    private func runImport(_ result: Result<[URL], Error>) async {
        notice = nil
        error = nil
        switch await importer.prepare(result, app: app) {
        case .cancelled:
            break
        case .failed(let message):
            error = message
        case .ready(let picked):
            // Long enough to need more than one hosted transcription: say so,
            // and how it will be cut, before any decoding starts.
            if picked.parts > 1 {
                confirmingSplit = picked
            } else {
                await startImport(picked)
            }
        }
    }

    private func startImport(_ picked: RecordingImporter.Picked) async {
        notice = nil
        error = nil
        let completion = await importer.run(picked, app: app)
        switch completion {
        case .cancelled:
            break
        case .failed(let message):
            error = message
        case .partFailed(let message):
            // The parts before the failed one are filed — show them, then the error.
            await load()
            error = message
        case .landed(let title, let sharedToOrgName):
            await load()
            notice =
                sharedToOrgName.map { org in
                    String(localized: "Imported “\(title)” and shared to “\(org)”")
                } ?? String(localized: "Imported “\(title)”")
        case .landedParts(let name, let count, let sharedToOrgName):
            await load()
            notice =
                sharedToOrgName.map { org in
                    String(localized: "Imported “\(name)” as \(count) recordings, shared to “\(org)”")
                } ?? String(localized: "Imported “\(name)” as \(count) recordings")
        }
    }

    /// The question a long import asks before it is cut into parts. A
    /// modifier of its own so the body's chain stays type-checkable.
    private var splitConfirmation: SplitConfirmation {
        SplitConfirmation(
            picked: $confirmingSplit,
            title: { splitTitle($0) },
            message: { splitMessage($0) },
            confirm: { picked in Task { await startImport(picked) } })
    }

    #if DEBUG
        /// `-ParleyDemoImport <path>`: the import door, fed a file without the picker.
        private func runDemoImport() async {
            guard let path = ScreenshotDemo.importPath, !ScreenshotDemo.didRunImport else { return }
            ScreenshotDemo.didRunImport = true
            await runImport(.success([URL(fileURLWithPath: path)]))
            if ScreenshotDemo.importConfirms, let picked = confirmingSplit {
                try? await Task.sleep(for: .seconds(2))
                confirmingSplit = nil
                await startImport(picked)
            }
        }
    #endif

    private func splitTitle(_ picked: RecordingImporter.Picked) -> String {
        String(localized: "This file is long, so it will be uploaded in \(picked.parts) parts")
    }

    private func splitMessage(_ picked: RecordingImporter.Picked) -> String {
        let total = picked.durationSeconds ?? 0
        let count = picked.parts
        let duration = RecordingImporter.durationText(total)
        let partDuration = RecordingImporter.durationText(total / Double(count))
        let first = picked.title(part: 1, of: count)
        let second = picked.title(part: 2, of: count)
        return String(
            localized:
                "It's \(duration), and cloud transcription takes up to 6 hours at a time. Parley will split it into \(count) equal parts of about \(partDuration) each and save each as its own recording: “\(first)”, “\(second)”…"
        )
    }

    private func load() async {
        guard app.signedIn else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures {
                // Each scope its own fixtures, as the cloud would answer.
                recordings = scope == nil ? ScreenshotDemo.libraryRecordings : ScreenshotDemo.orgRecordings
                folders = scope == nil ? ScreenshotDemo.folders : ScreenshotDemo.orgFolders
                drafts = ScreenshotDemo.drafts
                loading = false
                return
            }
        #endif
        loadGeneration += 1
        let generation = loadGeneration
        loading = true
        error = nil
        do {
            if let orgId = scope {
                async let r = app.cloud.orgRecordings(orgId: orgId)
                async let f = app.cloud.orgFolders(orgId: orgId)
                let (loadedRecordings, loadedFolders) = try await (r, f)
                guard generation == loadGeneration else { return }
                recordings = loadedRecordings
                folders = loadedFolders
            } else {
                async let r = app.cloud.listRecordings()
                async let f = app.cloud.listFolders()
                async let d = loadDrafts()
                let (loadedRecordings, loadedFolders) = try await (r, f)
                let loadedDrafts = await d
                guard generation == loadGeneration else { return }
                recordings = loadedRecordings
                folders = loadedFolders.filter { $0.orgId == nil }
                if let loaded = loadedDrafts {
                    drafts = loaded
                    // Hidden drafts the cloud no longer lists are forgotten.
                    router.pruneStartedDrafts(keeping: Set(loaded.map(\.id)))
                } else {
                    drafts = []
                }
                // Before `personalLoaded` flips, so an existing user's library
                // has dismissed the checklist before it could be drawn.
                gettingStarted.noteLibraryLoaded(recordingCount: recordings.count)
                personalLoaded = true
            }
        } catch where isCancellation(error) {
            // SwiftUI cancels a `.task` or `.refreshable` when the view redraws
            // or goes away, and URLSession reports the torn-down request as
            // `cancelled`. Nothing failed: keep what is on screen, and show no
            // "offline" (1.41 did, on every such redraw).
            if generation == loadGeneration { loading = false }
            return
        } catch let e as CloudError {
            guard generation == loadGeneration else { return }
            error =
                e.isAuthExpired
                ? String(localized: "Your session expired. Please sign in again.")
                : String(localized: "Couldn't load (\(e.status))")
        } catch {
            guard generation == loadGeneration else { return }
            self.error = String(localized: "Couldn't load — offline or the server isn't responding")
        }
        loading = false
    }

    private static let draftLog = Logger(subsystem: ParleyLog.subsystem, category: "drafts")

    /// The account's drafts, or nil when they could not be loaded: a failure
    /// is logged (its status, never a draft's content) and the overview goes
    /// on without the two sections.
    private func loadDrafts() async -> [CloudMeetingDraft]? {
        do {
            return try await app.cloud.listDrafts()
        } catch let e as CloudError {
            Self.draftLog.error("drafts: load failed, status \(e.status, privacy: .public)")
        } catch {
            Self.draftLog.error(
                "drafts: load failed, \(String(describing: type(of: error)), privacy: .public)")
        }
        return nil
    }

    /// The picker's confirm. Throws back to the sheet, which keeps itself up
    /// with the error rather than closing over a move that did not happen.
    private func file(
        _ rec: CloudRecordingSummary, to destination: FolderDestination, label: String
    ) async throws {
        notice = nil
        if case .newFolder(let name) = destination {
            let folder = try await app.cloud.createFolder(name: name)
            folders.append(folder)
            try await moveToFolder(rec, folderId: folder.id)
        } else if destination.orgId == scope {
            try await moveToFolder(rec, folderId: destination.folderId)
        } else if let orgId = destination.orgId {
            // A personal recording into an organization is a move: share it
            // into the folder, then delete the personal original, in that
            // order, so a failure part-way leaves the original intact.
            busyId = rec.id
            defer { busyId = nil }
            do {
                try await app.cloud.shareRecording(
                    id: rec.id, orgId: orgId, folderId: destination.folderId)
            } catch let e as CloudError where e.status == 403 {
                throw FilingError(
                    message: String(localized: "You don't have permission to share to “\(label)”"))
            }
            gettingStarted.mark(.filed)
            do {
                try await app.cloud.deleteRecording(id: rec.id)
            } catch {
                await load()
                throw FilingError(
                    message: String(
                        localized: "Copied to “\(label)”, but the original couldn't be removed from Personal: \(error.localizedDescription)"))
            }
            recordings.removeAll { $0.id == rec.id }
            TranscriptHealthCache.forget(rec.id)
            notice = String(localized: "Moved to “\(label)”")
        }
    }

    /// Personal: meta re-push (full POST upsert). Org: dedicated PATCH.
    private func moveToFolder(_ rec: CloudRecordingSummary, folderId: String?) async throws {
        // Filed on this phone and nowhere else — see `SampleRecordingStore`.
        if SampleManifest.isSample(id: rec.id) {
            sample.setFolder(folderId)
            if folderId != nil { gettingStarted.mark(.filed) }
            return
        }
        busyId = rec.id
        defer { busyId = nil }
        if let orgId = scope {
            try await app.cloud.moveOrgRecordingToFolder(
                orgId: orgId, id: rec.id, folderId: folderId)
        } else {
            // The row this list holds can be older than the recording —
            // renamed on the record screen or on the Mac since the list
            // loaded — so the summary is rebuilt from the meta just read,
            // never carried over from `rec`.
            var meta = try await app.cloud.recordingMeta(id: rec.id)
            meta.folderId = folderId
            try await app.cloud.pushRecording(
                id: rec.id, summary: CloudRecordingSummary(projecting: meta, fallback: rec),
                meta: meta)
        }
        if folderId != nil { gettingStarted.mark(.filed) }
        await load()
    }

    /// Copy first; delete the original only after the copy succeeded.
    private func shareToOrg(_ rec: CloudRecordingSummary, org: CloudOrg, thenDelete: Bool) async {
        busyId = rec.id
        defer { busyId = nil }
        do {
            try await app.cloud.shareRecording(id: rec.id, orgId: org.id, folderId: nil)
            if thenDelete {
                try await app.cloud.deleteRecording(id: rec.id)
            }
            gettingStarted.mark(.filed)
            await load()
        } catch let e as CloudError where e.status == 403 {
            error = String(localized: "You don't have permission to share to “\(org.name)”")
        } catch {
            self.error = String(localized: "Share failed: \(error.localizedDescription)")
        }
    }

    private func remove(_ rec: CloudRecordingSummary) async {
        // Out of the Library, not out of the app: the checklist can load it
        // again.
        if SampleManifest.isSample(id: rec.id) {
            sample.remove()
            return
        }
        busyId = rec.id
        defer { busyId = nil }
        // Before the delete, because afterwards there is nothing left to ask
        // the server about.
        let failure = await failedTranscript(rec)
        do {
            if let orgId = scope {
                try await app.cloud.deleteOrgRecording(orgId: orgId, id: rec.id)
            } else {
                try await app.cloud.deleteRecording(id: rec.id)
            }
            recordings.removeAll { $0.id == rec.id }
            TranscriptHealthCache.forget(rec.id)
            if let failure {
                FeedbackCenter.shared.offerReportAfterDelete(
                    recordingId: rec.id, context: failure.context(recordingId: rec.id))
            }
        } catch let e as CloudError where e.status == 403 {
            error = String(localized: "Only the uploader or an admin can delete this recording")
        } catch {
            self.error = String(localized: "Delete failed: \(error.localizedDescription)")
        }
    }
}

extension LibraryView {
    /// Whether the recording about to be deleted came back empty or cut short
    /// — the `delete_failed` condition — and its numbers if so.
    ///
    /// Answered without the network whenever possible: from what the detail
    /// screen saw if the recording was opened in this session (the usual way
    /// someone arrives at deleting a disappointing recording), else from the
    /// row itself, which is enough for the empty case. Only a recording long
    /// enough to be truncated, never opened, with words in its preview, needs
    /// its transcript fetched — and that fetch is bounded, because it stands
    /// between the user and a delete they asked for. A fetch that runs out of
    /// time is a report not offered, never a delete delayed further.
    fileprivate func failedTranscript(_ rec: CloudRecordingSummary) async
        -> TranscriptHealthCache.Health?
    {
        guard FeedbackCenter.shared.mayOffer(.deleteFailed, recordingId: rec.id) else { return nil }
        if let seen = TranscriptHealthCache.health(for: rec.id) { return seen.failed ? seen : nil }
        if let empty = TranscriptHealthCache.Health(row: rec) { return empty }
        guard rec.durationMs >= FeedbackConditions.truncatedMinimumMs else { return nil }
        let cloud = app.cloud
        let orgId = scope
        let id = rec.id
        let rowDuration = rec.durationMs
        let found = FetchedHealth()
        await Deadline.wait(atMost: .seconds(3)) {
            let fetched: RecordingMeta?
            if let orgId {
                fetched = try? await cloud.orgRecordingMeta(orgId: orgId, id: id)
            } else {
                fetched = try? await cloud.recordingMeta(id: id)
            }
            guard let meta = fetched else { return }
            found.set(
                durationMs: max(meta.durationMs, rowDuration), segments: meta.segments)
        }
        guard let health = found.value, health.failed else { return nil }
        return health
    }
}

/// The bounded fetch's answer, handed out of a `@Sendable` closure.
private final class FetchedHealth: @unchecked Sendable {
    private let lock = NSLock()
    private var durationMs: Double = 0
    private var segments: [TranscriptSegment]?

    func set(durationMs: Double, segments: [TranscriptSegment]) {
        lock.lock()
        defer { lock.unlock() }
        self.durationMs = durationMs
        self.segments = segments
    }

    @MainActor var value: TranscriptHealthCache.Health? {
        lock.lock()
        defer { lock.unlock() }
        return segments.map { TranscriptHealthCache.Health(durationMs: durationMs, segments: $0) }
    }
}

/// A recording on the Library's stack, and what it was opened for: `.read`
/// from a row, `.file` or `.share` from the getting-started checklist.
private enum LibrarySection: Hashable {
    case meetings
    case voiceTyping
}

/// The Library's two tabs, Meetings and Voice typing: labels in a row, the
/// shown one blue and semibold over a 2pt blue rule that slides between them,
/// all on a hairline across the page. The rule is one view moved by
/// `matchedGeometryEffect`, so a switch reads as the same marker travelling,
/// not one appearing as the other goes. A tap is light haptic feedback too,
/// like the tab bar's.
private struct LibrarySectionTabs: View {
    @Binding var selection: LibrarySection
    @Namespace private var rule

    var body: some View {
        HStack(spacing: 24) {
            tab("Meetings", .meetings)
            tab("Voice typing", .voiceTyping)
            Spacer(minLength: 0)
        }
        .background(alignment: .bottom) {
            Rectangle().fill(Color(.separator).opacity(0.6)).frame(height: 0.5)
        }
        .sensoryFeedback(.selection, trigger: selection)
        .accessibilityElement(children: .contain)
    }

    private func tab(_ title: LocalizedStringKey, _ value: LibrarySection) -> some View {
        let selected = selection == value
        return Button {
            withAnimation(.spring(response: 0.32, dampingFraction: 0.86)) { selection = value }
        } label: {
            VStack(spacing: 8) {
                Text(title)
                    .font(.parley.subheadline.weight(selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Theme.primary : Color(.secondaryLabel))
                ZStack {
                    // Always laid out, so a tab does not change height on tap.
                    Capsule().fill(.clear).frame(height: 2)
                    if selected {
                        Capsule()
                            .fill(Theme.primary)
                            .frame(height: 2)
                            .matchedGeometryEffect(id: "rule", in: rule)
                    }
                }
            }
            .fixedSize()
            .padding(.top, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}

/// The frames the folder swipe hit-tests against, in `.global` coordinates.
///
/// A class held in `@State` rather than state itself: every visible row writes
/// its frame on every frame of a scroll, and a write here must not rebuild the
/// Library. Nothing draws from it — it is read once, when a drag ends.
private final class SwipeGeometry {
    /// Recording id → that row's frame. A row leaving the screen takes its
    /// entry with it.
    var rows: [String: CGRect] = [:]
    /// The list's visible bounds, which the rows are clipped to.
    var list: CGRect = .zero
    var chipStrip: CGRect?
    var chipsWidth: CGFloat = 0

    /// The chip strip, while it has more chips than width and so scrolls on a
    /// horizontal drag of its own. A fitting strip is just more of the page.
    var scrollingChipStrip: CGRect? {
        guard let chipStrip, chipsWidth > chipStrip.width + 0.5 else { return nil }
        return chipStrip
    }
}

/// The chip row's name alert: a new folder, or a new name for one that exists.
private enum FolderNaming {
    case create
    case rename(CloudFolder)

    var title: Text {
        switch self {
        case .create: Text("New folder")
        case .rename: Text("Rename folder")
        }
    }

    /// Only an existing folder has a note to edit; a new one starts without.
    var editsNote: Bool {
        if case .rename = self { return true }
        return false
    }

    var confirmLabel: LocalizedStringKey {
        switch self {
        case .create: "Create"
        case .rename: "Save"
        }
    }
}

/// A "Move to organization" waiting on its confirmation: the dialog needs both
/// halves, the recording to move and the organization it is going to.
private struct PendingOrgMove {
    let recording: CloudRecordingSummary
    let org: CloudOrg
}

/// A page on the Library's stack over the overview.
private enum LibraryRoute: Hashable {
    /// The full list, opened on a folder (`nil` = everything). The page shown
    /// is `folderFilter`, which the chips go on changing; the folder here is
    /// only where it was opened.
    case recordings(folder: String?)
    case recording(OpenedRecording)
    /// A meeting draft's read-only page, by id.
    case draft(String)
    /// Every 會議草稿, from the overview's 查看全部.
    case drafts
    /// Every folder in the scope, from 資料夾's 查看全部.
    case folders

    var isFullList: Bool {
        if case .recordings = self { return true }
        return false
    }
}

private struct OpenedRecording: Hashable {
    let id: String
    /// nil = personal scope.
    let orgId: String?
    let intent: RecordingDetailView.Intent
    /// Opened from the checklist's own action, so the guide bar is up even on
    /// a recording that is not the only one.
    var guided = false
    /// Opened because its meeting just ended, so the result page carries that
    /// meeting's filing suggestion (`TabRouter.endedMeeting`).
    var endedMeeting = false
}

/// The getting-started checklist: four plain rows, each ticked only by the real
/// event (see `GettingStartedStore`), never by a tap on the row.
///
/// Demoted in onboarding v2. The rows used to be doors — a chevron each,
/// opening the newest recording "to file it" or "to share it" — and the owner's
/// verdict was that the list ticked but the recording it opened never said what
/// to do. The teaching now happens on the recording (`GuideBar`); the list is
/// the scoreboard. So the rows keep their ticks and titles and lose their
/// actions, and the header carries the one way in: walk through the sample, or
/// continue the lap already started.
///
/// Rows, hairlines and text, no card: the page is white and the list is part
/// of it. The one colour is the system green on a done item's check — "this
/// is fine" in the platform's own words — and the tint on what can be tapped.
struct GettingStartedList: View {
    enum Action {
        /// 用範例錄音走一遍 — nothing recorded yet.
        case walkThrough
        /// 繼續 → — back into the lap recording.
        case continueLap
        /// A build without the sample and nothing to continue.
        case none
    }

    let state: GettingStartedState
    let action: Action
    /// The sample's "Transcribing…" moment is up.
    let transcribing: Bool
    let walkThrough: () -> Void
    let continueLap: () -> Void
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Do one lap, five minutes")
                    .font(.parley.subheadlineEmphasized)
                    .foregroundStyle(Color(.label))
                Text(verbatim: "\(state.done) / \(GettingStartedState.total)")
                    .font(.parley.caption.monospacedDigit())
                    .foregroundStyle(Color(.secondaryLabel))
                    .accessibilityLabel(
                        Text("\(state.done) of \(GettingStartedState.total) done"))
                Spacer(minLength: 8)
                Button("Not now", action: dismiss)
                    .font(.parley.footnote)
                    .buttonStyle(.borderless)
            }
            headerAction
                .padding(.top, 6)
                .padding(.bottom, 10)
            ForEach(GettingStartedStep.allCases, id: \.self) { step in
                Rectangle()
                    .fill(Color(.separator))
                    .frame(height: 0.5)
                row(step)
            }
        }
    }

    @ViewBuilder
    private var headerAction: some View {
        if transcribing {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Transcribing…")
                    .font(.parley.footnote)
                    .foregroundStyle(Color(.secondaryLabel))
            }
            .accessibilityElement(children: .combine)
        } else {
            switch action {
            case .walkThrough:
                Button(action: walkThrough) {
                    Text("Walk through it with the sample recording")
                        .font(.parley.subheadlineEmphasized)
                }
                .buttonStyle(.borderless)
            case .continueLap:
                Button(action: continueLap) {
                    Text("Continue →")
                        .font(.parley.subheadlineEmphasized)
                }
                .buttonStyle(.borderless)
            case .none:
                EmptyView()
            }
        }
    }

    private func row(_ step: GettingStartedStep) -> some View {
        let done = state[step]
        return HStack(alignment: .center, spacing: 12) {
            Image(systemName: done ? "checkmark.circle.fill" : "circle")
                .font(.parley.body)
                .foregroundStyle(done ? Theme.success : Color(.tertiaryLabel))
                .accessibilityHidden(true)
            Text(title(step))
                .font(.parley.subheadline)
                .foregroundStyle(done ? Color(.secondaryLabel) : Color(.label))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
        .accessibilityValue(done ? Text("Done") : Text(verbatim: ""))
    }

    private func title(_ step: GettingStartedStep) -> LocalizedStringKey {
        switch step {
        case .recorded: return "Record your first meeting"
        case .filed: return "Put it in a folder"
        case .replayed: return "Replay: tap a line to jump"
        case .sharedToAI: return "Share it with your AI"
        }
    }
}

/// A recording is separated from the next one by **whitespace and nothing else**
/// — no hairline, no card, no fill. Both of the things that used to be here were
/// a way of drawing a boundary the eye does not need: a row is already a title
/// over a snippet over a meta line, and the gap between two of them says where
/// one stops.
///
/// So all this modifier does is set the gutter and take the system furniture
/// away. The gap is `spacing`, below; the horizontal inset lines the row up with
/// the folder chips and the navigation title above it.
private struct RecordingRow: ViewModifier {
    /// The gap between two rows. It is the list's row spacing and not the
    /// rows' vertical insets, because a cell's insets are part of the cell: a
    /// swipe that started in them opened that row's actions, where the gap
    /// between two recordings is page, and a swipe there switches folder. With
    /// the gap outside every cell the whitespace is the same and nothing owns
    /// it. Lists that carry these rows set `.listRowSpacing(Self.spacing)`.
    static let spacing: CGFloat = 28

    func body(content: Content) -> some View {
        content
            .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

/// How far a download has got, in the width of a glyph.
///
/// Hand-drawn rather than a `ProgressView` because `.circular` on iOS is an
/// indeterminate spinner — it says "something is happening" where the whole
/// point here is *how much* has happened — and the linear style is a bar that
/// cannot sit in a row of glyphs without pushing the date around. Two circles
/// and a trim is the whole thing.
///
/// Shared with the recording screen's toolbar, so a download watched from the
/// library and the same download watched from inside the recording are the same
/// mark at two sizes.
///
/// Blue, unlike its neighbours, because this is the one state on the row that is
/// happening right now.
struct DownloadRing: View {
    let fraction: Double
    var size: CGFloat = 12

    var body: some View {
        Circle()
            .stroke(Color(.quaternaryLabel), lineWidth: 2)
            .overlay {
                Circle()
                    // Never quite zero: a ring with nothing drawn on it reads as
                    // a placeholder rather than as a download that has just
                    // started.
                    .trim(from: 0, to: max(0.02, min(1, fraction)))
                    .stroke(Theme.primary, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    // 12 o'clock, filling clockwise, the way every other
                    // progress ring on the phone reads.
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: size, height: size)
            .accessibilityLabel("Downloading")
            .accessibilityValue(Text(fraction.formatted(.percent.precision(.fractionLength(0)))))
    }
}

/// Desktop HistoryCard, phone-sized: type badge, title, date, snippet,
/// duration/speakers/findings meta row.
private struct RecordingCard: View {
    let summary: CloudRecordingSummary
    /// Where this recording's audio is. The row is the only place in the app
    /// that answers this without being asked, which is the point: "can I play
    /// this on the train" is a property of the library, not of one recording.
    var audio: AudioDownloadState = .absent

    /// The title with where it came from, then one line: when the meeting
    /// was and how many people spoke (`RecordingMetaLine`, the desktop list's
    /// facts), and at the end where the audio is, which the row's download
    /// swipe acts on. No transcript snippet, duration, folder or findings.
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // On the title's first line when the title wraps to two.
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                badge
                Text(
                    verbatim: summary.title.isEmpty
                        ? String(localized: "Untitled recording") : summary.title)
                    .font(.parley.subheadlineEmphasized)
                    .lineLimit(2)
            }
            HStack(spacing: 10) {
                RecordingMetaLine(summary: summary)
                Spacer(minLength: 0)
                audioIndicator
                    .font(.parley.caption2)
                    .foregroundStyle(Color(.secondaryLabel))
                    .lineLimit(1)
            }
        }
    }

    /// The last thing on the meta line: a phone glyph when the audio is here, a
    /// progress ring while it is arriving, and nothing at all otherwise.
    ///
    /// `tertiaryLabel`, the same weight as the clock beside it. It is a fact
    /// worth having on the row and never worth reading first — blue would claim
    /// it can be tapped, and this cannot.
    ///
    /// The failure is words rather than a glyph, because a red glyph in a
    /// four-glyph row is unreadable. The retry itself is the leading swipe or the
    /// context menu: a button inside a `NavigationLink`'s label cannot be tapped
    /// on its own, so a tappable "Retry" here would be a lie.
    @ViewBuilder
    private var audioIndicator: some View {
        switch audio {
        case .local:
            Image(systemName: "iphone")
                .foregroundStyle(Color(.tertiaryLabel))
                .accessibilityLabel("On this phone")
        case .downloading(let fraction):
            DownloadRing(fraction: fraction)
        case .failed:
            Text("Download failed · Retry")
                .foregroundStyle(Color(.secondaryLabel))
                .fixedSize()
        case .absent:
            EmptyView()
        }
    }

    /// Where the recording came from, as a glyph (`RecordingSourceIcon`):
    /// the waveform for live, the upload mark for a file. The bundled sample
    /// also says 範例, since it is neither the user's meeting nor their file.
    @ViewBuilder
    private var badge: some View {
        RecordingSourceIcon(source: summary.source)
            .font(.parley.footnote)
        if SampleManifest.isSample(id: summary.id) {
            Text("SAMPLE")
                .font(.parley.caption2.weight(.semibold))
                .foregroundStyle(Color(.secondaryLabel))
        }
    }
}

#if DEBUG
    /// One of each audio state across the three fixtures, for the card previews.
    /// The running app reads this from `AudioDownloadModel`, which needs a store
    /// and a session — neither of which a preview has.
    private func previewAudioState(_ id: String) -> AudioDownloadState {
        switch id {
        case ScreenshotDemo.recordings[0].id: return .local
        case ScreenshotDemo.recordings[1].id: return .downloading(0.45)
        default: return .absent
        }
    }

    /// The list the fixtures would produce. `LibraryView` itself only answers
    /// from `ScreenshotDemo` when the app is launched with `-ParleyDemo`, which
    /// a preview can't do, so the cards are rendered here through the same
    /// `RecordingRow` treatment the real list uses.
    #Preview("Library — cards") {
        NavigationStack {
            List {
                ForEach(ScreenshotDemo.recordings) { rec in
                    NavigationLink {
                        EmptyView()
                    } label: {
                        // The three audio states side by side, which is the one
                        // thing a preview can show that a screenshot can't: the
                        // first row is on the phone, the second is arriving, the
                        // third is cloud-only.
                        RecordingCard(
                            summary: rec,
                            audio: previewAudioState(rec.id))
                    }
                    .modifier(RecordingRow())
                }
            }
            .listStyle(.plain)
            .listRowSpacing(RecordingRow.spacing)
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .navigationTitle("Library")
        }
    }

    #Preview("Library — cards, dark") {
        NavigationStack {
            List {
                ForEach(ScreenshotDemo.recordings) { rec in
                    RecordingCard(
                        summary: rec,
                        audio: previewAudioState(rec.id))
                        .modifier(RecordingRow())
                }
            }
            .listStyle(.plain)
            .listRowSpacing(RecordingRow.spacing)
            .scrollContentBackground(.hidden)
            .background(Theme.background)
        }
        .preferredColorScheme(.dark)
    }

    /// Signed out, which is where a bare `AppState()` lands: the unavailable
    /// state and the toolbar, live.
    #Preview("Library — signed out") {
        LibraryView()
            .environmentObject(AppState())
            .environmentObject(AudioDownloadModel())
            .environmentObject(TabRouter())
    }
#endif

/// A draft row that opens the draft's read-only page — with, on 即將開始的會議,
/// a 開始 at its trailing edge for a quick start: beside the link, not inside
/// it, so a tap on 開始 never also opens the page.
private struct NavigationLinkRow: View {
    let id: String
    let row: DraftRow
    let onStart: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            NavigationLink(value: LibraryRoute.draft(id)) { row }
                .buttonStyle(.plain)
            if let onStart { DraftStartButton(action: onStart) }
        }
    }
}

/// `LibraryView`'s split confirmation: the same `.confirmationDialog` style
/// the library uses for its other questions, with a plain (not destructive)
/// confirm button — splitting loses nothing.
private struct SplitConfirmation: ViewModifier {
    @Binding var picked: RecordingImporter.Picked?
    let title: (RecordingImporter.Picked) -> String
    let message: (RecordingImporter.Picked) -> String
    let confirm: (RecordingImporter.Picked) -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog(
            picked.map { Text(verbatim: title($0)) } ?? Text(verbatim: ""),
            isPresented: Binding(
                get: { picked != nil },
                set: { if !$0 { picked = nil } }),
            titleVisibility: .visible,
            presenting: picked
        ) { picked in
            Button(String(localized: "Upload in \(picked.parts) parts")) { confirm(picked) }
            Button("Cancel", role: .cancel) {}
        } message: { picked in
            Text(verbatim: message(picked))
        }
    }
}
