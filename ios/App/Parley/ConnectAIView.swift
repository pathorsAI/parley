import ParleyKit
import SwiftUI
import UIKit

/// Settings › Connect AI: the whole library to an AI, over Parley Cloud's MCP
/// server — not one meeting (#810). Two things and no more: "Add to Claude",
/// which opens claude.ai's add-custom-connector form with Parley's name and
/// server address filled in, so the user only taps Connect there (the deep
/// link the Pathors platform's Add to Claude uses); and the server address
/// with a copy button, for any other AI that takes a custom MCP connector.
struct ConnectAIView: View {
    @State private var copied = false
    /// The AIs this account has connected. Nothing reports it yet — the cloud
    /// has no endpoint for its OAuth grants — so outside the demo it is empty
    /// and the page is the Add to Claude button.
    @State private var connections: [AIConnection] = AIConnection.initial
    @State private var disconnecting: AIConnection?

    private var claudeConnected: Bool { connections.contains { $0.brand == .claude } }

    /// Parley Cloud's MCP endpoint, the cloud API's `/mcp`.
    static let mcpServerURL = CloudClient.defaultBaseURL.appending(path: "mcp")

    /// claude.ai's add-custom-connector modal, prefilled with Parley's name and
    /// server address.
    static var addToClaudeURL: URL {
        var c = URLComponents(string: "https://claude.ai/customize/connectors")!
        c.queryItems = [
            URLQueryItem(name: "modal", value: "add-custom-connector"),
            URLQueryItem(name: "connectorName", value: "Parley"),
            URLQueryItem(name: "connectorUrl", value: mcpServerURL.absoluteString),
        ]
        return c.url!
    }

    var body: some View {
        SettingsPageScroll {
            if !connections.isEmpty { connectedGroup }
            // Once Claude is connected, its button has nothing left to do.
            if !claudeConnected { addToClaudeButton }
            otherAIGroup
        }
        .navigationTitle("Connect AI")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(
            disconnecting.map { Text("Disconnect \($0.name)?") } ?? Text(verbatim: ""),
            isPresented: Binding(
                get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }),
            titleVisibility: .visible,
            presenting: disconnecting
        ) { conn in
            Button("Disconnect", role: .destructive) {
                withAnimation { connections.removeAll { $0.id == conn.id } }
            }
        } message: { conn in
            Text("\(conn.name) will no longer be able to read your recordings.")
        }
    }

    /// 已連接: each AI with access, when it last read anything, and a way to
    /// take that access back.
    private var connectedGroup: some View {
        SettingsGroup(header: "Connected") {
            ForEach(Array(connections.enumerated()), id: \.element.id) { index, conn in
                if index > 0 { SettingsDivider() }
                HStack(spacing: 12) {
                    conn.badge
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: conn.name)
                            .font(.parley.bodyEmphasized)
                            .foregroundStyle(Color(.label))
                        Text("Last used \(conn.lastUsed.formatted(.relative(presentation: .named)))")
                            .font(.parley.footnote)
                            .foregroundStyle(Color(.secondaryLabel))
                    }
                    Spacer(minLength: 8)
                    Button("Disconnect") { disconnecting = conn }
                        .font(.parley.subheadline)
                        .foregroundStyle(Theme.destructive)
                        .buttonStyle(.borderless)
                }
                .settingsRow()
            }
        }
    }

    private var addToClaudeButton: some View {
            Link(destination: Self.addToClaudeURL) {
                HStack(spacing: 8) {
                    Image("ClaudeMark")
                        .resizable()
                        .renderingMode(.template)
                        .frame(width: 18, height: 18)
                        .accessibilityHidden(true)
                    Text("Add to Claude")
                        .font(.parley.bodyEmphasized)
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: 50)
                .background(
                    Self.clay,
                    in: RoundedRectangle(cornerRadius: SettingsMetrics.cornerRadius, style: .continuous))
            }
    }

    // For any other AI that takes a custom MCP connector.
    private var otherAIGroup: some View {
            SettingsGroup(header: "Other AI: MCP server address") {
                HStack(spacing: 12) {
                    Text(verbatim: Self.mcpServerURL.absoluteString)
                        .font(.parley.body.monospaced())
                        .foregroundStyle(Color(.label))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                    Spacer(minLength: 8)
                    Button {
                        UIPasteboard.general.string = Self.mcpServerURL.absoluteString
                        withAnimation { copied = true }
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            withAnimation { copied = false }
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .contentTransition(.symbolEffect(.replace))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(copied ? Text("Copied") : Text("Copy"))
                }
                .padding(.leading, SettingsMetrics.rowInset)
                .padding(.trailing, 4)
                .frame(minHeight: SettingsMetrics.rowMinHeight)
            }
    }

    /// Claude's clay, a step darker so white text clears 4.5:1 — the Pathors
    /// platform's Add to Claude button.
    private static let clay = Color(red: 0xB8 / 255, green: 0x55 / 255, blue: 0x35 / 255)
}

