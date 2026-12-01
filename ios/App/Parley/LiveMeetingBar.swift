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
                    Image(systemName: "circle.fill")
                        .font(.system(size: 8))
                        .foregroundStyle(status.paused ? Color(.tertiaryLabel) : Theme.recording)
                        .symbolEffect(.pulse, options: .repeating, isActive: !status.paused && !reduceMotion)
                        .accessibilityHidden(true)
                    Text(status.paused ? "Paused" : "Recording")
                        .font(.parley.subheadlineEmphasized)
                        .foregroundStyle(Color(.label))
                    Spacer(minLength: 8)
                    if let clock = status.clock {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(verbatim: Self.format(clock.elapsed(at: context.date)))
                                .font(.parley.subheadline.monospacedDigit())
                                .foregroundStyle(Color(.secondaryLabel))
                        }
                    }
                    Image(systemName: "chevron.up")
                        .font(.parley.caption.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 48)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(Color(.separator).opacity(0.5), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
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
