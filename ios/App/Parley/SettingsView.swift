import ParleyKit
import SwiftUI

/// Settings — phone-sized mirror of the desktop Settings window's cloud
/// sections: account (sign in/out), default save location, appearance, and the
/// hosted quota bars. Provider/transcription config stays desktop-side: the
/// phone rides the hosted providers with the account token (design doc D6).
struct SettingsView: View {
    @EnvironmentObject private var app: AppState
    /// What the phone is holding. Read here for the size row; written by the
    /// library's download actions.
    @EnvironmentObject private var downloads: AudioDownloadModel
    /// Only for the microphone-window rows: how long the keyboard's mic stays
    /// ready is settings, but *whether it is open right now* is live state that
    /// belongs to the thing holding it.
    @ObservedObject private var dictation = DictationCoordinator.shared
    /// For "Show the getting-started list again", which ends on the Library.
    @EnvironmentObject private var router: TabRouter
    /// The keyboard's typing panes. Read once here and written straight through
    /// to the App Group's defaults, which is where the extension looks for them
    /// on every appearance — there is no live binding across a process boundary.
    @State private var enabled = TypingKeyboards.enabled()
    /// The cleanup pass after dictation: off, tidy or concise. Bound here,
    /// read raw by the coordinator: both sides are `UserDefaults.standard`, and
    /// the coordinator has to be able to answer this in the background with no
    /// view alive. The old on/off switch is folded into this key at launch
    /// (`PolishStyle.migrateLegacySetting`), so the default here is only ever
    /// what someone who never touched either setting sees.
    @AppStorage(DictationCoordinator.polishKey) private var polishStyle = PolishStyle.default
    /// Whether a recording made here keeps its audio after uploading. Read raw
    /// out of the same defaults by `MeetingUploader`, which has no view alive
    /// when it has to decide — see `LocalAudioStore.keepsAudioOnPhone`, which is
    /// where the `true` default is stated for both readers.
    @AppStorage(LocalAudioStore.keepAudioKey) private var keepAudioOnPhone = true
    @State private var showRemoveAudioConfirmation = false
    /// "Keep voice typing history". Bound here, read raw by the store on every
    /// write (`DictationHistoryStore.isEnabled`) — the coordinator keeps a
    /// session with no view alive.
    @AppStorage(DictationHistoryStore.enabledKey) private var keepDictationHistory = true
    @ObservedObject private var dictationHistory = DictationHistory.shared
    @State private var showClearHistoryConfirmation = false
    /// Pushes 常用資訊 when the keyboard's saved-info panel links to it.
    @State private var showSavedInfo = false
    @State private var path: [SettingsPage] = []
    @State private var showResetZhuyinConfirmation = false
    @State private var personalFolders: [CloudFolder] = []
    @State private var orgFolders: [String: [CloudFolder]] = [:]
    @State private var showDeleteConfirmation = false
    @State private var deletingAccount = false
    @State private var deleteAccountError: String?
    /// Settings › Feedback & diagnostics. Read raw by `FeedbackCenter`, which
    /// decides about a crash with no view alive; the `true` default is stated
    /// in both places because `@AppStorage` cannot share one.
    @AppStorage(FeedbackCenter.autoSendCrashReportsKey) private var autoSendCrashReports = true
    /// The queued recording the `sync_failed` prompt is about, if one is stuck
    /// and may be asked about. Found when the screen appears and latched —
    /// see `findStuckUpload`.
    @State private var stuckUpload: MeetingUploader.StuckUpload?
    #if DEBUG
        @State private var devToken = ""
    #endif

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                TabPageHeader("Settings")
                ScrollViewReader { _ in
                    SettingsPageScroll(topPadding: 8) {
                        // Four groups, in the order people come looking: who is
                        // signed in, where recordings go, how the app behaves,
                        // and help. Everything that only matters once in a while
                        // — organizations, usage, sign out, delete — is behind
                        // the account row on a page of its own.
                        accountSection
                        // Sync reads only on-device state, so the group stays
                        // while offline — that is exactly when someone needs to
                        // see that a finished recording is queued rather than lost.
                        if app.hasAccount {
                            recordingsSection
                        }
                        generalSection
                        // Outside every gate: a report can be sent signed out —
                        // someone whose sign-in is what broke is exactly who needs
                        // to be able to send one.
                        supportSection
                        #if DEBUG
                            debugSection
                        #endif
                    }
                    // The keyboard's saved-info panel linking here
                    // (`SettingsLinkInbox`). Taken, so it is acted on once.
                    .onReceive(SettingsLinkInbox.shared.$request) { request in
                        guard request != nil, let link = SettingsLinkInbox.shared.take() else { return }
                        switch link {
                        case .snippets: showSavedInfo = true
                        }
                    }
                    #if DEBUG
                        .onReceive(ScreenshotDemo.shared.$focusKeyboardSection) { focus in
                            if focus { path = [.voiceTyping] }
                        }
                        .onReceive(ScreenshotDemo.shared.$releaseNotesTab) { tab in
                            if let tab { path = [.releaseNotes(tab)] }
                        }
                        .onReceive(ScreenshotDemo.shared.$pressResetChecklist) { press in
                            guard press else { return }
                            // A beat on Settings first, the way a person gets there.
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(600))
                                showGettingStartedAgain()
                            }
                        }
                    #endif
                }
            }
            .background(Theme.background)
            // The title is the page's own (`TabPageHeader`, as on every tab);
            // it stays for VoiceOver and the back button of the pages pushed
            // from here, which bring their bar back.
            .navigationTitle("Settings")
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: SettingsPage.self) { page in
                switch page {
                case .voiceTyping: voiceTypingPage
                case .account: accountPage
                case .releaseNotes(let tab): releaseNotesPage(tab)
                }
            }
            .navigationDestination(isPresented: $showSavedInfo) { SavedInfoView() }
            .task { await loadFolders() }
            .task { findStuckUpload() }
            .onChange(of: app.pendingUploadCount) { _, count in
                if count == 0 { stuckUpload = nil }
            }
            // The store is a directory, so its size is only ever as fresh as the
            // last time someone asked. Arriving on this screen is that moment.
            .task { downloads.refreshSize() }
            .confirmationDialog(
                "Remove the audio kept on this phone?",
                isPresented: $showRemoveAudioConfirmation, titleVisibility: .visible
            ) {
                Button("Remove all", role: .destructive) {
                    downloads.removeAllDownloads()
                }
            } message: {
                Text("The recordings themselves stay in the cloud. You can download the audio again whenever you need it.")
            }
        }
    }

    /// Settings' pushed pages. A value rather than a flag so the screenshot
    /// route can open one without a tap. `releaseNotes` carries the tab to
    /// open on; `nil` is the default (`ReleaseNotesBundle.defaultTab`).
    enum SettingsPage: Hashable {
        case voiceTyping, account
        case releaseNotes(ReleaseNotesBundle.Tab?)
    }

    /// Settings › What's New. In DEBUG, `-ParleyDemoAppVersion <v>` lists the
    /// notes as that version would, so a note committed for the next release
    /// can be reviewed on today's build.
    private func releaseNotesPage(_ tab: ReleaseNotesBundle.Tab?) -> some View {
        var version = AnnouncementStore.appVersion
        #if DEBUG
            if let demo = UserDefaults.standard.string(forKey: "ParleyDemoAppVersion") {
                version = demo
            }
        #endif
        return ReleaseNotesView(appVersion: version, tab: tab)
    }

    /// Settings › Voice typing: the keyboard, the microphone window, what was
    /// dictated, the typing panes and saved info. Same page and cards as the
    /// root (`SettingsPageScroll`), so it reads as more of Settings rather than
    /// a different kind of screen.
    private var voiceTypingPage: some View {
        SettingsPageScroll {
            if app.hasAccount {
                dictationSection
                micWindowSection
            }
            // Also shown signed out while anything is kept: the history is on
            // this phone, not in the account, and signing out must not strand
            // the only switch that clears it.
            if app.hasAccount || !dictationHistory.entries.isEmpty {
                dictationHistorySection
            }
            keyboardsSection
        }
        .navigationTitle("Voice typing")
        .navigationBarTitleDisplayMode(.inline)
        // Here rather than on the root: a dialog belongs to the screen whose
        // button raised it, and the root is not on screen while this is.
        .confirmationDialog(
            "Clear voice typing history?",
            isPresented: $showClearHistoryConfirmation, titleVisibility: .visible
        ) {
            Button("Clear all", role: .destructive) {
                dictationHistory.clearAll()
            }
        } message: {
            Text("Everything you have dictated is removed from this phone. This can't be undone.")
        }
    }

    // MARK: account

    /// Who is signed in, as one row that opens the account page — or, with
    /// no account to show, the reason why and what to do about it.
    private var accountSection: some View {
        SettingsGroup {
            if let user = app.user {
                NavigationLink(value: SettingsPage.account) {
                    HStack(spacing: 12) {
                        avatar(user)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: user.name ?? user.email).font(.parley.bodyEmphasized)
                            Text(verbatim: accountSubtitle(user)).font(.parley.caption)
                                .foregroundStyle(Color(.secondaryLabel))
                                .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
            } else if app.hasAccount {
                // Signed in, but `me()` hasn't come back — offline, or the
                // server is unreachable. The session is deliberately kept, so
                // say that instead of showing a sign-in button that implies the
                // account is gone.
                unreachableAccountRow
            } else {
                signInForm
            }
        }
    }

    /// The email, and the organization — or how many, when there are several —
    /// enough to tell two accounts apart without opening the page.
    private func accountSubtitle(_ user: CloudUser) -> String {
        switch app.orgs.count {
        case 0: return user.email
        case 1: return "\(user.email) · \(app.orgs[0].name)"
        default: return "\(user.email) · " + String(localized: "\(app.orgs.count) organizations")
        }
    }

    /// Settings › Account: the organizations, this period's usage, and the two
    /// ways out. None of it is something a person adjusts; it is looked at now
    /// and then, so it no longer takes the top of Settings.
    private var accountPage: some View {
        SettingsPageScroll {
            if let user = app.user {
                // Who this is, on the page itself rather than in a card: it
                // is the page's subject, not a setting. Leading-aligned with
                // the cards' outer edge.
                HStack(spacing: 12) {
                    avatar(user)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: user.name ?? user.email).font(.parley.bodyEmphasized)
                        Text(verbatim: user.email).font(.parley.caption)
                            .foregroundStyle(Color(.secondaryLabel))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 4)
                if !app.orgs.isEmpty {
                    SettingsGroup(header: "Organizations") {
                        ForEach(Array(app.orgs.enumerated()), id: \.element.id) { index, org in
                            if index > 0 { SettingsDivider() }
                            HStack {
                                Label(org.name, systemImage: "person.2")
                                    .labelStyle(SettingsIconLabelStyle())
                                Spacer()
                                Text(verbatim: roleLabel(org.role))
                                    .font(.parley.caption)
                                    .foregroundStyle(Color(.secondaryLabel))
                            }
                            .settingsRow()
                        }
                    }
                }
                usageSection
                SettingsGroup {
                    Button("Sign out", role: .destructive) {
                        Task { await app.signOut() }
                    }
                    .buttonStyle(SettingsRowButtonStyle())
                    SettingsDivider()
                    Button("Delete account", role: .destructive) {
                        showDeleteConfirmation = true
                    }
                    .buttonStyle(SettingsRowButtonStyle())
                    .disabled(deletingAccount)
                    if let deleteAccountError {
                        SettingsDivider()
                        Text(verbatim: deleteAccountError)
                            .font(.parley.caption)
                            .foregroundStyle(Theme.destructive)
                            .settingsRow()
                    }
                }
            }
        }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
        // Signing out or deleting leaves nothing for this page to show.
        .onChange(of: app.user == nil) { _, gone in
            if gone { path.removeAll { $0 == .account } }
        }
        .confirmationDialog(
            "Delete your account permanently?", isPresented: $showDeleteConfirmation,
            titleVisibility: .visible
        ) {
            Button("Delete my account and personal data", role: .destructive) {
                Task { await deleteAccount() }
            }
        } message: {
            Text("This permanently removes your Parley account, personal recordings, transcripts, folders, and usage data. Organizations you still own have to be transferred or deleted first.")
        }
    }

    /// Where a finished recording goes, whether its audio stays here, and
    /// whether it has got there yet — one question, so one group.
    private var recordingsSection: some View {
        SettingsGroup(header: "Recordings") {
            if app.signedIn {
                LabeledContent {
                    Picker("Default save location", selection: destinationBinding) {
                        Text("Personal").tag("personal")
                        ForEach(personalFolders.filter { $0.orgId == nil }) { f in
                            Text("Personal · \(f.name)").tag("personal:\(f.id)")
                        }
                        ForEach(app.orgs) { org in
                            Text(verbatim: org.name).tag("org:\(org.id)")
                            ForEach(orgFolders[org.id] ?? []) { f in
                                Text(verbatim: "\(org.name) · \(f.name)").tag("org:\(org.id):\(f.id)")
                            }
                        }
                    }
                    .settingsMenuPicker()
                } label: {
                    Text("Default save location")
                }
                .settingsRow()
                SettingsDivider()
            }
            keepAudioRows
            SettingsDivider()
            syncRows
        }
    }

    /// The last row of 錄音: whether every recording has reached the cloud.
    /// While some are waiting, the row says how many, why they are safe and
    /// offers the retry. Only the icon is orange: one mark that something
    /// needs attention, while the retry is the app's tint like every other
    /// action here.
    @ViewBuilder
    private var syncRows: some View {
        if app.pendingUploadCount > 0 {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: "icloud.and.arrow.up")
                    .font(.parley.body)
                    .foregroundStyle(Theme.warning)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(app.pendingUploadCount) recordings waiting to sync")
                    Text("Recordings stay on this phone until they sync.")
                        .font(.parley.caption)
                        .foregroundStyle(Color(.secondaryLabel))
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Button("Retry") {
                    Task { await app.retryUploadsNow() }
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(Text("Retry sync now"))
            }
            .settingsRow()
            if let stuckUpload {
                SettingsDivider()
                FeedbackPromptCard(
                    trigger: .syncFailed,
                    recordingId: stuckUpload.id,
                    text: Text("This recording keeps failing to sync."),
                    send: {
                        self.stuckUpload = nil
                        sendSyncReport(stuckUpload)
                    },
                    close: { self.stuckUpload = nil })
                .padding(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 12))
            }
        } else {
            LabeledContent("Sync") {
                Label("Everything is synced", systemImage: "checkmark.icloud")
                    .labelStyle(.titleAndIcon)
                    .foregroundStyle(Color(.secondaryLabel))
            }
            .settingsRow()
        }
    }

    /// The app itself: the voice keyboard, what it learns and types for you,
    /// the theme, the language.
    ///
    /// Settings goes two levels deep at most, so the personal dictionary and
    /// 常用資訊 are rows here rather than links inside the voice typing page.
    private var generalSection: some View {
        SettingsGroup(header: "General") {
            // Everything about the keyboard and dictation is one row here and
            // its own page behind it. Always shown: the keyboards need no
            // account.
            NavigationLink(value: SettingsPage.voiceTyping) {
                Text("Voice typing")
            }
            .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
            SettingsDivider()
            // Fills itself from dictation, which needs the account.
            if app.hasAccount {
                NavigationLink {
                    PersonalDictionaryView()
                } label: {
                    Text("Personal dictionary")
                }
                .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
                SettingsDivider()
            }
            // 常用資訊: the name, numbers, addresses and IDs the keyboard types
            // with one tap. Needs neither an account nor the network.
            NavigationLink {
                SavedInfoView()
            } label: {
                Text("Saved info")
            }
            .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
            SettingsDivider()
            // The whole library to an AI over the cloud MCP — the account's
            // recordings, so only with one (#810).
            if app.hasAccount {
                NavigationLink {
                    ConnectAIView()
                } label: {
                    Text("Connect AI")
                }
                .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
                SettingsDivider()
            }
            LabeledContent {
                Picker("Appearance", selection: $app.themeRaw) {
                    ForEach(AppTheme.allCases) { t in
                        Text(verbatim: t.label).tag(t.rawValue)
                    }
                }
                .settingsMenuPicker()
            } label: {
                Text("Appearance")
            }
            .settingsRow()
            SettingsDivider()
            languageRow
        }
    }

    /// `sync_failed`: the oldest queued recording that has failed three times
    /// running or waited a day, if it may still be asked about. Latched on
    /// appearing rather than recomputed per render, because going on screen is
    /// what spends the prompt's one showing for that recording.
    private func findStuckUpload() {
        guard stuckUpload == nil else { return }
        stuckUpload = MeetingUploader.stuckUploads().first {
            FeedbackCenter.shared.mayOffer(.syncFailed, recordingId: $0.id)
        }
    }

    private func sendSyncReport(_ stuck: MeetingUploader.StuckUpload) {
        let context = FeedbackDiagnostics.Context(
            recordingId: stuck.id, recordingDurationMs: Int(stuck.durationMs),
            transcriptSegments: stuck.segmentCount,
            syncLastError: stuck.lastError)
        Task {
            await FeedbackCenter.shared.send(.syncFailed, recordingId: stuck.id, context: context)
        }
    }

    // MARK: feedback & diagnostics

    /// 「回饋與診斷」: the in-app report (which replaced the old "Support &
    /// feedback" link to the website — the FAQ that link led to is inside the
    /// report sheet now) and the one standing choice about what leaves the
    /// phone without a tap. The footnote is the whole of what a crash report
    /// is, stated where the switch is rather than in a policy page.
    /// Help, and the facts about the app: a report, the crash switch, the
    /// onboarding again, the Mac app, the privacy policy, the version.
    private var supportSection: some View {
        SettingsGroup(header: "Support") {
            // What changed in each version, and the Feature guide beside it.
            NavigationLink(value: SettingsPage.releaseNotes(nil)) {
                Text("What's New")
            }
            .buttonStyle(SettingsRowButtonStyle(kind: .navigation))
            SettingsDivider()
            Button("Report a problem") {
                FeedbackCenter.shared.presentReport(.manual)
            }
            .buttonStyle(SettingsRowButtonStyle())
            SettingsDivider()
            Toggle("Send crash reports automatically", isOn: $autoSendCrashReports)
                .settingsRow()
            SettingsDivider()
            // The whole first-run wizard again, from the welcome — the
            // desktop's "Re-run onboarding". It ends where the first run did,
            // so "Try the sample" lands on a fresh getting-started lap.
            Button("Re-run onboarding") {
                rerunOnboarding()
            }
            .buttonStyle(SettingsRowButtonStyle())
            SettingsDivider()
            Link("Parley for Mac", destination: URL(string: "https://parley.tw")!)
                .buttonStyle(SettingsRowButtonStyle())
            SettingsDivider()
            Link("Privacy Policy", destination: URL(string: "https://parley.tw/privacy/")!)
                .buttonStyle(SettingsRowButtonStyle())
            SettingsDivider()
            LabeledContent("Version", value: Bundle.main.shortVersion)
                .settingsRow()
        }
    }

    @ViewBuilder
    private var unreachableAccountRow: some View {
        Label(
            "Can't reach the server right now. Account details refresh automatically.",
            systemImage: "wifi.exclamationmark"
        )
        .font(.parley.subheadline)
        .foregroundStyle(Theme.warning)
        .settingsRow()
        SettingsDivider()
        Button("Refresh") {
            Task { await app.refreshSession() }
        }
        .buttonStyle(SettingsRowButtonStyle())
        SettingsDivider()
        Button("Sign out", role: .destructive) {
            Task { await app.signOut() }
        }
        .buttonStyle(SettingsRowButtonStyle())
    }

    /// One button → the hosted `/sign-in` page (email+password / Google /
    /// Apple, all on our origin). The app never renders credential fields.
    ///
    /// A plain row button, tinted text — the platform's own shape for an
    /// action in a settings list — with what it opens captioned under it. The
    /// filled gradient slab this used to be belonged on the onboarding screen,
    /// where the same action really is the only thing on the page; in here it
    /// was a banner.
    @ViewBuilder
    private var signInForm: some View {
        Button {
            app.signIn()
        } label: {
            HStack(spacing: 8) {
                if app.signingIn { ProgressView().controlSize(.mini) }
                Text("Sign in or create an account")
                    .font(.parley.bodyEmphasized)
            }
        }
        .buttonStyle(SettingsRowButtonStyle())
        .disabled(app.signingIn)
        VStack(alignment: .leading, spacing: 6) {
            if let err = app.signInError {
                Text(verbatim: err).font(.parley.caption).foregroundStyle(Theme.destructive)
            }
            Text("Opens Parley's sign-in page — email and password, Google, and Apple. Once you're in you get live transcription with no API key, plus recording and transcript sync.")
                .font(.parley.caption)
                .foregroundStyle(Color(.secondaryLabel))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, SettingsMetrics.rowInset)
        .padding(.bottom, 12)
    }

    /// The initial on a system fill — a grouped list's own way of standing an
    /// avatar in for a photo, rather than a punched-out hole in a tinted row.
    private func avatar(_ user: CloudUser) -> some View {
        Circle()
            .fill(Color(.tertiarySystemFill))
            .frame(width: 40, height: 40)
            .overlay(
                Text(String((user.name ?? user.email).prefix(1)).uppercased())
                    .font(.parley.callout.weight(.semibold))
                    .foregroundStyle(Color(.label)))
    }

    private func roleLabel(_ role: String?) -> String {
        switch role {
        case "owner": return String(localized: "Owner")
        case "admin": return String(localized: "Admin")
        default: return String(localized: "Member")
        }
    }

    // MARK: recordings

    /// Where the audio goes, under where the recording goes.
    ///
    /// In this section rather than one of its own because it answers the same
    /// question the picker above it does — where a finished recording ends up —
    /// and the honest answer since the phone started keeping audio is "the cloud,
    /// and here". The explanation is a caption under the toggle rather than the
    /// group's footer, which belongs to the group as a whole.
    ///
    /// The size row is hidden at zero, so a phone that keeps nothing never shows
    /// a "0 bytes" row with a Remove all button under it that does nothing.
    @ViewBuilder
    private var keepAudioRows: some View {
        VStack(alignment: .leading, spacing: 4) {
            Toggle("Keep audio on this phone", isOn: $keepAudioOnPhone)
            Text("Recordings made here stay on the phone so you can play them back. Recordings from other devices are downloaded when you ask.")
                .font(.parley.caption)
                .foregroundStyle(Color(.secondaryLabel))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)
        .settingsRow()
        if downloads.storedBytes > 0 {
            // One row: what is kept and the way to clear it. At "0 bytes" the
            // row does not exist at all.
            SettingsDivider()
            HStack {
                Text("Downloaded audio · \(downloads.storedSizeLabel)")
                Spacer()
                // The app's tint, like every other action on this page: the
                // red is kept for the confirmation, where the removal happens.
                Button("Remove all") {
                    showRemoveAudioConfirmation = true
                }
                .buttonStyle(.borderless)
            }
            .settingsRow()
        }
    }

    /// Same serialization the desktop picker uses internally:
    /// `personal` / `personal:<folderId>` / `org:<orgId>` / `org:<orgId>:<folderId>`.
    private var destinationBinding: Binding<String> {
        Binding(
            get: {
                let d = app.defaultSave
                if d.isOrg, let orgId = d.orgId {
                    return d.folderId.map { "org:\(orgId):\($0)" } ?? "org:\(orgId)"
                }
                return d.folderId.map { "personal:\($0)" } ?? "personal"
            },
            set: { raw in
                let parts = raw.split(separator: ":").map(String.init)
                if parts.first == "org", parts.count >= 2 {
                    app.defaultSave = SaveDestination(
                        scope: "org", orgId: parts[1],
                        folderId: parts.count > 2 ? parts[2] : nil)
                } else {
                    app.defaultSave = SaveDestination(
                        scope: "personal", orgId: nil,
                        folderId: parts.count > 1 ? parts[1] : nil)
                }
                // Choosing a real home for every recording to come — a folder
                // or an organization, not the personal root — is filing.
                if app.defaultSave != .personalRoot {
                    GettingStartedStore.shared.mark(.filed)
                }
            })
    }

    // MARK: usage

    @ViewBuilder
    private var usageSection: some View {
        if let quota = app.quota {
            SettingsGroup(header: "Usage (this period)") {
                quotaBar(
                    label: String(localized: "Transcription hours"),
                    used: (quota.sttSecondsUsed ?? 0) / 3600,
                    limit: (quota.sttSecondsLimit ?? 0) / 3600,
                    unit: String(localized: "hr", comment: "Short unit for hours, e.g. 2.5 / 10 hr"))
                SettingsDivider()
                quotaBar(
                    label: String(localized: "AI credits"),
                    used: quota.llmCreditsUsed ?? 0,
                    limit: quota.llmCreditsLimit ?? 0,
                    unit: String(localized: "credits"))
            }
        }
    }

    private func quotaBar(label: String, used: Double, limit: Double, unit: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(verbatim: label).font(.parley.subheadlineEmphasized)
                Spacer()
                Text(verbatim: String(format: "%.1f / %.0f %@", used, limit, unit))
                    .font(.parley.caption.monospacedDigit())
                    .foregroundStyle(Color(.secondaryLabel))
            }
            let over = limit > 0 && used >= limit
            ProgressView(value: limit > 0 ? min(used / limit, 1) : 0)
                .tint(over ? Theme.destructive : Theme.primary)
        }
        .padding(.vertical, 6)
        .settingsRow()
    }

    // MARK: language

    /// iOS owns per-app language: once a bundle ships more than one localization
    /// the system Settings page for the app grows a Language picker. Rather than
    /// keep a second, competing switch in here — which could only take effect on
    /// the next launch anyway — this row names the current language and opens the
    /// place that actually changes it.
    private var languageRow: some View {
        Button {
            if let url = URL(string: UIApplication.openSettingsURLString) {
                UIApplication.shared.open(url)
            }
        } label: {
            HStack {
                Text("Language").foregroundStyle(Color(.label))
                Spacer()
                Text(verbatim: Self.currentLanguageName)
                    .foregroundStyle(Color(.secondaryLabel))
                Image(systemName: "arrow.up.forward")
                    .font(.parley.caption.weight(.semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .buttonStyle(SettingsRowButtonStyle())
    }

    /// The active localization, named in itself — 繁體中文 rather than
    /// "Chinese, Traditional" when that is the language on screen.
    private static var currentLanguageName: String {
        let code = Bundle.main.preferredLocalizations.first ?? "en"
        let locale = Locale(identifier: code)
        return locale.localizedString(forIdentifier: code)?.capitalized(with: locale) ?? code
    }

    // MARK: voice keyboard

    /// Onboarding for the voice keyboard. Deliberately not a wall of steps:
    /// one line on what it does, one button to the place that actually has the
    /// toggles (a keyboard app's own Settings page carries the Keyboards row
    /// and the Allow Full Access switch), and the detailed steps folded away
    /// for the people who want them. iOS gives no API to flip these for the
    /// user, so a jump plus on-demand steps is as far as it goes.
    private var dictationSection: some View {
        SettingsGroup(header: "Voice keyboard") {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 14) {
                    Image(systemName: "mic.fill")
                        .font(.parley.title3)
                        .foregroundStyle(Color(.secondaryLabel))
                        .frame(width: 32)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Type by voice in any app")
                            .font(.parley.headline)
                        Text("Tap the mic on the Parley keyboard and your words land at the cursor.")
                            .font(.parley.caption)
                            .foregroundStyle(Color(.secondaryLabel))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Button("Set up in Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                .buttonStyle(.borderless)
                .font(.parley.bodyEmphasized)
            }
            .padding(.vertical, 8)
            .settingsRow()

            SettingsDivider()
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 0) {
                    dictationStep(
                        number: 1, title: "Add the keyboard",
                        detail: "In Keyboards → Add New Keyboard, pick Parley Voice.")
                    dictationStep(
                        number: 2, title: "Allow Full Access",
                        detail: "Lets your voice reach your Parley account to be transcribed.")
                    dictationStep(
                        number: 3, title: "Action Button (optional)",
                        detail: "Map it to Parley Voice Typing and dictation starts without leaving the app you are in — no round trip at all.")
                }
            } label: {
                Text("Set-up steps").font(.parley.subheadlineEmphasized)
            }
            .disclosureGroupStyle(SettingsDisclosureStyle())

            // Directly above the dictionary, because the two are about the same
            // text and run in this order: the model tidies what was said, then
            // the dictionary has the last word over what it did.
            SettingsDivider()
            VStack(alignment: .leading, spacing: 4) {
                LabeledContent {
                    Picker("Polish with AI", selection: $polishStyle) {
                        ForEach(PolishStyle.allCases, id: \.self) { style in
                            Text(Self.polishStyleLabel(style)).tag(style)
                        }
                    }
                    .settingsMenuPicker()
                } label: {
                    Text("Polish with AI")
                }
                Text(Self.polishStyleCaption(polishStyle))
                    .font(.parley.caption)
                    .foregroundStyle(Color(.secondaryLabel))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 2)
            .settingsRow()
        }
    }

    /// The picker's name for each polish style.
    static func polishStyleLabel(_ style: PolishStyle) -> LocalizedStringKey {
        switch style {
        case .off: "Polish style: off"
        case .tidy: "Polish style: tidy"
        case .concise: "Polish style: concise"
        }
    }

    /// One line under the picker saying what the chosen style does to the
    /// words — the difference between tidy and concise is the whole choice,
    /// so it is spelled out for the one that is selected.
    static func polishStyleCaption(_ style: PolishStyle) -> LocalizedStringKey {
        switch style {
        case .off:
            "Dictation is inserted exactly as it was transcribed."
        case .tidy:
            "Removes filler, fixes slips of the tongue and lays the text out, keeping every sentence you said."
        case .concise:
            "Also cuts verbal tics and pleasantries, leaving the shortest sentences that still mean the same thing."
        }
    }

    // MARK: voice typing history

    /// The switch and the clear for Library › Voice typing (#290), in the same
    /// shape as "Keep audio on this phone": a toggle with its caption, then the
    /// destructive button behind a confirmation. Its own group, directly under
    /// the two voice-keyboard ones, because it is about what they produce — and
    /// because it has to outlive the account gate they sit behind.
    private var dictationHistorySection: some View {
        SettingsGroup(header: "Voice typing history") {
            VStack(alignment: .leading, spacing: 4) {
                Toggle("Keep voice typing history", isOn: $keepDictationHistory)
                Text("Kept on this phone only, for 30 days, up to 200 entries.")
                    .font(.parley.caption)
                    .foregroundStyle(Color(.secondaryLabel))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 2)
            .settingsRow()
            SettingsDivider()
            Button("Clear all", role: .destructive) {
                showClearHistoryConfirmation = true
            }
            .buttonStyle(SettingsRowButtonStyle())
            .disabled(dictationHistory.entries.isEmpty)
        }
    }

    // MARK: which keyboards the swipe track carries

    /// The typing panes on the Parley keyboard, beside the voice pane that is
    /// always there.
    ///
    /// Deliberately outside the `hasAccount` gate the two groups above sit in:
    /// typing needs neither an account nor Full Access, which is the whole
    /// reason the keyboard has typing panes at all (App Review 4.4.1). Someone
    /// who has installed the keyboard and never signed in can still choose
    /// which of them to carry.
    private var keyboardsSection: some View {
        SettingsGroup(header: "Keyboards", footer: "Swipe sideways on the Parley keyboard to switch.") {
            ForEach(TypingKeyboard.allCases) { keyboard in
                Toggle(Self.keyboardLabel(keyboard), isOn: keyboardBinding(keyboard))
                    // The last one on can't be turned off. A toggle that won't
                    // move says so before the tap; an alert afterwards would be
                    // the same rule delivered as a telling-off.
                    .disabled(enabled == [keyboard])
                    .settingsRow()
                SettingsDivider()
            }
            // Here rather than beside the personal dictionary's clear, which
            // sits behind the account gate: the 注音 pane learns with no account
            // and no Full Access, so its reset has to be reachable without
            // them too. Always shown — the app cannot see whether a keyboard
            // without Full Access learned anything, and a reset of nothing is
            // harmless. (Always last, so the divider after each toggle above
            // never trails.)
            Button("Reset Zhuyin learning", role: .destructive) {
                showResetZhuyinConfirmation = true
            }
            .buttonStyle(SettingsRowButtonStyle())
            .confirmationDialog(
                "Reset Zhuyin learning?", isPresented: $showResetZhuyinConfirmation,
                titleVisibility: .visible
            ) {
                Button("Reset", role: .destructive) {
                    // Deletes the file and bumps the App Group counter, so a
                    // keyboard holding the old memory drops it instead of
                    // writing it back.
                    ZhuyinMemory.requestReset()
                }
            } message: {
                Text("The Bopomofo keyboard forgets every word it learned from the candidates you picked, and suggests in its original order again.")
            }
        }
    }

    private func keyboardBinding(_ keyboard: TypingKeyboard) -> Binding<Bool> {
        Binding(
            get: { enabled.contains(keyboard) },
            set: { on in
                var next = Set(enabled)
                if on { next.insert(keyboard) } else { next.remove(keyboard) }
                guard !next.isEmpty else { return }
                let ordered = TypingKeyboard.allCases.filter(next.contains)
                TypingKeyboards.setEnabled(ordered)
                enabled = ordered
            })
    }

    /// 注音 is named in its own script in the Chinese localization and spelled
    /// out in the English one — "Bopomofo" is what an English speaker searching
    /// for it would type.
    private static func keyboardLabel(_ keyboard: TypingKeyboard) -> LocalizedStringKey {
        switch keyboard {
        case .english: return "English keyboard"
        case .zhuyin: return "Bopomofo keyboard"
        }
    }

    // MARK: the microphone window

    /// The setting the whole of #286 is about, and the one place its cost is
    /// stated. Everything here is written to be read *before* agreeing rather
    /// than explained afterwards: an orange microphone indicator nobody expects
    /// is worse than the app switch this replaces.
    private var micWindowSection: some View {
        SettingsGroup(
            footer: "The orange dot stays on while it's ready, but nothing is recorded until you tap the mic."
        ) {
            if dictation.window.isOpen() {
                openWindowRow
                SettingsDivider()
            }
            LabeledContent {
                Picker("Keep the microphone ready", selection: micWindowBinding) {
                    ForEach(MicWindowLength.allCases) { length in
                        Text(Self.micWindowLabel(length)).tag(length)
                    }
                }
                .settingsMenuPicker()
            } label: {
                Text("Keep the microphone ready")
            }
            .settingsRow()
            if let problem = dictation.windowProblem {
                SettingsDivider()
                Label(problem, systemImage: "exclamationmark.triangle")
                    .font(.parley.caption)
                    .foregroundStyle(Theme.warning)
                    .settingsRow()
            }
        }
    }

    /// What is true right now, with the way out next to it. The countdown is a
    /// system timer rather than a string this view refreshes: it is the cheap
    /// way to be accurate to the second, and being accurate about when an open
    /// microphone closes is the point.
    @ViewBuilder
    private var openWindowRow: some View {
        HStack(spacing: 10) {
            Image(systemName: "mic.fill")
                .font(.parley.footnote)
                .foregroundStyle(Theme.micWindow)
            Text("The microphone is open")
                .font(.parley.subheadlineEmphasized)
            Spacer(minLength: 8)
            if let expiresAt = dictation.window.expiresAt {
                Text(expiresAt, style: .timer)
                    .font(.parley.caption.monospacedDigit())
                    .foregroundStyle(Color(.secondaryLabel))
            }
        }
        .padding(.vertical, 2)
        .settingsRow()
        SettingsDivider()
        Button("End now") {
            Task { await dictation.endWindow() }
        }
        .buttonStyle(SettingsRowButtonStyle())
    }

    private var micWindowBinding: Binding<MicWindowLength> {
        Binding(
            get: { dictation.window.length },
            set: { length in Task { await dictation.setWindowLength(length) } })
    }

    /// Spelled out rather than "5 min": this picker is the moment someone
    /// decides how long to leave a microphone open, and an abbreviation is a
    /// worse thing to skim.
    private static func micWindowLabel(_ length: MicWindowLength) -> LocalizedStringKey {
        switch length {
        case .off: return "Off"
        case .fiveMinutes: return "5 minutes"
        case .fifteenMinutes: return "15 minutes"
        case .oneHour: return "1 hour"
        }
    }

    private func dictationStep(number: Int, title: LocalizedStringKey, detail: LocalizedStringKey)
        -> some View
    {
        HStack(alignment: .top, spacing: 12) {
            // Just the number. The blue disc it used to sit in made three
            // set-up steps look like three things to press.
            Text(number, format: .number)
                .font(.parley.subheadlineEmphasized.monospacedDigit())
                .foregroundStyle(Color(.secondaryLabel))
                .frame(width: 16, alignment: .trailing)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.parley.subheadlineEmphasized)
                Text(detail).font(.parley.caption).foregroundStyle(Color(.secondaryLabel))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 5)
    }

    /// Start the onboarding over: the wizard covers the tabs from its welcome
    /// (the signed-in account step shows the confirmation, not sign-in), and
    /// the getting-started lap and the sample are reset so the wizard's "Try
    /// the sample" starts that lap from the top. The speaker background and
    /// terms are kept: the wizard shows them on its context step to edit.
    private func rerunOnboarding() {
        GettingStartedStore.shared.reset()
        SampleRecordingStore.shared.remove()
        let defaults = UserDefaults.standard
        defaults.set(OnboardingStep.intro.rawValue, forKey: OnboardingFlag.stepKey)
        defaults.set(true, forKey: OnboardingFlag.rerunKey)
        defaults.set(false, forKey: OnboardingFlag.completedKey)
        defaults.set(true, forKey: OnboardingFlag.afterSignInKey)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    /// Reset the checklist and go and show it. Now only the `resetchecklist`
    /// demo route takes this path; the button re-runs the whole onboarding.
    ///
    /// Resetting alone was the bug: the list lives on another tab, so the tap
    /// changed nothing anyone could see, and the owner concluded the button did
    /// nothing. The reset now ends where its result is — the Library, scrolled
    /// to the list — with a success haptic for the tap itself.
    ///
    /// Nothing to pop on this side: the button is on Settings' root page, so
    /// Settings has no pushed screen when it is pressed. The Library pops its
    /// own stack when it takes the request (`LibraryView.revealChecklist`).
    private func showGettingStartedAgain() {
        GettingStartedStore.shared.reset()
        // The lap starts over from the sample: out of the Library with its
        // rename, its folder and its ticks, back to "Walk through it with the
        // sample recording". The bundle keeps the files.
        SampleRecordingStore.shared.remove()
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        router.showGettingStarted()
    }

    #if DEBUG
        private var debugSection: some View {
            SettingsGroup(header: "Developer") {
                TextField("Paste a desktop session token", text: $devToken)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .settingsRow()
                SettingsDivider()
                Button("Use this token") {
                    Task {
                        await app.adoptToken(devToken)
                        devToken = ""
                    }
                }
                .buttonStyle(SettingsRowButtonStyle())
                .disabled(devToken.isEmpty)
            }
        }
    #endif

    private func loadFolders() async {
        guard app.signedIn else { return }
        #if DEBUG
            if ScreenshotDemo.servesFixtures {
                personalFolders = ScreenshotDemo.folders
                return
            }
        #endif
        personalFolders = (try? await app.cloud.listFolders()) ?? []
        for org in app.orgs {
            orgFolders[org.id] = (try? await app.cloud.orgFolders(orgId: org.id)) ?? []
        }
    }

    private func deleteAccount() async {
        deletingAccount = true
        deleteAccountError = nil
        defer { deletingAccount = false }
        do {
            try await app.deleteAccount()
        } catch let error as CloudError where error.status == 409 {
            deleteAccountError = String(
                localized:
                    "You still own at least one organization. Transfer or delete it in the desktop app first, then delete your account."
            )
        } catch {
            deleteAccountError = String(
                localized: "Your account was not deleted. Check your connection and try again.")
        }
    }
}

/// The settings page's section grammar, shared by `SettingsView` and the screens
/// it pushes so a pushed screen doesn't quietly fall back to a different face.
///
/// Both of these are now **only** a font. The colour and the casing come from
/// the system (or, on `SettingsGroup`, the secondary label colour a grouped
/// list's header uses), because a group's header is one of the few pieces of
/// chrome a phone owner reads without looking at it, and a brand-blue one —
/// which is what used to be here — reads as a link. The face stays DM Sans so a
/// header doesn't sit in SF Pro above rows that don't.
enum SettingsSection {
    static func header(_ title: LocalizedStringKey) -> some View {
        Text(title).font(.parley.footnote)
    }

    static func footer(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.parley.footnote)
    }
}

