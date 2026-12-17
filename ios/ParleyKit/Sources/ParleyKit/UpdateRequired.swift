import Foundation
import os

/// The Parley cloud has stopped accepting this build: it answered `426` (app
/// request signature v1, `{"error":"app_update_required"}`). Once seen, the
/// app asks the user to update; see the app's `UpdateRequiredPresenter`.
///
/// ## How it is raised
///
/// Only from answers that came from the Parley cloud host — the host
/// `AppSignature` signs for — and only on `426`:
///
/// - REST (`CloudClient`): the body must also say `app_update_required`, so an
///   unrelated `426` from a proxy is not read as the cloud's verdict.
/// - The STT WebSocket handshake (`ParleyStreamClient`) and background
///   uploads: a `426` is enough. A refused upgrade's body cannot be read, and a
///   background transfer only keeps a capped prefix of it.
///
/// Every other host and every other status (401, 403, 500 …) is ignored.
/// Noting an answer never changes what the caller receives: the request still
/// fails with exactly the error it did before.
///
/// ## Concurrency
///
/// A process-wide flag behind a lock, safe to set from any thread (URLSession
/// delegate queues, actors, the main thread). The first time it is set,
/// `didChangeNotification` is posted on `NotificationCenter.default` from the
/// reporting thread; observers hop to the main actor themselves. It is never
/// cleared: a build the cloud refused stays refused for the process lifetime.
public enum UpdateRequired {
    /// Posted once, when the flag goes from unset to set.
    public static let didChangeNotification = Notification.Name("ParleyUpdateRequiredDidChange")

    static let status = 426
    static let errorCode = "app_update_required"

    private static let flag = OSAllocatedUnfairLock(initialState: false)

    public static var isRequired: Bool { flag.withLock { $0 } }

    // MARK: reporting

    /// A REST answer: reports when it is a `426` from the cloud host whose body
    /// is `{"error":"app_update_required"}`.
    public static func noteResponse(url: URL?, status: Int, body: Data) {
        guard status == Self.status, isCloud(url), isUpdateRequiredBody(body) else { return }
        raise()
    }

    /// A refused WebSocket handshake or a finished background upload: reports
    /// on a `426` from the cloud host, whatever the body.
    public static func noteStatus(url: URL?, status: Int?) {
        guard status == Self.status, isCloud(url) else { return }
        raise()
    }

    // MARK: presentation rule

    /// How the update prompt should be shown right now.
    public enum Prompt: Equatable, Sendable {
        /// Not shown.
        case hidden
        /// Shown with no way to dismiss it.
        case blocking
        /// Shown with a "Later" button that hides it for this launch.
        case dismissible
    }

    /// The prompt for the current state.
    ///
    /// - An official build (it carries a signing key) cannot work against the
    ///   cloud any more, so the prompt cannot be dismissed.
    /// - A self-built copy (no key) still records locally, so the user may put
    ///   the prompt away for the rest of this launch.
    /// - While a recording or a dictation is in progress the prompt waits, so
    ///   it never stands between the user and the stop button.
    public static func prompt(
        required: Bool, hasSigningKey: Bool, dismissedThisLaunch: Bool, captureInProgress: Bool
    ) -> Prompt {
        guard required, !captureInProgress else { return .hidden }
        if hasSigningKey { return .blocking }
        return dismissedThisLaunch ? .hidden : .dismissible
    }

    // MARK: internals

    static func isCloud(_ url: URL?) -> Bool {
        url?.host?.lowercased() == AppSignature.cloudHost
    }

    static func isUpdateRequiredBody(_ body: Data) -> Bool {
        guard let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
            return false
        }
        return obj["error"] as? String == errorCode
    }

    private static func raise() {
        let changed = flag.withLock { isSet -> Bool in
            defer { isSet = true }
            return !isSet
        }
        guard changed else { return }
        NotificationCenter.default.post(name: didChangeNotification, object: nil)
    }

    /// Tests only: forget a report.
    static func reset() {
        flag.withLock { $0 = false }
    }
}
