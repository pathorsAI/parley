import ParleyKit
import SwiftUI

@main
struct ParleyApp: App {
    /// Background `URLSession` events for the recording upload (parley#727).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var app = AppState()
    @StateObject private var dictation = DictationCoordinator.shared
    /// One per app, so the library row, its context menu and the recording's own
    /// toolbar are three doors onto the same download rather than three
    /// downloads. See `AudioDownloadModel`.
    @StateObject private var downloads = AudioDownloadModel()
    @Environment(\.scenePhase) private var scenePhase

    /// The navigation and tab bars are drawn by UIKit and never see a SwiftUI
    /// `.font()`, so their appearance proxies are configured once here, before
    /// the first scene is built. See `ParleyAppearance.swift`.
    init() {
        // First, before anything in this process can build a cloud request:
        // a release build's requests carry the app signature (AppSigningKey).
        AppSigningKey.register()
        ParleyAppearance.apply()
        // Before anything can sign in: the checklist's first-launch migration
        // reads whether a session token is *already* in the Keychain, and it
        // has to ask before this launch could have put one there.
        _ = GettingStartedStore.shared
        // Same reason, for What's New: a fresh install marks every bundled
        // announcement seen on its first launch, and it can only tell a fresh
        // install from an update before this launch could have signed in.
        _ = AnnouncementStore.shared
        // Before Settings can bind its picker: the old "Polish with AI" switch
        // becomes a style (off → off, on → tidy), written once under the new key.
        PolishStyle.migrateLegacySetting()
        // 1.30's clipboard history and paste chip are gone; the file of copied
        // text and the settings they left in the App Group are swept here and
        // on the keyboard's next load. See `RetiredClipboard`.
        RetiredClipboard.remove()
        // As early as the app has: MetricKit hands the previous run's crash to
        // a subscriber as soon as it is added. See `FeedbackCenter.start`.
        FeedbackCenter.shared.start()
        // Before anything in this process can write the lexicon, so every
        // edit made here schedules a dictionary sync.
        DictionarySyncModel.shared.start()
        // Listens for the cloud refusing this build (426) and puts the update
        // prompt over the app. See `UpdateRequiredPresenter`.
        UpdateRequiredPresenter.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(app)
                .environmentObject(downloads)
                // Blue is a signal, and this is the one place it is declared:
                // every link, button, selected tab and control inherits it from
                // here, so a view only names `Theme.primary` when it is
                // colouring something that is not already a tinted control.
                .tint(Theme.primary)
                .preferredColorScheme(app.theme.colorScheme)
                .task { await app.refreshSession() }
                .task { await app.refreshFeatureFlags() }
                // The keyboard extension can't record, so its mic button opens
                // `parley://dictate`; the app records and hands the transcript
                // back through the App Group. (Auth callbacks use the same
                // scheme but arrive through ASWebAuthenticationSession, not here.)
                .onOpenURL { url in
                    #if DEBUG
                        if ScreenshotDemo.shared.handle(url) { return }
                        if InterruptionDrill.handle(url) { return }
                    #endif
                    // Any URL — the keyboard's dictate, the Live Activity's
                    // card — means the user came here in the middle of
                    // something, so What's New waits for another foreground.
                    WhatsNewPresenter.shared.noteOpenedByURL()
                    if let session = DictationChannel.session(fromStart: url) {
                        Task { await dictation.begin(session: session) }
                    } else if let link = SettingsLink(url: url) {
                        // The keyboard's saved-info panel, linking to
                        // Settings › 常用資訊. See `SettingsLinkInbox`.
                        SettingsLinkInbox.shared.post(link)
                    } else if QuickRecord.isRequest(url) {
                        // The lock-screen control, the lock-screen widget or
                        // the Siri shortcut. The Record tab picks it up; see
                        // `QuickRecordInbox`.
                        QuickRecordInbox.shared.post()
                    }
                }
                // Presented for both entry points: the keyboard URL and the
                // Action Button intent (which starts a session while the app is
                // in the background — the cover is ready when it next appears).
                .fullScreenCover(isPresented: dictationPresented) {
                    DictationView(coordinator: dictation)
                }
                #if DEBUG
                    .modifier(KeyboardHarnessPresenter())
                #endif
                // Every foregrounding, not only launch: a trip to Settings to
                // grant the microphone brings the app back here rather than
                // through `init`, and the keyboard's pane is only honest for as
                // long as this file is.
                .onChange(of: scenePhase) { _, phase in
                    guard phase == .active else { return }
                    AppState.publishKeyboardReadiness()
                    // The crash banner needs a scene to draw in, and this is
                    // the first moment there reliably is one.
                    FeedbackCenter.shared.sceneBecameActive()
                    // An official build's update prompt cannot be put away:
                    // it comes back on every return to the app.
                    UpdateRequiredPresenter.shared.sceneBecameActive()
                    // A Live Activity can only be *started* from the foreground,
                    // so a refusal is remembered rather than retried at the rate
                    // the transcript moves. This is the only event that can make
                    // the next attempt different.
                    MicActivityController.shared.appBecameActive()
                    Task { await app.refreshFeatureFlags() }
                    // Throttled inside. Also how corrections the keyboard
                    // learned in its own process reach the account.
                    DictionarySyncModel.shared.foregrounded()
                    // The line that turns "dead until force-quit" into
                    // "recovers by itself". `UIBackgroundModes` here is `audio`
                    // only, so a re-transcription — minutes of work on an hour
                    // of audio — is killed the moment the phone is locked or
                    // the user switches apps. Nothing else re-drove the queue
                    // between cold launches: Settings' "Retry sync now" is only
                    // rendered for pending *uploads*, and backfills do not
                    // count towards those. So a job that died on a lock screen
                    // left the detail screen saying "Re-transcribing…" forever,
                    // with the menu item that would retry it greyed out,
                    // because both were reading a manifest nobody was running.
                    // Coming back to the app is the obvious moment to try
                    // again, and passes are serialized, so this cannot pile up
                    // behind a drain already in flight.
                    //
                    // Uploads first, through the same call: a meeting whose
                    // upload was cut off when the user left the app used to
                    // wait for the next cold launch, which on a phone that is
                    // never force-quit could be weeks.
                    Task { await app.syncPendingUploads() }
                }
        }
    }

    private var dictationPresented: Binding<Bool> {
        Binding(
            get: {
                #if DEBUG
                    // The keyboard harness is the screen to watch; a cover
                    // over it would take the keyboard away with the focus.
                    if ScreenshotDemo.shared.keyboardHarness { return false }
                #endif
                return dictation.active
            },
            set: { if !$0 { Task { await dictation.dismiss() } } })
    }
}