// MARK: - the page and its cards

/// Settings is drawn by hand rather than as an inset-grouped `Form`: the
/// designer's cards are `Theme.card` with a 12pt continuous corner, and a
/// `Form` section's corner radius is not something SwiftUI lets anyone set.
/// These pieces put back the grouped list's grammar — header, card, footer,
/// inset hairlines, 48pt rows — so the pages still read as iOS settings.
enum SettingsMetrics {
    /// Screen edge to card, and card edge to row text.
    static let pageInset: CGFloat = 16
    static let rowInset: CGFloat = 16
    static let rowMinHeight: CGFloat = 48
    static let rowVerticalPadding: CGFloat = 11
    static let groupSpacing: CGFloat = 28
    static let cornerRadius: CGFloat = 12
    /// Room under the last card so it can scroll clear of the floating tab bar.
    static let bottomClearance: CGFloat = 100
}

/// A settings page: the app's background, the body font, and the groups
/// stacked with the grouped list's spacing.
struct SettingsPageScroll<Content: View>: View {
    var topPadding: CGFloat = 16
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: SettingsMetrics.groupSpacing) {
                content
            }
            .padding(.horizontal, SettingsMetrics.pageInset)
            .padding(.top, topPadding)
        }
        .contentMargins(.bottom, SettingsMetrics.bottomClearance, for: .scrollContent)
        .background(Theme.background)
        .font(.parley.body)
        .labeledContentStyle(SettingsLabeledContentStyle())
    }
}

