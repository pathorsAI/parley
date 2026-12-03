import ParleyKit
import SwiftUI

/// The personal dictionary, made visible.
///
/// Most of this screen was learned without being asked for, which is the
/// reason the screen exists at all: a feature that quietly rewrites what someone
/// dictates has to be a list they can read and a row they can delete. The
/// mechanism is `LexiconStore`; this is where a person edits it — adding a
/// correction outright ("Add correction", the same sheet as "Fix this word" in
/// the dictation history), a term, or taking either away.
///
/// Signed in, the dictionary also syncs with the account (`DictionarySyncModel`)
/// — the user's terms and confirmed corrections — and a line at the top says
/// when it last did.
struct PersonalDictionaryView: View {
    /// Read once per appearance rather than observed. The keyboard writes this
    /// file from another process, and there is nothing to observe across that
    /// boundary — but nothing here is live either: a correction learned while
    /// this screen is open shows up the next time it is opened, which is soon
    /// enough for a list of words.
    @State private var lexicon = Lexicon()
    @State private var newTerm = ""
    @State private var showClearConfirmation = false
    @State private var correction: LexiconCorrectionDraft?
    @ObservedObject private var sync = DictionarySyncModel.shared

    var body: some View {
        List {
            if sync.active, sync.status != .idle {
                // A quiet line above the cards rather than a row that looks
                // tappable.
                DictionarySyncStatusLine(status: sync.status)
                    .settingsListCaption(top: 8)
            }
            correctionsGroup
            termsGroup
            if !lexicon.pairs.isEmpty || !lexicon.terms.isEmpty {
                clearGroup
            }
        }
        // Pushed from Settings, so it wears Settings' cards: `Theme.background`
        // with `Theme.card` groups. It stays a `List` for swipe-to-delete, and
        // each row draws its own slice of its card — see `settingsListRow`.
        .modifier(SettingsListPage())
        .navigationTitle("Personal dictionary")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { lexicon = LexiconStore.load() }
        // A sync may have just rewritten the file — re-read it.
        .onChange(of: sync.revision) { lexicon = LexiconStore.load() }
        .sheet(item: $correction) { draft in
            LexiconCorrectionSheet(heard: draft.heard) { original, replacement in
                LexiconStore.recordConfirmed(original: original, replacement: replacement)
                lexicon = LexiconStore.load()
            }
        }
        .confirmationDialog(
            "Clear your personal dictionary?", isPresented: $showClearConfirmation,
            titleVisibility: .visible
        ) {
            Button("Clear everything", role: .destructive) {
                DictionarySyncModel.shared.noteCleared()
                LexiconStore.removeAll()
                lexicon = LexiconStore.load()
            }
        } message: {
            Text("Removes every auto-correction and common word, on your other signed-in devices too.")
        }
    }

    // MARK: learned corrections

    @ViewBuilder
    private var correctionsGroup: some View {
        SettingsSection.header("Auto-corrections")
            .accessibilityAddTraits(.isHeader)
            .settingsListCaption(top: 16, bottom: 6)
        Button {
            correction = LexiconCorrectionDraft(heard: "")
        } label: {
            Label("Add correction", systemImage: "plus")
                .font(.parley.subheadlineEmphasized)
        }
        .buttonStyle(SettingsRowButtonStyle())
        // Something always follows it: the empty line or the corrections.
        .settingsListRow(.first)
        if lexicon.pairs.isEmpty {
            Text("None yet")
                .font(.parley.subheadline)
                .foregroundStyle(Color(.secondaryLabel))
                .settingsRow()
                .settingsListRow(.last)
        } else {
            // Newest first, so a correction just learned sits where the
            // person who made it will look for it.
            let pairs = lexicon.pairsByRecency
            ForEach(Array(pairs.enumerated()), id: \.element.id) { index, pair in
                correctionRow(pair)
                    .settingsRow()
                    .settingsListRow(.of(index: index, count: pairs.count, before: true))
            }
            .onDelete(perform: deletePairs)
        }
        SettingsSection.footer("Fix the same word twice and it's fixed for you from then on. Swipe left to remove one.")
            .settingsListCaption(top: 6)
    }

