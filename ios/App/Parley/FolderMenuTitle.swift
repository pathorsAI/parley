import ParleyKit
import SwiftUI

/// The recordings list's title as its folder switch: the page's name and a
/// chevron, and under it a short menu — 全部錄音 and 未歸檔, then every folder
/// in a list of its own height that scrolls, then "New folder". Every folder
/// carries the same round mark, in its colour or in the uncoloured grey, so the
/// list reads as one kind of thing.
///
/// A popover rather than the system title menu: the system menu grows to the
/// screen's height before it scrolls, and its items cannot hold a grey dot,
/// so a long folder list pushed 全部錄音 and New folder out of reach.
struct FolderMenuTitle: View {
    let title: String
    let folders: [CloudFolder]
    /// The page showing now: nil = all recordings, `unfiledPage`, or a folder id.
    let current: String?
    let unfiledPage: String
    @Binding var isPresented: Bool
    let onSelect: (String?) -> Void
    let onNewFolder: () -> Void

    var body: some View {
        Button {
            isPresented = true
        } label: {
            HStack(spacing: 5) {
                Text(verbatim: title)
                    .font(.parley.bodyEmphasized)
                    .foregroundStyle(Color(.label))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.parley.caption2.weight(.bold))
                    .foregroundStyle(Color(.secondaryLabel))
                    .rotationEffect(.degrees(isPresented ? 180 : 0))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
        .accessibilityHint(Text("Choose a folder"))
        .popover(isPresented: $isPresented, arrowEdge: .top) {
            FolderMenu(
                folders: folders, current: current, unfiledPage: unfiledPage,
                choose: { page in
                    isPresented = false
                    onSelect(page)
                },
                newFolder: {
                    isPresented = false
                    onNewFolder()
                })
                .presentationCompactAdaptation(.popover)
        }
        .animation(.easeInOut(duration: 0.2), value: isPresented)
    }
}

private struct FolderMenu: View {
    let folders: [CloudFolder]
    let current: String?
    let unfiledPage: String
    let choose: (String?) -> Void
    let newFolder: () -> Void

    private static let rowHeight: CGFloat = 44
    /// Six and a half rows: the half row says there is more below.
    private static let foldersMaxHeight: CGFloat = rowHeight * 6.5
    private var colors: FolderColorStore { .shared }

    var body: some View {
        VStack(spacing: 0) {
            row(String(localized: "All recordings"), page: nil) {
                Image(systemName: "tray.full")
                    .foregroundStyle(Color(.secondaryLabel))
            }
            row(String(localized: "Unfiled"), page: unfiledPage) {
                Image(systemName: "tray")
                    .foregroundStyle(Color(.secondaryLabel))
            }
            if !folders.isEmpty {
                Divider()
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(folders) { f in
                                row(f.name, page: f.id) {
                                    Circle()
                                        .fill(colors.color(for: f.id)?.dot ?? Color(.systemGray3))
                                        .frame(width: 12, height: 12)
                                }
                                .id(f.id)
                            }
                        }
                    }
                    .frame(
                        height: min(CGFloat(folders.count) * Self.rowHeight, Self.foldersMaxHeight))
                    .scrollBounceBehavior(.basedOnSize)
                    // Opens on the folder showing, wherever it is in the list.
                    .onAppear {
                        if let current, folders.contains(where: { $0.id == current }) {
                            proxy.scrollTo(current, anchor: .center)
                        }
                    }
                }
            }
            Divider()
            Button(action: newFolder) {
                HStack(spacing: 10) {
                    Color.clear.frame(width: 14)
                    Image(systemName: "folder.badge.plus")
                        .frame(width: 20)
                    Text("New folder")
                    Spacer(minLength: 0)
                }
                .font(.parley.body)
                .foregroundStyle(Theme.primary)
                .padding(.horizontal, 14)
                .frame(height: Self.rowHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .frame(width: 260)
        .padding(.vertical, 6)
    }

    private func row<Icon: View>(
        _ title: String, page: String?, @ViewBuilder icon: () -> Icon
    ) -> some View {
        let selected = page == current
        return Button {
            choose(page)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "checkmark")
                    .font(.parley.caption.weight(.semibold))
                    .foregroundStyle(Theme.primary)
                    .opacity(selected ? 1 : 0)
                    .frame(width: 14)
                    .accessibilityHidden(true)
                icon()
                    .frame(width: 20)
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(selected ? .parley.bodyEmphasized : .parley.body)
                    .foregroundStyle(Color(.label))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .frame(height: Self.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