/// One group: an optional header, the card, an optional footer. The rows
/// inside put their own `SettingsDivider`s between them — a card cannot tell
/// which of its conditional rows are present.
struct SettingsGroup<Content: View>: View {
    var header: LocalizedStringKey?
    var footer: LocalizedStringKey?
    var fill: Color = Theme.card
    @ViewBuilder var content: Content

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: SettingsMetrics.cornerRadius, style: .continuous)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let header {
                SettingsSection.header(header)
                    .foregroundStyle(Color(.secondaryLabel))
                    .padding(.horizontal, SettingsMetrics.rowInset)
                    .padding(.bottom, 6)
                    .accessibilityAddTraits(.isHeader)
            }
            VStack(alignment: .leading, spacing: 0) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill, in: shape)
            // So a pressed row's highlight takes the card's corners.
            .clipShape(shape)
            if let footer {
                SettingsSection.footer(footer)
                    .foregroundStyle(Color(.secondaryLabel))
                    .padding(.horizontal, SettingsMetrics.rowInset)
                    .padding(.top, 6)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// The hairline between two rows, inset from the leading edge as iOS draws it.
struct SettingsDivider: View {
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        Rectangle()
            .fill(Color(.separator))
            .frame(height: 1 / displayScale)
            .padding(.leading, SettingsMetrics.rowInset)
    }
}