/// Three states, one decision: still checking the stored session, no account
/// yet, or in. Everything behind the tab bar needs an account to do anything —
/// recording streams through the account's hosted transcription relay, and the
/// library *is* that account's cloud recordings — so the sign-in gate is the
/// app's entrance rather than a prompt buried in Settings.
struct RootView: View {
    @EnvironmentObject private var app: AppState

    var body: some View {
        Group {
            if !app.bootstrapped {
                LaunchView()
            } else if app.hasAccount {
                MainTabs()
            } else {
                OnboardingView()
            }
        }
        // The sign-in page's edge glow lives here rather than in
        // `OnboardingView` so that it can outlast it: a successful sign-in
        // swaps the page out in one frame, and the glow fades over the app that
        // replaces it. It removes itself once faded. See `AuroraEdgeGlow`.
        .overlay { AuroraEdgeGlow() }
    }
}

struct MainTabs: View {
    /// The selection, lifted out of this view so Settings can send the user to
    /// the Library — see `TabRouter`.
    @StateObject private var router = TabRouter()
    /// Set when a first sign-in started from the onboarding: the rest of the
    /// wizard (from the signed-in confirmation on) covers the tabs until it is
    /// left.
    @AppStorage(OnboardingFlag.afterSignInKey) private var onboardingAfterSignIn = false
    @AppStorage(OnboardingFlag.completedKey) private var onboardingCompleted = false
    @AppStorage(OnboardingFlag.stepKey) private var onboardingSavedStep = ""
    @AppStorage(OnboardingFlag.rerunKey) private var onboardingRerun = false
    #if DEBUG
        @ObservedObject private var demo = ScreenshotDemo.shared
    #endif
    @ObservedObject private var meeting = LiveMeetingStatus.shared

