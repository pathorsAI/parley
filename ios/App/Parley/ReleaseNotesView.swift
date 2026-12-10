import AVKit
import ParleyKit
import SwiftUI

/// Settings → What's New: every note this version ships, and next to it the
/// Feature guide — both from the bundled `announcements/` folder (see
/// `announcements/README.md`), the same files the What's New sheet reads.
///
/// White page, like the Library: no cards, entries apart by whitespace and a
/// hairline, one weight of title per entry. Which tab it opens on is
/// `ReleaseNotesBundle.defaultTab` — the guide for a new install's first two
/// weeks, the list after that.
struct ReleaseNotesView: View {
    @ObservedObject private var gettingStarted = GettingStartedStore.shared
    @State private var tab: ReleaseNotesBundle.Tab

    private let updates: [ReleaseNotesBundle.Item]
    private let guide: [FeatureGuideEntry]

    /// The UI language, resolved as the What's New sheet resolves it.
    private let localization = Bundle.main.preferredLocalizations.first ?? "en"

    /// - Parameter tab: opens on this tab instead of the default (the demo
    ///   route uses it).
    @MainActor
    init(
        store: AnnouncementStore? = nil, appVersion: String? = nil,
        tab: ReleaseNotesBundle.Tab? = nil, now: Date = Date()
    ) {
        let store = store ?? .shared
        let appVersion = appVersion ?? AnnouncementStore.appVersion
        let bundle = ReleaseNotesBundle.make(
            notes: store.bundled, features: store.features, appVersion: appVersion)
        updates = bundle.updates
        guide = bundle.guide
        _tab = State(
            initialValue: tab ?? ReleaseNotesBundle.defaultTab(installedAt: store.installedAt, now: now))
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Section", selection: $tab) {
                Text("What's New").tag(ReleaseNotesBundle.Tab.updates)
                Text("Feature guide").tag(ReleaseNotesBundle.Tab.guide)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 4)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    switch tab {
                    case .updates: updatesList
                    case .guide: guideList
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 32)
            }
            .contentMargins(.bottom, SettingsMetrics.bottomClearance, for: .scrollContent)
        }
        .background(Theme.background)
        .navigationTitle("What's New")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: updates

    @ViewBuilder
    private var updatesList: some View {
        if updates.isEmpty {
            Text("Nothing new yet")
                .font(.parley.subheadline)
                .foregroundStyle(Color(.secondaryLabel))
                .padding(.top, 24)
        } else {
            ForEach(Array(updates.enumerated()), id: \.element.id) { index, item in
                if index > 0 { hairline }
                if let copy = item.note.copy(forLocalization: localization) {
                    noteEntry(item, copy: copy)
                }
            }
        }
    }

    private func noteEntry(_ item: ReleaseNotesBundle.Item, copy: Announcement.Copy) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: copy.badge)
                .font(.parley.caption)
                .foregroundStyle(Color(.secondaryLabel))
            title(copy.title)
                .padding(.top, 4)
            Text(verbatim: copy.body)
                .font(.parley.subheadline)
                .foregroundStyle(Color(.label))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 8)
            Text(verbatim: copy.also)
                .font(.parley.footnote)
                .foregroundStyle(Color(.secondaryLabel))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 8)
            media(item.note.media)
            if !item.howTo.isEmpty {
                howTo(item.howTo)
                    .padding(.top, 16)
            }
        }
        .padding(.vertical, 24)
    }

    private func howTo(_ features: [FeatureGuideEntry]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("How to")
                .font(.parley.footnote.weight(.semibold))
                .foregroundStyle(Color(.secondaryLabel))
                .accessibilityAddTraits(.isHeader)
            ForEach(features) { feature in
                if let copy = feature.copy(forLocalization: localization) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: copy.title)
                            .font(.parley.subheadlineEmphasized)
                            .foregroundStyle(Color(.label))
                        steps(copy.steps)
                    }
                }
            }
        }
    }

    // MARK: guide

    private var guideList: some View {
        ForEach(Array(guide.enumerated()), id: \.element.id) { index, feature in
            if index > 0 { hairline }
            if let copy = feature.copy(forLocalization: localization) {
                featureEntry(feature, copy: copy)
            }
        }
    }

    private func featureEntry(_ feature: FeatureGuideEntry, copy: FeatureGuideEntry.Copy) -> some View {
        let done = isDone(feature)
        return VStack(alignment: .leading, spacing: 0) {
            if let area = copy.area {
                Text(verbatim: area)
                    .font(.parley.caption)
                    .foregroundStyle(Color(.secondaryLabel))
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                title(copy.title)
                if done {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.parley.body)
                        .foregroundStyle(Theme.success)
                        .accessibilityLabel(Text("Done"))
                }
            }
            .padding(.top, 4)
            Text(verbatim: copy.body)
                .font(.parley.subheadline)
                .foregroundStyle(Color(.label))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 8)
            steps(copy.steps)
                .padding(.top, 12)
            media(feature.media)
        }
        .padding(.vertical, 24)
    }

    /// Whether the getting-started item pointing at this feature is ticked.
    private func isDone(_ feature: FeatureGuideEntry) -> Bool {
        guard let step = GettingStartedStep.allCases.first(where: { $0.featureID == feature.id })
        else { return false }
        return gettingStarted.state[step]
    }

    // MARK: pieces

    private func title(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.parley.dmSans(ParleyTypography.Face.bold, size: 18, relativeTo: .headline))
            .foregroundStyle(Color(.label))
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }

    private func steps(_ steps: [String]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: "\(index + 1).")
                        .font(.parley.subheadline.monospacedDigit())
                        .foregroundStyle(Color(.secondaryLabel))
                        .frame(minWidth: 18, alignment: .leading)
                    Text(verbatim: step)
                        .font(.parley.subheadline)
                        .foregroundStyle(Color(.label))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// The entry's pictures, then its one video (the format allows one).
    @ViewBuilder
    private func media(_ items: [Announcement.Media]?) -> some View {
        let items = items ?? []
        let images = items.compactMap { item in item.image.flatMap(URL.init(string:)).map { (item, $0) } }
        let video = items.first { $0.video != nil }
        if !images.isEmpty || video != nil {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(images.enumerated()), id: \.offset) { _, pair in
                    ReleaseNotesImage(
                        url: pair.1, alt: pair.0.alt(forLocalization: localization))
                }
                if let video, let url = video.video.flatMap(URL.init(string:)) {
                    ReleaseNotesVideo(
                        url: url, poster: video.poster.flatMap(URL.init(string:)),
                        alt: video.alt(forLocalization: localization))
                }
            }
            .padding(.top, 16)
        }
    }

    private var hairline: some View {
        Rectangle()
            .fill(Color(.separator))
            .frame(height: 0.5)
    }
}