extension View {
    /// A row's padding and height inside a `SettingsGroup` card.
    func settingsRow() -> some View {
        padding(.horizontal, SettingsMetrics.rowInset)
            .padding(.vertical, SettingsMetrics.rowVerticalPadding)
            .frame(maxWidth: .infinity, minHeight: SettingsMetrics.rowMinHeight, alignment: .leading)
    }

    /// A menu picker as a grouped list draws one: the choice in secondary
    /// text at the trailing edge, its own label left to the row.
    func settingsMenuPicker() -> some View {
        labelsHidden()
            .pickerStyle(.menu)
            .tint(Color(.secondaryLabel))
            // The menu button keeps a small inset of its own; without this
            // its up-down chevron sits left of the other rows' chevrons.
            .padding(.trailing, -11)
    }
}

// MARK: - the same cards inside a List

/// Where a row sits in its card, for a screen that has to stay a `List` —
/// swipe-to-delete and reordering only exist there — but should look like the
/// hand-drawn `SettingsGroup` cards. Each row draws its own slice of the card.
enum SettingsRowPosition {
    case only, first, middle, last

    /// The position of the item at `index` of `count`, with or without other
    /// rows of the same card above (`before`) and below (`after`) the items.
    static func of(index: Int, count: Int, before: Bool = false, after: Bool = false) -> Self {
        let isFirst = index == 0 && !before
        let isLast = index == count - 1 && !after
        switch (isFirst, isLast) {
        case (true, true): return .only
        case (true, false): return .first
        case (false, true): return .last
        case (false, false): return .middle
        }
    }

