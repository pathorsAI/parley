import ParleyKit
import SwiftUI

/// The meeting in progress, as the rest of the app sees it: whether one is
/// running, its clock, whether it is paused. `LiveView` owns the recorder (a
/// `@StateObject` on the Record tab) and publishes these as they change, so the
/// bar over the other tabs can show the meeting without reaching into it.
@MainActor
final class LiveMeetingStatus: ObservableObject {
    static let shared = LiveMeetingStatus()
    @Published var active = false
    @Published var clock: RecordingClock?
    @Published var paused = false
}

/// The way back to a meeting that is still recording (#803), over the Library
/// and Settings, just above the tab bar — iPhone Voice Memos' bar: the red
/// dot, 錄音中 and the time, and a tap returns to the recording screen.
struct RecordingReturnBar: View {
    @ObservedObject private var status = LiveMeetingStatus.shared
    @EnvironmentObject private var router: TabRouter
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if status.active {
            Button {
                router.tab = .record
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: status.paused ? "pause.circle.fill" : "record.circle")
                        .font(.parley.body.weight(.semibold))
                        .foregroundStyle(status.paused ? Color(.secondaryLabel) : Theme.recording)
                        .symbolEffect(.pulse, options: .repeating, isActive: !status.paused && !reduceMotion)
                        .accessibilityHidden(true)
                    Text(status.paused ? "Paused" : "Recording")
                        .font(.parley.bodyEmphasized)
                        .foregroundStyle(status.paused ? Color(.secondaryLabel) : Theme.recording)
                    Spacer(minLength: 8)
                    if let clock = status.clock {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(verbatim: Self.format(clock.elapsed(at: context.date)))
                                .font(.parley.bodyEmphasized.monospacedDigit())
                                .foregroundStyle(Color(.label))
                        }
                    }
                    Image(systemName: "chevron.up")
                        .font(.parley.footnote.weight(.bold))
                        .foregroundStyle(Color(.secondaryLabel))
                        .accessibilityHidden(true)
                }
                // The page's light card, lifted off the list by a firm edge and
                // shadow; the red is only the dot and the word, as on the
                // recording screen's clock.
                .padding(.horizontal, 18)
                .frame(minHeight: 52)
                .background(Color(.systemBackground), in: Capsule())
                .overlay(Capsule().strokeBorder(Color(.separator), lineWidth: 1))
                .shadow(color: .black.opacity(0.16), radius: 12, y: 4)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .accessibilityHint(Text("Back to the meeting"))
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private static func format(_ seconds: TimeInterval) -> String {
        let s = Int(seconds)
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
            : String(format: "%d:%02d", s / 60, s % 60)
    }
}