/// An AI that holds access to this account's library over the cloud MCP.
struct AIConnection: Identifiable, Equatable {
    let id: String
    /// The name the AI registered with when it connected ("Claude", "ChatGPT").
    let name: String
    let lastUsed: Date

    var brand: AIBrand { AIBrand(clientName: name) }
    /// The AI's own mark on its brand colour; an AI we have no mark for, its
    /// initial on grey.
    var badge: some View { AIBrandBadge(brand: brand, name: name) }

    @MainActor static var initial: [AIConnection] {
        #if DEBUG
            // `-ParleyDemoAIConnected YES`: the page as it reads once a few
            // AIs are connected, on made-up data.
            if ScreenshotDemo.servesFixtures, UserDefaults.standard.bool(forKey: "ParleyDemoAIConnected") {
                let now = Date()
                return [
                    AIConnection(id: "demo-claude", name: "Claude", lastUsed: now.addingTimeInterval(-25 * 60)),
                    AIConnection(id: "demo-chatgpt", name: "ChatGPT", lastUsed: now.addingTimeInterval(-26 * 3600)),
                    AIConnection(id: "demo-gemini", name: "Gemini", lastUsed: now.addingTimeInterval(-4 * 86400)),
                ]
            }
        #endif
        return []
    }
}

/// Which AI a connection is, read from the name it connected with. Marks are
/// Simple Icons' (CC0), drawn white on each brand's own colour.
enum AIBrand: Equatable {
    case claude, chatGPT, gemini, perplexity, copilot, other

    init(clientName: String) {
        let n = clientName.lowercased()
        if n.contains("claude") || n.contains("anthropic") {
            self = .claude
        } else if n.contains("chatgpt") || n.contains("openai") {
            self = .chatGPT
        } else if n.contains("gemini") {
            self = .gemini
        } else if n.contains("perplexity") {
            self = .perplexity
        } else if n.contains("copilot") {
            self = .copilot
        } else {
            self = .other
        }
    }

    var mark: String? {
        switch self {
        case .claude: "ClaudeMark"
        case .chatGPT: "OpenAIMark"
        case .gemini: "GeminiMark"
        case .perplexity: "PerplexityMark"
        case .copilot: "CopilotMark"
        case .other: nil
        }
    }

    var color: Color {
        switch self {
        case .claude: Color(red: 0xB8 / 255, green: 0x55 / 255, blue: 0x35 / 255)
        case .chatGPT, .copilot: .black
        case .gemini: Color(red: 0x8E / 255, green: 0x75 / 255, blue: 0xB2 / 255)
        case .perplexity: Color(red: 0x1F / 255, green: 0xB8 / 255, blue: 0xCD / 255)
        case .other: Color(.systemGray3)
        }
    }
}

struct AIBrandBadge: View {
    let brand: AIBrand
    let name: String

    var body: some View {
        ZStack {
            Circle().fill(brand.color)
            // A black badge on the dark page needs an edge to stand on.
            Circle().strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5)
            if let mark = brand.mark {
                Image(mark).resizable().renderingMode(.template)
                    .foregroundStyle(.white).frame(width: 17, height: 17)
            } else {
                Text(verbatim: String(name.prefix(1)).uppercased())
                    .font(.parley.subheadlineEmphasized)
                    .foregroundStyle(.white)
            }
        }
        .frame(width: 32, height: 32)
        .accessibilityHidden(true)
    }
}