    var roundsTop: Bool { self == .only || self == .first }
    var roundsBottom: Bool { self == .only || self == .last }
}

/// The `List` setup the card rows need: the page background instead of the
/// list's, no system separators, and rows sized by their own content.
struct SettingsListPage: ViewModifier {
    func body(content: Content) -> some View {
        content
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .contentMargins(.bottom, SettingsMetrics.bottomClearance, for: .scrollContent)
            .environment(\.defaultMinListRowHeight, 0)
            .font(.parley.body)
            .labeledContentStyle(SettingsLabeledContentStyle())
    }
}

/// One row's slice of a card: `Theme.card`, inset from the screen edges, with
/// the card's corners where the row starts or ends it and the inset hairline
/// under every row but the card's last.
private struct SettingsCardSlice: View {
    let position: SettingsRowPosition
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        Self.shape(position)
            .fill(Theme.card)
            .overlay(alignment: .bottom) {
                if !position.roundsBottom {
                    Rectangle()
                        .fill(Color(.separator))
                        .frame(height: 1 / displayScale)
                        .padding(.leading, SettingsMetrics.rowInset)
                }
            }
            .padding(.horizontal, SettingsMetrics.pageInset)
    }

    static func shape(_ position: SettingsRowPosition) -> UnevenRoundedRectangle {
        let top = position.roundsTop ? SettingsMetrics.cornerRadius : 0
        let bottom = position.roundsBottom ? SettingsMetrics.cornerRadius : 0
        return UnevenRoundedRectangle(
            topLeadingRadius: top, bottomLeadingRadius: bottom,
            bottomTrailingRadius: bottom, topTrailingRadius: top,
            style: .continuous)
    }
}

