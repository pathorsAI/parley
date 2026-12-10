import Foundation

/// One entry of the Feature guide, as written in `announcements/features/*.json`
/// (`"type": "feature"`). Where a note says what changed in a version, a
/// feature says how to do something, and is rewritten when the feature changes
/// rather than appended to. See `announcements/README.md`.
public struct FeatureGuideEntry: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    /// Always `"feature"` on disk; kept so the value round-trips.
    public var type: String?
    /// Guide order, smaller first. Absent means `defaultOrder`.
    public var order: Int?
    public var audience: AnnouncementAudience?
    public var cta: Announcement.CallToAction?
    public var media: [Announcement.Media]?
    public var copy: [String: Copy]

    public static let defaultOrder = 100

    public init(
        id: String, order: Int? = nil, audience: AnnouncementAudience? = nil,
        cta: Announcement.CallToAction? = nil, media: [Announcement.Media]? = nil,
        copy: [String: Copy]
    ) {
        self.id = id
        self.type = "feature"
        self.order = order
        self.audience = audience
        self.cta = cta
        self.media = media
        self.copy = copy
    }

    public var sortOrder: Int { order ?? Self.defaultOrder }

    /// A feature's words in one language. `title`, `body` and `steps` (1–5)
    /// are required; the rest are optional.
    public struct Copy: Codable, Equatable, Sendable {
        public var title: String
        public var body: String
        public var steps: [String]
        /// The small line above the title: which part of the app it is in.
        public var area: String?
        public var badge: String?
        public var also: String?
        public var button: String?

        public init(
            title: String, body: String, steps: [String], area: String? = nil,
            badge: String? = nil, also: String? = nil, button: String? = nil
        ) {
            self.title = title
            self.body = body
            self.steps = steps
            self.area = area
            self.badge = badge
            self.also = also
            self.button = button
        }
    }

    /// The copy for a UI language, resolved exactly as
    /// `Announcement.copy(forLocalization:)` resolves it.
    public func copy(forLocalization localization: String) -> Copy? {
        copy[Announcement.localeKey(forLocalization: localization)] ?? copy[Announcement.english]
    }
}

/// Reads an `announcements/` folder recursively and sorts what it finds by
/// `type`: notes (no `type`, or `"note"`) and feature-guide entries
/// (`"feature"`). `config.json` at the top and files whose name starts with
/// `_` are not entries; a `type` this build does not know is skipped.
///
/// The app bundles the folder as a folder reference and the tests read the
/// repository copy through `#filePath`; both go through here so the two can
/// never disagree about what a valid file is.
public enum ReleaseNotesCatalog {
    public enum EntryType: Equatable, Sendable {
        case note
        case feature
        case unknown(String)
    }

    public static func load(directory: URL) -> (notes: [Announcement], features: [FeatureGuideEntry]) {
        var notes: [Announcement] = []
        var features: [FeatureGuideEntry] = []
        for url in entryFiles(in: directory) {
            guard let data = try? Data(contentsOf: url), let type = try? entryType(of: data)
            else { continue }
            switch type {
            case .note:
                if let note = try? AnnouncementCatalog.decode(data) { notes.append(note) }
            case .feature:
                if let feature = try? decodeFeature(data) { features.append(feature) }
            case .unknown:
                continue
            }
        }
        return (notes, features)
    }

    /// Every entry file under `directory`, in relative-path order: `*.json`,
    /// recursively, minus the top-level `config.json` and anything named `_*`.
    public static func entryFiles(in directory: URL) -> [URL] {
        var found: [(path: String, url: URL)] = []
        func walk(_ folder: URL, prefix: String) {
            let children =
                (try? FileManager.default.contentsOfDirectory(
                    at: folder, includingPropertiesForKeys: [.isDirectoryKey],
                    options: [.skipsHiddenFiles])) ?? []
            for child in children {
                let name = child.lastPathComponent
                let relative = prefix.isEmpty ? name : "\(prefix)/\(name)"
                let isDirectory =
                    (try? child.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory ?? false
                if isDirectory {
                    walk(child, prefix: relative)
                } else if child.pathExtension == "json", !name.hasPrefix("_"),
                    relative != "config.json"
                {
                    found.append((relative, child))
                }
            }
        }
        walk(directory, prefix: "")
        return found.sorted { $0.path < $1.path }.map(\.url)
    }

    /// The entry's `type`, read without decoding the rest.
    public static func entryType(of data: Data) throws -> EntryType {
        struct Peek: Decodable { let type: String? }
        switch try JSONDecoder().decode(Peek.self, from: data).type {
        case nil, "note": return .note
        case "feature": return .feature
        case let other?: return .unknown(other)
        }
    }

    public static func decodeFeature(_ data: Data) throws -> FeatureGuideEntry {
        try JSONDecoder().decode(FeatureGuideEntry.self, from: data)
    }
}

/// What Settings → What's New shows, as pure rules over values.
public enum ReleaseNotesBundle {
    /// One row of the updates list: a note and the features it points at.
    public struct Item: Equatable, Identifiable, Sendable {
        public var note: Announcement
        /// The note's `features`, in the order it lists them, minus any id the
        /// folder has no entry for.
        public var howTo: [FeatureGuideEntry]

        public var id: String { note.id }

        public init(note: Announcement, howTo: [FeatureGuideEntry]) {
            self.note = note
            self.howTo = howTo
        }
    }

    public enum Tab: String, CaseIterable, Sendable {
        case updates
        case guide
    }

    /// New installs open on the guide for this many days.
    public static let guideDefaultDays = 14

    /// - updates: notes that ship on iOS in the running version or earlier,
    ///   newest first (`ships.ios` descending, then id descending). Every
    ///   kind and every audience is listed — the list is a record, not a
    ///   pop-up. An unreadable running version lists nothing.
    /// - guide: every feature, by `order` (default 100) then English title.
    public static func make(
        notes: [Announcement], features: [FeatureGuideEntry], appVersion: String
    ) -> (updates: [Item], guide: [FeatureGuideEntry]) {
        let byID = Dictionary(features.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        var released: [(Announcement, AppVersion)] = []
        if let running = AppVersion(appVersion) {
            released = notes.compactMap { note in
                guard let raw = note.ships.ios, let ships = AppVersion(raw), ships <= running
                else { return nil }
                return (note, ships)
            }
        }
        let updates =
            released
            .sorted { a, b in a.1 == b.1 ? a.0.id > b.0.id : a.1 > b.1 }
            .map { note, _ in
                Item(note: note, howTo: (note.features ?? []).compactMap { byID[$0] })
            }

        let guide = features.sorted { a, b in
            if a.sortOrder != b.sortOrder { return a.sortOrder < b.sortOrder }
            return (a.copy[Announcement.english]?.title ?? a.id)
                < (b.copy[Announcement.english]?.title ?? b.id)
        }
        return (updates, guide)
    }

    /// The guide for `guideDefaultDays` after a fresh install; the list
    /// afterwards, and whenever the install date is unknown (everyone who
    /// updated into this).
    public static func defaultTab(installedAt: Date?, now: Date) -> Tab {
        guard let installedAt else { return .updates }
        let window = TimeInterval(guideDefaultDays) * 86_400
        return now.timeIntervalSince(installedAt) < window ? .guide : .updates
    }
}
