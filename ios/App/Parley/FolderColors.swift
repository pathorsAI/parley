import Observation
import SwiftUI
import UIKit

/// A folder's colour mark: a fixed palette the user picks from to tell folders
/// apart at a glance (clients, internal, study…). No colour is the default and
/// draws the folder exactly as before.
///
/// The palette is Parley's own. Blue is the folder's pressed blue; the others
/// are drawn the same way at the same lightness and saturation: a pale top that
/// fades to white in light mode, a mid tone that fades to a deep shade of the
/// same hue in dark mode — so a coloured folder reads as the pressed folder in
/// another colour, never as a different material. No red and no orange: those
/// are the app's recording, delete and sync-warning colours, and a folder
/// wearing one would look like it had something wrong with it.
enum FolderColor: String, CaseIterable, Identifiable {
    case blue, teal, green, yellow, purple, rose

    var id: String { rawValue }

    /// The menu's name for it.
    var title: LocalizedStringKey {
        switch self {
        case .blue: "Blue"
        case .teal: "Teal"
        case .green: "Green"
        case .yellow: "Yellow"
        case .purple: "Purple"
        case .rose: "Rose"
        }
    }

    /// The front's gradient, top to bottom — the FolderFront drawing's own
    /// vertical gradient, in this colour.
    var frontTop: Color { Color(uiColor: frontTopUI) }
    var frontBottom: Color { Color(uiColor: frontBottomUI) }

    /// The small mark beside the folder's name, wherever the folder is listed.
    var dot: Color { Color(uiColor: dotUI) }

    private var frontTopUI: UIColor {
        switch self {
        case .blue: Self.adaptive(0xD6E6FB, 0x26507F)
        case .teal: Self.adaptive(0xD2ECEE, 0x23636B)
        case .green: Self.adaptive(0xD8EEDF, 0x2A6444)
        case .yellow: Self.adaptive(0xF6EACB, 0x6E5A26)
        case .purple: Self.adaptive(0xE2E1F7, 0x3F4078)
        case .rose: Self.adaptive(0xF5E0E3, 0x6E3442)
        }
    }

    private var frontBottomUI: UIColor {
        switch self {
        case .blue: Self.adaptive(0xFFFFFF, 0x162741)
        case .teal: Self.adaptive(0xFFFFFF, 0x153338)
        case .green: Self.adaptive(0xFFFFFF, 0x173426)
        case .yellow: Self.adaptive(0xFFFFFF, 0x372D15)
        case .purple: Self.adaptive(0xFFFFFF, 0x20213F)
        case .rose: Self.adaptive(0xFFFFFF, 0x381B23)
        }
    }

    var dotUI: UIColor {
        switch self {
        case .blue: Self.adaptive(0x1469D4, 0x4C9AF0)
        case .teal: Self.adaptive(0x1B8E99, 0x3BBFCA)
        case .green: Self.adaptive(0x2E8F57, 0x4CBF7F)
        case .yellow: Self.adaptive(0xC49A1E, 0xE8BF4A)
        case .purple: Self.adaptive(0x5F5BC9, 0x908CF0)
        case .rose: Self.adaptive(0xC45A70, 0xEC8599)
        }
    }

    private static func adaptive(_ light: UInt32, _ dark: UInt32) -> UIColor {
        UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) }
    }
}

/// Which folder carries which colour, by folder id, kept on this device.
///
/// LOCAL ONLY for now, like the desktop's pin and archive flags: the cloud
/// `folder` table has no column for a colour yet, so the mark does not follow
/// the folder to another device. A folder that is deleted leaves a stale entry
/// behind, which is harmless — no folder will have that id again.
@MainActor @Observable
final class FolderColorStore {
    static let shared = FolderColorStore()

    private static let key = "ParleyFolderColors"
    private var colors: [String: FolderColor]

    private init() {
        let raw = UserDefaults.standard.dictionary(forKey: Self.key) as? [String: String] ?? [:]
        var colors = raw.compactMapValues(FolderColor.init(rawValue:))
        #if DEBUG
            // The demo's folders come coloured, so the library screenshots show
            // the marks without a tap.
            if ScreenshotDemo.servesFixtures, colors.isEmpty {
                colors = ["f-renewals": .blue, "f-new": .green, "f-org-accounts": .yellow]
            }
        #endif
        self.colors = colors
    }

    func color(for folderId: String) -> FolderColor? { colors[folderId] }

    func set(_ color: FolderColor?, for folderId: String) {
        colors[folderId] = color
        UserDefaults.standard.set(colors.mapValues(\.rawValue), forKey: Self.key)
    }
}

/// The small round mark a coloured folder carries beside its name.
struct FolderColorDot: View {
    let color: FolderColor
    var size: CGFloat = 8

    var body: some View {
        Circle()
            .fill(color.dot)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// "Color" in a folder's long-press menu: the palette, with the current one
/// ticked, and None to take the mark off.
struct FolderColorMenu: View {
    let folderId: String
    private var store: FolderColorStore { .shared }

    var body: some View {
        Menu {
            Picker(
                "Color",
                selection: Binding(
                    get: { store.color(for: folderId) },
                    set: { store.set($0, for: folderId) })
            ) {
                Text("None").tag(FolderColor?.none)
                ForEach(FolderColor.allCases) { c in
                    // Menus draw symbols in the label colour; an original-mode
                    // image keeps each swatch its own colour.
                    Label {
                        Text(c.title)
                    } icon: {
                        Image(uiImage: c.menuSwatch)
                    }
                    .tag(FolderColor?.some(c))
                }
            }
            .pickerStyle(.inline)
        } label: {
            Label("Color", systemImage: "paintpalette")
        }
    }
}

extension FolderColor {
    /// The colour as a menu item's icon. Menus draw symbols in the label
    /// colour; an original-mode image keeps the swatch its own colour.
    var menuSwatch: UIImage {
        let image = UIImage(systemName: "circle.fill") ?? UIImage()
        return image.withTintColor(dotUI, renderingMode: .alwaysOriginal)
    }
}

/// "Delete" in a folder's long-press menu. The menu draws the destructive
/// title in red but leaves an SF Symbol in the label colour, so the trash glyph
/// is handed over already red: icon and word in the same colour.
struct FolderDeleteMenuButton: View {
    let action: () -> Void

    var body: some View {
        Button(role: .destructive, action: action) {
            Label {
                Text("Delete")
            } icon: {
                Image(
                    uiImage: (UIImage(systemName: "trash") ?? UIImage())
                        .withTintColor(.systemRed, renderingMode: .alwaysOriginal))
            }
        }
    }
}
