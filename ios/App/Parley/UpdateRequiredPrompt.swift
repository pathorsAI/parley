import Combine
import ParleyKit
import SwiftUI
import UIKit

/// Asks the user to update once the Parley cloud has stopped accepting this
/// build (`UpdateRequired`). The prompt says only that this version can no
/// longer be used and offers the App Store; it does not explain why.
///
/// ## Why a window of its own
///
/// It has to cover every screen, and what is on screen is often a sheet (the
/// folder picker, What's New, the upload queue) or the dictation cover. A
/// cover presented from `RootView` cannot appear over those — SwiftUI does not
/// present over a sheet from the view underneath it — so, like the feedback
/// toasts (`FeedbackOverlay`), the prompt lives in a `UIWindow` above the
/// app's, here a full-screen one.
///
/// ## What it never does
///
/// It never touches a recording, the session or the upload queue: it is an
/// overlay and nothing else. While a meeting or a dictation is in progress it
/// waits (`UpdateRequired.prompt`), so the stop button is never covered; the
/// recording ends as usual and the prompt comes up after.
///
/// ## Dismissal
///
/// An official build (it carries an app signing key, `AppSignature.isConfigured`)
/// cannot dismiss it: no "Later", no swipe, and it is put back whenever the
/// scene becomes active. A self-built copy can choose "Later", which hides it
/// for the rest of this launch: recording still works locally there.
@MainActor
final class UpdateRequiredPresenter {
    static let shared = UpdateRequiredPresenter()

    private var window: UIWindow?
    private var shownPrompt: UpdateRequired.Prompt = .hidden
    private var dismissedThisLaunch = false
    private var subscriptions: Set<AnyCancellable> = []

    /// Start listening. Called once, from `ParleyApp`.
    func start() {
        guard subscriptions.isEmpty else { return }
        NotificationCenter.default.publisher(for: UpdateRequired.didChangeNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &subscriptions)
        LiveMeetingStatus.shared.$active
            .combineLatest(DictationCoordinator.shared.$active)
            .removeDuplicates { $0 == $1 }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &subscriptions)
    }

    /// The scene became active: show the prompt again if it should be up (a
    /// window can be lost with a scene that went away).
    func sceneBecameActive() {
        if window?.windowScene?.activationState != .foregroundActive { hide() }
        refresh()
    }

    private var currentPrompt: UpdateRequired.Prompt {
        UpdateRequired.prompt(
            required: UpdateRequired.isRequired,
            hasSigningKey: AppSignature.isConfigured,
            dismissedThisLaunch: dismissedThisLaunch,
            captureInProgress: LiveMeetingStatus.shared.active || DictationCoordinator.shared.active)
    }

    private func refresh() {
        let prompt = currentPrompt
        guard prompt != shownPrompt || (prompt != .hidden && window == nil) else { return }
        hide()
        if prompt != .hidden { show(prompt) }
    }

    private func show(_ prompt: UpdateRequired.Prompt) {
        guard let scene = FeedbackOverlay.activeScene() else { return }
        var onLater: (@MainActor () -> Void)?
        if prompt == .dismissible {
            onLater = { [weak self] in self?.dismissForThisLaunch() }
        }
        let view = UpdateRequiredView(onUpdate: { AppStoreLink.open() }, onLater: onLater)
        let host = UIHostingController(rootView: view.tint(Theme.primary))
        host.view.backgroundColor = .clear
        host.view.accessibilityViewIsModal = true
        let window = PromptWindow(windowScene: scene)
        // Above the app, every sheet it presents and the feedback toasts.
        window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue + 20)
        window.overrideUserInterfaceStyle = FeedbackOverlay.interfaceStyle()
        window.rootViewController = host
        window.alpha = 0
        window.isHidden = false
        self.window = window
        shownPrompt = prompt
        UIView.animate(withDuration: 0.2) { window.alpha = 1 }
        UIAccessibility.post(notification: .screenChanged, argument: host.view)
    }

    private func hide() {
        window?.isHidden = true
        window = nil
        shownPrompt = .hidden
    }

    private func dismissForThisLaunch() {
        dismissedThisLaunch = true
        refresh()
    }
}

/// A window that is never key, so the app's own window keeps the keyboard
/// focus and stays the one sheets are presented from (see `OverlayWindow` in
/// `FeedbackOverlay`). Taps still land on it.
private final class PromptWindow: UIWindow {
    override var canBecomeKey: Bool { false }
}

/// The App Store page of this app.
enum AppStoreLink {
    /// Parley's App Store id, the same one the website and README link to.
    static let appID = "6795031201"
    static let store = URL(string: "itms-apps://apps.apple.com/app/id\(appID)")!
    static let web = URL(string: "https://apps.apple.com/app/id\(appID)")!

    /// The App Store app, or the web page when it cannot be opened (the
    /// simulator has no App Store).
    @MainActor
    static func open() {
        UIApplication.shared.open(store) { opened in
            if !opened { UIApplication.shared.open(web) }
        }
    }
}

/// The prompt itself: the app's own register — page background, ink title, a
/// secondary-colour sentence and the sign-in button's flat blue.
struct UpdateRequiredView: View {
    let onUpdate: @MainActor () -> Void
    /// "Later", or nil when the prompt cannot be dismissed.
    let onLater: (@MainActor () -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            message
            Spacer(minLength: 24)
            buttons
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxWidth: 520)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.background.ignoresSafeArea())
    }

    private var message: some View {
        VStack(spacing: 12) {
            Image(systemName: "arrow.down.app")
                .font(.system(size: 44, weight: .regular))
                .foregroundStyle(Theme.primary)
                .accessibilityHidden(true)
                .padding(.bottom, 8)
            Text("Update Parley")
                .font(.parley.dmSans(ParleyTypography.Face.bold, size: 22, relativeTo: .title2))
                .foregroundStyle(Color(.label))
                .accessibilityAddTraits(.isHeader)
            Text("This version can no longer be used. Please update to the latest version.")
                .font(.parley.subheadline)
                .foregroundStyle(Color(.secondaryLabel))
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var buttons: some View {
        VStack(spacing: 4) {
            Button(action: { onUpdate() }) {
                Text("Update now")
                    .font(.parley.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 15)
                    // Fixed white: the fill is the signal blue in both appearances.
                    .foregroundStyle(.white)
                    .background(Theme.primary, in: RoundedRectangle(cornerRadius: Theme.radius))
            }
            .buttonStyle(.plain)
            if let onLater {
                Button(action: { onLater() }) {
                    Text("Later")
                        .font(.parley.subheadline)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color(.secondaryLabel))
            }
        }
    }
}
