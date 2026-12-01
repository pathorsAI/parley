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
                        .foregroundStyle(status.paused ? Color(.secondaryLabel) : Theme.primary)
                        .symbolEffect(.pulse, options: .repeating, isActive: !status.paused && !reduceMotion)
                        .accessibilityHidden(true)
                    Text(status.paused ? "Paused" : "Recording")
                        .font(.parley.bodyEmphasized)
                        .foregroundStyle(status.paused ? Color(.secondaryLabel) : Theme.primary)
                    Spacer(minLength: 8)
                    if let clock = status.clock {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(verbatim: Self.format(clock.elapsed(at: context.date)))
                                .font(.parley.bodyEmphasized.monospacedDigit())
                                .foregroundStyle(Color(.secondaryLabel))
                        }
                    }
                    Image(systemName: "chevron.up")
                        .font(.parley.footnote.weight(.bold))
                        .foregroundStyle(Color(.secondaryLabel))
                        .accessibilityHidden(true)
                }
                // A pale blue, part see-through, over a blur of the list
                // behind it; the app's blue on the glyph and the word, the
                // time in grey.
                .padding(.horizontal, 18)
                .frame(minHeight: 52)
                .background {
                    ZStack {
                        Capsule().fill(.ultraThinMaterial).opacity(0.55)
                        Capsule().fill(Self.tint)
                    }
                }
                .overlay(Capsule().strokeBorder(Theme.primary.opacity(0.18), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.1), radius: 10, y: 3)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .accessibilityHint(Text("Back to the meeting"))
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    /// A pale blue, 40% opaque — the brand blue's lightest wash; in dark
    /// mode a deep blue at the same strength.
    private static let tint = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(hex: 0x1D3350).withAlphaComponent(0.35)
            : UIColor(hex: 0xEAF3FF).withAlphaComponent(0.35)
    })

    private static func format(_ seconds: TimeInterval) -> String {
        let s = Int(seconds)
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
            : String(format: "%d:%02d", s / 60, s % 60)
    }
}