extension View {
    /// A `List` row drawn as its slice of a `SettingsGroup`-style card. The
    /// content brings its own row padding — `.settingsRow()`, or a
    /// `SettingsRowButtonStyle` button — so a pressed row's highlight fills
    /// the card's width; it is clipped to the card's corners.
    func settingsListRow(_ position: SettingsRowPosition) -> some View {
        clipShape(SettingsCardSlice.shape(position))
            .listRowInsets(EdgeInsets(
                top: 0, leading: SettingsMetrics.pageInset,
                bottom: 0, trailing: SettingsMetrics.pageInset))
            .listRowBackground(SettingsCardSlice(position: position))
            .listRowSeparator(.hidden)
            .listSectionSeparator(.hidden)
    }

    /// A clear `List` row outside the cards: a group's header or footer, or
    /// the gap between groups. Plain rows rather than section headers, which a
    /// plain list pins while scrolling.
    func settingsListCaption(top: CGFloat = 0, bottom: CGFloat = 0) -> some View {
        foregroundStyle(Color(.secondaryLabel))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, top)
            .padding(.bottom, bottom)
            .listRowInsets(EdgeInsets(
                top: 0, leading: SettingsMetrics.pageInset + SettingsMetrics.rowInset,
                bottom: 0, trailing: SettingsMetrics.pageInset + SettingsMetrics.rowInset))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listSectionSeparator(.hidden)
    }
}

