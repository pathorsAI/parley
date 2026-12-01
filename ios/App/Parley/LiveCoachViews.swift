import ParleyKit
import SwiftUI

/// The meeting panel's two tabs — the desktop meeting window's 逐字稿 and
/// 教練 (its 筆記 tab stays on the desktop: nobody types notes on a phone while
/// talking).
enum LivePanelTab: Hashable {
    case transcript, coach
}

/// The tab strip over the meeting panel, drawn like the desktop meeting
/// window's: the selected tab is the panel's own fill with its top corners
/// rounded, so it rises out of the panel; the other is just its word.
struct LivePanelTabs: View {
    @Binding var selection: LivePanelTab

    var body: some View {
        HStack(spacing: 0) {
            tab(.transcript, "Transcript")
            tab(.coach, "Coach")
        }
        .accessibilityElement(children: .contain)
    }

    private func tab(_ value: LivePanelTab, _ title: LocalizedStringKey) -> some View {
        let selected = selection == value
        return Button {
            withAnimation(.easeInOut(duration: 0.15)) { selection = value }
        } label: {
            Text(title)
                .font(selected ? .parley.subheadlineEmphasized : .parley.subheadline)
                .foregroundStyle(selected ? Theme.primary : Color(.secondaryLabel))
                .frame(maxWidth: .infinity)
                .padding(.top, 10)
                .padding(.bottom, selected ? 12 : 10)
                .background(
                    UnevenRoundedRectangle(
                        topLeadingRadius: 12, topTrailingRadius: 12, style: .continuous
                    )
                    .fill(selected ? Color(.quaternarySystemFill) : Color.clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
    }
}

/// 教練: the live suggestions, as the desktop meeting window's coach tab shows
/// them — the opening agenda first while it lasts, then every suggestion this
/// meeting, oldest at the top, the one on screen now highlighted at the
/// bottom. A light bulb marks a line to say after the other side's sentence,
/// a question bubble the directions offered in a lull.
///
/// Suggestions come from a meeting started from a draft (its background,
/// agenda and playbook are what they draw on), so without one the tab says so.
struct LiveCoachFeed: View {
    @ObservedObject var engine: LiveSuggestEngine
    let hasDraft: Bool
    let signedIn: Bool

    var body: some View {
        if !signedIn {
            message("Live suggestions need a Parley Cloud sign-in.")
        } else if !hasDraft {
            message("Start the meeting from a meeting draft, and suggestions drawn from its background, agenda and playbook appear here.")
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if !engine.openingAgenda.isEmpty { openingCard }
                        if engine.log.isEmpty && engine.openingAgenda.isEmpty {
                            Text("Suggestions appear here, one after another, when the other side finishes a sentence or the talk goes quiet.")
                                .font(.parley.subheadline)
                                .foregroundStyle(Color(.secondaryLabel))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 4)
                        }
                        ForEach(groups) { group in
                            card(group, current: group.id == currentGroupID)
                                .id(group.id)
                        }
                        Color.clear.frame(height: 1).id(Self.bottom)
                    }
                    .padding(14)
                }
                // The newest suggestion is the one to read: keep it in view.
                .onChange(of: engine.log.count) { _, _ in
                    withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(Self.bottom, anchor: .bottom) }
                }
            }
        }
    }

    private static let bottom = "coach-bottom"

    // MARK: groups

    /// Suggestions shown together (a lull's directions) form one card.
    private struct Group: Identifiable {
        let id: String
        let mode: LiveSuggest.Mode
        let atMs: Double
        var items: [LiveSuggestCard]
    }

    private var groups: [Group] {
        var out: [Group] = []
        for card in engine.log {
            if let last = out.last, last.mode == card.mode, last.atMs == card.atMs {
                out[out.count - 1].items.append(card)
            } else {
                out.append(Group(id: card.id, mode: card.mode, atMs: card.atMs, items: [card]))
            }
        }
        return out
    }

    private var currentGroupID: String? {
        guard let current = engine.current else { return nil }
        return groups.last { group in group.items.contains { $0.id == current.id } }?.id
    }

    // MARK: cards

    private var openingCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Start with", systemImage: "list.bullet")
                .font(.parley.caption.weight(.semibold))
                .foregroundStyle(Theme.primary)
            ForEach(Array(engine.openingAgenda.enumerated()), id: \.offset) { _, item in
                Text(verbatim: item)
                    .font(.parley.body)
                    .foregroundStyle(Color(.label))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Theme.primary.opacity(0.35), lineWidth: 1))
    }

    private func card(_ group: Group, current: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: group.mode == .lull ? "questionmark.bubble" : "lightbulb")
                .font(.parley.subheadline)
                .foregroundStyle(current ? Theme.primary : Color(.tertiaryLabel))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                ForEach(group.items) { item in
                    Text(verbatim: item.text)
                        .font(current ? .parley.body : .parley.subheadline)
                        .foregroundStyle(current ? Color(.label) : Color(.secondaryLabel))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: Self.clock(group.atMs))
                .font(.parley.caption.monospacedDigit())
                .foregroundStyle(Color(.tertiaryLabel))
        }
        .padding(12)
        .background(
            current ? Color(.systemBackground) : Color.clear,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(current ? Theme.primary.opacity(0.35) : Color.clear, lineWidth: 1))
        .accessibilityElement(children: .combine)
    }

    private func message(_ text: LocalizedStringKey) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "lightbulb")
                .font(.system(size: 26))
                .foregroundStyle(Color(.tertiaryLabel))
            Text(text)
                .font(.parley.subheadline)
                .foregroundStyle(Color(.secondaryLabel))
                .multilineTextAlignment(.center)
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private static func clock(_ ms: Double) -> String {
        let s = Int(ms / 1000)
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}
