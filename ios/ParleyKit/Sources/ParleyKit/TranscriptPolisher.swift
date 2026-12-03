import Foundation

/// The best-effort rewrite pass that runs after dictation ends: the raw
/// transcript goes to the cloud's `polish` task (`AiTask.polish`) and comes
/// back as written prose — filler gone, clauses in a writer's order, misheard
/// words repaired, and a spoken "first… second… third" laid out as a list.
///
/// Everything here is written around one rule: **this must never make dictation
/// worse.** The raw text is already in the user's document before the first
/// byte of this request leaves the phone, and every failure mode — no network,
/// a slow model, a refusal, a model that answered the transcript instead of
/// cleaning it — resolves to "keep the raw text". That is why `polishOutcome`
/// never throws — it returns the text to insert, if there is one, and the
/// reason when there is not — and why `verdict` is deliberately suspicious of
/// what comes back.
public enum TranscriptPolisher {
    /// Below this the round trip costs more (in latency, and in the risk of the
    /// model "helping") than the tidy-up is worth: a single short phrase has no
    /// filler to remove and no paragraphs to break.
    static let minimumCharacters = 8

    /// How many of the user's dictionary terms travel with the request. The
    /// dictionary grows for as long as someone keeps dictating, and a prompt
    /// that grows with it would eventually cost more latency than the polish is
    /// worth — the terms are ordered by recency, so the ones that matter to the
    /// sentence just spoken are at the front anyway.
    static let maximumProtectedTerms = 30