    /// The three tabs. While a meeting records from another tab the Record
    /// tab is disabled — glyph and word greyed by the system — since the
    /// 錄音中 bar is the way back (#803). `Tab(…).disabled` is iOS 18.4; before it
    /// the tap is refused (`TabRouter.selectFromTabBar`) without the grey.
    @ViewBuilder
    private var tabs: some View {
        let selection = Binding(get: { router.tab }, set: { router.selectFromTabBar($0) })
        let recordOff = meeting.active && router.tab != .record
        if #available(iOS 18.4, *) {
            TabView(selection: selection) {
                Tab("Record", systemImage: "record.circle", value: AppTab.record) {
                    LiveView()
                }
                .disabled(recordOff)
                Tab("Library", systemImage: "rectangle.stack", value: AppTab.library) {
                    // A meeting still recording follows the user here, as a
                    // bar to tap back into it (#803).
                    LibraryView()
                        .safeAreaInset(edge: .bottom) { RecordingReturnBar() }
                }
                Tab("Settings", systemImage: "gearshape", value: AppTab.settings) {
                    SettingsView()
                        .safeAreaInset(edge: .bottom) { RecordingReturnBar() }
                }
            }
        } else {
            TabView(selection: selection) {
                LiveView()
                    .tabItem { Label("Record", systemImage: "record.circle") }
                    .tag(AppTab.record)
                LibraryView()
                    .safeAreaInset(edge: .bottom) { RecordingReturnBar() }
                    .tabItem { Label("Library", systemImage: "rectangle.stack") }
                    .tag(AppTab.library)
                SettingsView()
                    .safeAreaInset(edge: .bottom) { RecordingReturnBar() }
                    .tabItem { Label("Settings", systemImage: "gearshape") }
                    .tag(AppTab.settings)
            }
        }
    }

    /// A disabled tab (Record, while a meeting runs from elsewhere) a shade
    /// lighter than the system's grey, so it reads as off rather than dim.
    private static let tabBarAppearance: Void = {
        let disabled = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor.white.withAlphaComponent(0.22) : UIColor.black.withAlphaComponent(0.18)
        }
        let appearance = UITabBarAppearance()
        appearance.configureWithDefaultBackground()
        for layout in [
            appearance.stackedLayoutAppearance, appearance.inlineLayoutAppearance,
            appearance.compactInlineLayoutAppearance,
        ] {
            layout.disabled.iconColor = disabled
            layout.disabled.titleTextAttributes = [.foregroundColor: disabled]
        }
        UITabBar.appearance().standardAppearance = appearance
        UITabBar.appearance().scrollEdgeAppearance = appearance
    }()

    var body: some View {
        let _ = Self.tabBarAppearance
        tabs
        .environmentObject(router)
        // A lock-screen "start recording" lands on the Record tab whatever tab
        // was up when the app was last left.
        .onReceive(QuickRecordInbox.shared.$requestedAt) { if $0 != nil { router.tab = .record } }
        // The keyboard's saved-info panel linking into Settings; the page itself
        // is pushed by `SettingsView`, which takes the request.
        .onReceive(SettingsLinkInbox.shared.$request) { if $0 != nil { router.tab = .settings } }
        // Once, after an update, when nothing else is going on — see
        // `WhatsNewPresenter` for what "nothing" has to mean.
        .whatsNewSheet()
        #if DEBUG
            // The DEBUG screenshot routes land on a tab without a tap.
            .onReceive(ScreenshotDemo.shared.$tab) { router.tab = $0 }
            // `settled` / `adjust`: a meeting that has just landed goes through
            // the same request a real one does.
            .onReceive(ScreenshotDemo.shared.$endedMeeting) {
                if let meeting = $0 { router.openEndedMeeting(meeting) }
            }
        #endif
        .overlay {
            if let start = onboardingStart {
                OnboardingFlow(start: start, finish: finishOnboarding)
                    .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.25), value: onboardingStart)
    }

    /// Which step to open the wizard on, or nil when there is none to show:
    /// where it was left, but never before the signed-in confirmation — except
    /// on a re-run from Settings, which starts from the welcome, as the
    /// desktop's "Re-run onboarding" does.
    private var onboardingStart: OnboardingStep? {
        #if DEBUG
            if let scenario = demo.onboarding, scenario.isAfterSignIn { return scenario.step }
        #endif
        guard onboardingAfterSignIn else { return nil }
        if onboardingRerun, onboardingSavedStep == OnboardingStep.intro.rawValue { return .intro }
        let saved = OnboardingStep(rawValue: onboardingSavedStep) ?? .account
        return saved.index < OnboardingStep.account.index ? .account : saved
    }

    private func finishOnboarding(_ exit: OnboardingExit) {
        onboardingAfterSignIn = false
        onboardingRerun = false
        onboardingCompleted = true
        onboardingSavedStep = ""
        #if DEBUG
            demo.onboarding = nil
        #endif
        switch exit {
        case .sample: router.showGettingStarted()
        case .record, .skip: router.tab = .record
        }
    }
}