/// A screenshot from `assets.pathors.com`, with its alt text for VoiceOver.
private struct ReleaseNotesImage: View {
    let url: URL
    let alt: String?

    var body: some View {
        AsyncImage(url: url) { phase in
            if let image = phase.image {
                image.resizable().scaledToFit()
            } else {
                Color(.secondarySystemFill).aspectRatio(16 / 10, contentMode: .fit)
            }
        }
        .frame(maxWidth: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityElement()
        .accessibilityAddTraits(.isImage)
        .accessibilityLabel(Text(verbatim: alt ?? ""))
    }
}

/// The entry's video: its poster until tapped, then the system player.
private struct ReleaseNotesVideo: View {
    let url: URL
    let poster: URL?
    let alt: String?

    @State private var player: AVPlayer?

    var body: some View {
        Group {
            if let player {
                VideoPlayer(player: player)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .onDisappear { player.pause() }
            } else {
                Button {
                    let player = AVPlayer(url: url)
                    self.player = player
                    player.play()
                } label: {
                    AsyncImage(url: poster) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFit()
                        } else {
                            Color(.secondarySystemFill).aspectRatio(16 / 9, contentMode: .fit)
                        }
                    }
                    .overlay {
                        Image(systemName: "play.circle.fill")
                            .font(.system(size: 44))
                            .symbolRenderingMode(.palette)
                            .foregroundStyle(.white, .black.opacity(0.45))
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: alt ?? ""))
                .accessibilityHint(Text("Play video"))
            }
        }
        .frame(maxWidth: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