    public static func shouldPolish(_ raw: String) -> Bool {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).count >= minimumCharacters
    }

    // MARK: the call

    /// What one polish attempt came to: the text to insert, if the rewrite is
    /// usable, and — whether or not it is — why.
    public struct Result: Equatable, Sendable {
        /// The accepted rewrite, or `nil` to keep the raw transcript.
        public var text: String?
        /// `.polished` exactly when `text` is set; otherwise the reason it is
        /// not.
        public var outcome: PolishOutcome
        /// How long the model's reply was, in characters, whether or not it was
        /// accepted — `nil` when there was no reply to measure. Only ever
        /// logged: for a `.rejectedLength` it is the number that says which
        /// side of the band the reply fell on, and the reply itself is the
        /// user's words and never leaves the device in a log.
        public var replyLength: Int?

        public init(text: String?, outcome: PolishOutcome, replyLength: Int? = nil) {
            self.text = text
            self.outcome = outcome
            self.replyLength = replyLength
        }

        /// No usable reply, for a reason that is not the reply's fault.
        public static func unpolished(_ outcome: PolishOutcome) -> Result {
            Result(text: nil, outcome: outcome)
        }
    }

    /// Send `raw` to be rewritten, and say what came of it.
    ///
    /// Never throws: every failure is a `Result` with no `text`, which the
    /// caller reads as "keep the raw transcript" — the same single ending the
    /// optional this used to return had. What changed is that the caller now
    /// learns *which* failure it was. Before 1.25 a rejected reply and a
    /// dropped connection both came back as a bare `nil`, and "why does my
    /// text sometimes look unpolished" had no answer anywhere.
    ///
    /// `protectedTerms` is the user's personal dictionary. Those are words they
    /// have already corrected by hand, so the model must not "fix" them back:
    /// a cleanup pass that undoes a name the user spelled out themselves is
    /// exactly the kind of help nobody asked for.
    ///
    /// The time budget is not in here — the coordinator races this against its
    /// own clock and reports `.timedOut` itself — so a cancelled request
    /// surfaces as `.failed`, to a caller that is already discarding it.
    ///
    /// `style` picks the task variant (and so the prompt and the model lane,
    /// which the server owns) and the length band `verdict` holds the reply
    /// to; everything else about the request is the same for both. `.off`
    /// sends nothing and comes back `.off` — the caller is expected to have
    /// declined already, but asking cannot cost a request.
    ///
    /// A region restriction keeps the raw text and carries a distinct outcome
    /// so the dictation UI can explain why polishing was unavailable.
    public static func polishOutcome(
        raw: String, cloud: CloudClient, protectedTerms: [String] = [],
        style: PolishStyle = .tidy
    ) async -> Result {
        guard style.polishes else { return .unpolished(.off) }
        do {
            let data = try await cloud.chatCompletion(
                task(protectedTerms: protectedTerms, style: style), input: raw)
            return result(raw: raw, reply: data, style: style)
        } catch let error as CloudError where error.isRegionBlocked {
            return .unpolished(.regionBlocked)
        } catch {
            return .unpolished(.failed)
        }
    }

    /// The `polish` task for one request. The standing prompts for both
    /// styles are the desktop's (`src/lib/voiceTyping/polish.ts`), served by
    /// the cloud from the shared registry; the phone only sends which style
    /// and the dictionary terms, which the server writes into the prompt with
    /// the line the phone used to append itself ("Preserve these
    /// user-dictionary terms exactly as written: …", joined with 、).
    ///
    /// The terms are cut here as the desktop cuts them (`polishSlots`): blank
    /// ones dropped, then the first `maximumProtectedTerms`. The server applies
    /// the same cap again, so this only keeps the request small.
    static func task(protectedTerms: [String], style: PolishStyle) -> AiTask {
        let kept = protectedTerms
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .prefix(maximumProtectedTerms)
        return .polish(style: style, terms: Array(kept))
    }

    /// The pure half of `polishOutcome`: what a chat-completion body amounts to
    /// for this transcript. A body with no content in it is a decoding failure
    /// (`.failed`); content that fails `verdict` is rejected with its reason.
    static func result(raw: String, reply data: Data, style: PolishStyle = .tidy) -> Result {
        guard let content = content(fromChatCompletion: data) else {
            return .unpolished(.failed)
        }
        let polished = content.trimmingCharacters(in: .whitespacesAndNewlines)
        let outcome = verdict(raw: raw, polished: polished, style: style)
        return Result(
            text: outcome == .polished ? polished : nil, outcome: outcome,
            replyLength: polished.count)
    }

    static func content(fromChatCompletion data: Data) -> String? {
        CloudChat.content(from: data)
    }

    // MARK: what we are willing to swap in

    /// Whether `polished` is a plausible rewrite of `raw`. The model is not
    /// trusted to have followed the prompt: this is the last gate before text
    /// the user did not type replaces text they did say.
    public static func accept(raw: String, polished: String, style: PolishStyle = .tidy) -> Bool {
        verdict(raw: raw, polished: polished, style: style) == .polished
    }

    /// The shortest a reply may be, as a fraction of the transcript, before it
    /// reads as a summary rather than a rewrite. Tidy keeps every sentence, so
    /// 0.3 is already generous. Concise is *asked* to cut — a rambling
    /// minute of "嗯、那個、就是、對對對" can honestly come back a fifth of its
    /// length — so its floor is lower; the ceiling is the same for both.
    static func minimumLengthRatio(for style: PolishStyle) -> Double {
        style == .concise ? 0.15 : 0.3
    }

    /// The longest a reply may be, as a fraction of the transcript.
    static let maximumLengthRatio = 2.0

    /// `accept`, with the reason: `.polished` when the rewrite may be swapped
    /// in, otherwise `.rejectedLength` or `.rejectedScript`. Split out so the
    /// history can say which gate a reply failed — the two say different
    /// things about the model, and only one of them is a prompt problem.
    public static func verdict(
        raw: String, polished: String, style: PolishStyle = .tidy
    ) -> PolishOutcome {
        let trimmedRaw = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmed = polished.trimmingCharacters(in: .whitespacesAndNewlines)
        // An empty reply is the limiting case of a collapsed one: ratio zero.
        // (An empty `raw` never gets here — `shouldPolish` keeps it home — and
        // has no ratio to speak of, so it is filed the same way.)
        guard !trimmed.isEmpty, !trimmedRaw.isEmpty else { return .rejectedLength }

        // A rewrite moves the length in both directions — filler and
        // repetition come out, list markers and line breaks go in — but it
        // moves it, it does not collapse it. Anything outside this band is a
        // different kind of output: an answer to a question in the transcript,
        // a summary, a translation, or a truncation. The lower bound is the one
        // doing real work now that the prompt hands the model a free hand:
        // "rewrite" drifting into "condense" is the failure mode this feature
        // has to keep out of people's documents.
        let ratio = Double(trimmed.count) / Double(trimmedRaw.count)
        guard ratio >= minimumLengthRatio(for: style), ratio <= maximumLengthRatio else {
            return .rejectedLength
        }

        // Simplified drift: the model rewriting Traditional Chinese into
        // Simplified is the one failure that looks like success. Only a
        // *newly introduced* simplified character counts — a user who dictated
        // simplified text in the first place gets their script back untouched.
        if !containsSimplifiedChinese(trimmedRaw), containsSimplifiedChinese(trimmed) {
            return .rejectedScript
        }
        return .polished
    }

    /// A heuristic drift detector, not a converter: a membership test against
    /// high-frequency characters whose Traditional counterpart is a different
    /// character (说/說, 时/時, 开/開…). It answers "did Simplified Chinese
    /// appear here", nothing more — it cannot tell you a text is Traditional,
    /// and it is not a script classifier. Over-rejecting is the safe direction:
    /// a rejected polish just leaves the user with the raw transcript.
    public static func containsSimplifiedChinese(_ s: String) -> Bool {
        s.contains { simplifiedOnly.contains($0) }
    }

    /// Simplified-only characters. Characters that are also written this way in
    /// Traditional Chinese (別, 份, 氣, 目, 內, 那…) are deliberately absent:
    /// they would fire on perfectly good Traditional output.
    private static let simplifiedOnly: Set<Character> = Set(
        """
        说时后对开门问间东发经过还进远运动会员实处体验声记忆费术语议论证据坚决卖买风飞马鸟龙单双击战胜负责务际线联网络继续读书写听讲词汇报诉\
        应该脑头们几个从来没错误导师长辈坛贴质价钱财产业习惯题标号码现场适当选择优点败义愤骂\
        汉简传输车电话张欢乐学觉视观见亲让认识请谢谁边铁银钟页顺须顾预领频颜类显
        """)
}
