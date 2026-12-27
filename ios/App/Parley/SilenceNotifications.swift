import Foundation
import UIKit
import UserNotifications

/// The silence guard's two notifications: the question, when the app is not on
/// screen to ask it, and one line afterwards saying a meeting ended itself.
///
/// ## No permission prompt
///
/// Parley has never asked to send notifications, and a meeting going quiet is
/// the wrong moment to start: the alert would land on a phone nobody is
/// holding. So this asks for *provisional* authorization, which the system
/// grants without showing anything, and delivers quietly to Notification
/// Center. Someone who has turned notifications off gets none; the guard runs
/// the same either way, because nothing about ending the meeting waits on a
/// notification being seen.
///
/// The cost is that a provisional notification does not light the lock screen
/// or make a sound. Changing that means asking for full authorization, which
/// is a decision about the app's first-run flow rather than about this guard.
@MainActor
enum SilenceNotifications {
    /// The notification's buttons, re-posted in-process for the recorder.
    static let keepRecording = Notification.Name("ParleySilenceKeepRecording")
    static let endMeeting = Notification.Name("ParleySilenceEndMeeting")
    /// The question's notification was tapped: bring the meeting up.
    static let openMeeting = Notification.Name("ParleySilenceOpenMeeting")

    private static let category = "parley.silence.question"
    private static let keepAction = "parley.silence.keep"
    private static let endAction = "parley.silence.end"
    private static let questionId = "parley.silence.question"
    private static let endedId = "parley.silence.ended"

    /// Declare the question's two buttons. At launch, so they are known to the
    /// system before a notification that carries them is ever delivered — and
    /// in a process relaunched only to hear one of them pressed.
    static func register(delegate: UNUserNotificationCenterDelegate) {
        let center = UNUserNotificationCenter.current()
        center.delegate = delegate
        let keep = UNNotificationAction(
            identifier: keepAction, title: String(localized: "Keep recording"))
        let end = UNNotificationAction(
            identifier: endAction, title: String(localized: "End meeting"), options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: category, actions: [keep, end], intentIdentifiers: [])
        ])
    }

    /// Ask whether the meeting is over, if nobody is looking at the app. With
    /// the app on screen the meeting's own strip asks, and that is enough.
    static func ask(grace: TimeInterval) {
        guard UIApplication.shared.applicationState != .active else { return }
        let wait = Duration.seconds(grace).formatted(
            .units(allowed: [.minutes, .seconds], width: .wide))
        let content = UNMutableNotificationContent()
        content.title = String(localized: "Is the meeting over?")
        content.body = String(
            localized: "No one has spoken for a while. The meeting ends on its own in \(wait).")
        content.categoryIdentifier = category
        content.sound = .default
        deliver(content, id: questionId)
    }

    /// The question no longer stands: answered, withdrawn, or overtaken by the
    /// meeting ending.
    static func withdrawQuestion() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [questionId])
        center.removeDeliveredNotifications(withIdentifiers: [questionId])
    }

    /// Say why a meeting stopped by itself. Only when the app is not on
    /// screen: the page the meeting lands on says the same thing.
    static func announceEnded() {
        withdrawQuestion()
        guard UIApplication.shared.applicationState != .active else { return }
        let content = UNMutableNotificationContent()
        content.body = endedMessage
        deliver(content, id: endedId)
    }

    /// One sentence, shared with the screens that show the meeting next.
    static var endedMessage: String {
        String(localized: "No one spoke for a while, so the meeting was ended and saved.")
    }

    private static func deliver(_ content: UNMutableNotificationContent, id: String) {
        Task {
            let center = UNUserNotificationCenter.current()
            var status = await center.notificationSettings().authorizationStatus
            if status == .notDetermined {
                // Granted silently; see the type doc.
                _ = try? await center.requestAuthorization(options: [.provisional, .alert, .sound])
                status = await center.notificationSettings().authorizationStatus
            }
            guard status == .authorized || status == .provisional else { return }
            try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }

    /// What a response to one of these notifications asks for. Called from the
    /// notification delegate.
    static func handle(_ response: UNNotificationResponse) {
        guard response.notification.request.identifier == questionId else { return }
        let name: Notification.Name
        switch response.actionIdentifier {
        case keepAction: name = keepRecording
        case endAction: name = endMeeting
        case UNNotificationDefaultActionIdentifier: name = openMeeting
        default: return
        }
        NotificationCenter.default.post(name: name, object: nil)
    }
}