/// Label on the leading edge, value trailing in secondary text — what a
/// `Form` does to `LabeledContent` and a picker row.
struct SettingsLabeledContentStyle: LabeledContentStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            configuration.label
                .foregroundStyle(Color(.label))
            Spacer(minLength: 8)
            configuration.content
                .foregroundStyle(Color(.secondaryLabel))
        }
    }
}

/// A row's icon in the accent colour on a fixed column, the way a grouped
/// list draws a `Label`.
struct SettingsIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.icon
                .foregroundStyle(.tint)
                .frame(width: 24)
            configuration.title
        }
    }
}

/// A whole-row button, link or navigation link: full width, tappable
/// anywhere, with the system fill behind it while pressed.
///
/// `.action` is a grouped list's action row — tinted text, red for a
/// destructive role. `.navigation` keeps the label in the label colour and
/// adds the trailing chevron.
struct SettingsRowButtonStyle: ButtonStyle {
    enum Kind { case action, navigation }
    var kind: Kind = .action

    func makeBody(configuration: Configuration) -> some View {
        Row(configuration: configuration, kind: kind)
    }

    private struct Row: View {
        let configuration: ButtonStyleConfiguration
        let kind: Kind
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            HStack(spacing: 8) {
                label
                if kind == .navigation {
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.parley.footnote.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
            .settingsRow()
            .contentShape(Rectangle())
            .background(configuration.isPressed ? Color(.systemFill) : Color.clear)
        }

        @ViewBuilder
        private var label: some View {
            switch kind {
            case .navigation:
                configuration.label.foregroundStyle(Color(.label))
            case .action:
                if !isEnabled {
                    configuration.label.foregroundStyle(Color(.tertiaryLabel))
                } else if configuration.role == .destructive {
                    configuration.label.foregroundStyle(Theme.destructive)
                } else {
                    configuration.label.foregroundStyle(.tint)
                }
            }
        }
    }
}

/// The set-up steps' disclosure as a grouped list row: the label, a chevron
/// that turns, and the steps under it in the same card.
struct SettingsDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.snappy) { configuration.isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    configuration.label
                        .foregroundStyle(Color(.label))
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.parley.footnote.weight(.semibold))
                        .foregroundStyle(.tint)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                }
                .settingsRow()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if configuration.isExpanded {
                configuration.content
                    .padding(.horizontal, SettingsMetrics.rowInset)
                    .padding(.bottom, SettingsMetrics.rowVerticalPadding)
            }
        }
    }
}

extension Bundle {
    var shortVersion: String {
        (infoDictionary?["CFBundleShortVersionString"] as? String) ?? "dev"
    }
}