    /// What was heard, an arrow, what the user meant — and how many times they
    /// have said so. The count is the honest thing to show: it is what decides
    /// whether the row is doing anything yet.
    private func correctionRow(_ pair: LexiconPair) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: pair.original)
                .foregroundStyle(Color(.secondaryLabel))
            Image(systemName: "arrow.right")
                .font(.parley.caption)
                .foregroundStyle(Color(.secondaryLabel))
            Text(verbatim: pair.replacement)
                .font(.parley.bodyEmphasized)
            Spacer(minLength: 8)
            if pair.count >= Lexicon.autoApplyThreshold {
                // Verbatim: a digit and a multiplication sign read the same in
                // both localizations, and a catalog key for them would be
                // noise.
                Text(verbatim: "\(pair.count)×")
                    .font(.parley.caption.monospacedDigit())
                    .foregroundStyle(Color(.secondaryLabel))
            } else {
                // Seen once, so it is not being applied. Saying "learning" is
                // the difference between a list of rules and a list of guesses.
                Text("Learning")
                    .font(.parley.caption)
                    .foregroundStyle(Theme.warning)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: preferred terms

    @ViewBuilder
    private var termsGroup: some View {
        let terms = lexicon.termsByRecency
        SettingsSection.header("Common words")
            .accessibilityAddTraits(.isHeader)
            .settingsListCaption(top: SettingsMetrics.groupSpacing, bottom: 6)
        HStack(spacing: 10) {
            TextField("Add a name or term", text: $newTerm)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit(addTerm)
            Button("Add", action: addTerm)
                .font(.parley.subheadlineEmphasized)
                // Only the word is the button, not the whole row.
                .buttonStyle(.borderless)
                .disabled(newTerm.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .settingsRow()
        .settingsListRow(terms.isEmpty ? .only : .first)
        ForEach(Array(terms.enumerated()), id: \.element.id) { index, term in
            Text(verbatim: term.text)
                .settingsRow()
                .settingsListRow(.of(index: index, count: terms.count, before: true))
        }
        .onDelete(perform: deleteTerms)
        SettingsSection.footer("Names and terms. Dictation spells them your way.")
            .settingsListCaption(top: 6)
    }

    @ViewBuilder
    private var clearGroup: some View {
        Color.clear
            .frame(height: SettingsMetrics.groupSpacing)
            .accessibilityHidden(true)
            .settingsListCaption()
        Button("Clear the dictionary", role: .destructive) {
            showClearConfirmation = true
        }
        .buttonStyle(SettingsRowButtonStyle())
        .settingsListRow(.only)
    }

    // MARK: editing

    private func addTerm() {
        let term = newTerm.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return }
        LexiconStore.addTerm(term)
        newTerm = ""
        lexicon = LexiconStore.load()
    }

    private func deletePairs(_ offsets: IndexSet) {
        let listed = lexicon.pairsByRecency
        for index in offsets {
            LexiconStore.removePair(original: listed[index].original)
        }
        lexicon = LexiconStore.load()
    }

    private func deleteTerms(_ offsets: IndexSet) {
        let listed = lexicon.termsByRecency
        for index in offsets {
            LexiconStore.removeTerm(listed[index].text)
        }
        lexicon = LexiconStore.load()
    }
}

/// 「已同步 · 剛剛」 — when the dictionary last synced with the account, or that
/// it could not. Re-rendered every half minute so "just now" ages honestly.
struct DictionarySyncStatusLine: View {
    let status: DictionarySyncModel.Status

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            label(now: context.date)
                .font(.parley.caption)
                .foregroundStyle(isFailure ? Theme.warning : Color(.secondaryLabel))
        }
    }

    private var isFailure: Bool {
        if case .failed = status { return true }
        return false
    }

    private func label(now: Date) -> Text {
        switch status {
        case .idle, .syncing:
            return Text("Syncing…")
        case .synced(let at):
            return Text("Synced · \(Self.ago(at, now: now))")
        case .failed(let last):
            guard let last else { return Text("Couldn't sync. Parley will try again on its own.") }
            return Text("Couldn't sync. Parley will try again on its own. Last synced \(Self.ago(last, now: now)).")
        }
    }

    static func ago(_ date: Date, now: Date) -> String {
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes < 1 { return String(localized: "just now") }
        if minutes < 60 { return String(localized: "\(minutes) min ago") }
        let hours = minutes / 60
        if hours < 24 { return String(localized: "\(hours) hr ago") }
        return String(localized: "\(hours / 24) d ago")
    }
}
