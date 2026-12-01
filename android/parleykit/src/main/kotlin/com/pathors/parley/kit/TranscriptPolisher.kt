package com.pathors.parley.kit

/**
 * The best-effort rewrite pass that runs after dictation ends: the raw
 * transcript goes to Parley Cloud's `polish` task and comes back as written
 * prose — filler gone, clauses in a writer's order, misheard words repaired, and
 * a spoken "first… second… third" laid out as a list.
 *
 * A port of `ios/ParleyKit/Sources/ParleyKit/TranscriptPolisher.swift`. The
 * system prompt is not here: the cloud builds it from the task registry (the
 * desktop's `POLISH_SYSTEM_PROMPT`, `src/lib/voiceTyping/polish.ts`, style
 * `tidy`), so every client polishes the same speech the same way. The phone
 * sends the raw transcript and the user's protected terms as the `terms` slot.
 *
 * The transport is [ChatCompletions] and the wire shapes are [CloudChat]'s —
 * the same seam the filing pass ([FilingSuggester]) sends through, so `:app`
 * hands over its `CloudClient` and a test hands over a lambda.
 *
 * Everything here is written around one rule: **this must never make dictation
 * worse.** The raw text is already in the user's document before the first byte
 * of this request leaves the phone, and every failure mode — no network, a slow
 * model, a refusal, a model that answered the transcript instead of cleaning it
 * — resolves to "keep the raw text". That is why [polish] returns null rather
 * than throwing something the caller has to interpret, and why [accept] is
 * deliberately suspicious of what comes back.
 *
 * ## Why the budget is the caller's job
 *
 * [POLISH_BUDGET_MS] is declared here but applied by the caller
 * (`ime/DictationSession`, wrapping [polish] in `withTimeoutOrNull`), exactly as
 * iOS applies its `polishBudget` in `DictationCoordinator` rather than inside
 * the polisher. This object therefore needs no coroutine scope of its own and is
 * testable without one.
 */
object TranscriptPolisher {

    /**
     * How long the caller should wait before giving up and keeping the raw
     * transcript. Matches iOS `DictationCoordinator.polishBudget`.
     */
    const val POLISH_BUDGET_MS = 6_000L

    /**
     * Below this the round trip costs more (in latency, and in the risk of the
     * model "helping") than the tidy-up is worth: a single short phrase has no
     * filler to remove and no paragraphs to break.
     */
    const val MINIMUM_CHARACTERS = 8

    /**
     * How many of the user's dictionary terms travel with the request. The
     * dictionary grows for as long as someone keeps dictating, and a prompt that
     * grows with it would eventually cost more latency than the polish is worth
     * — the terms are ordered by recency, so the ones that matter to the
     * sentence just spoken are at the front anyway. The cloud caps the `terms`
     * slot at the same number (`AiTaskContractTest` pins the two together);
     * cutting here as well keeps the request small.
     *
     * Android has no personal dictionary yet, so every call site passes an empty
     * list today. The parameter is ported rather than dropped because the gate
     * it guards belongs with the request it modifies, not with the feature that
     * will later fill it.
     */
    const val MAXIMUM_PROTECTED_TERMS = 30

    /**
     * The lower bound of the length band [accept] allows, and the one doing real
     * work now that the cloud's prompt hands the model a free hand: "rewrite" drifting
     * into "condense" is the failure mode this feature has to keep out of
     * people's documents.
     */
    const val MINIMUM_LENGTH_RATIO = 0.3

    /** The upper bound: past this it is an answer or a commentary, not a rewrite. */
    const val MAXIMUM_LENGTH_RATIO = 2.0

    /** Whether [raw] is worth a round trip at all. See [MINIMUM_CHARACTERS]. */
    fun shouldPolish(raw: String): Boolean = raw.trim().length >= MINIMUM_CHARACTERS

    /**
     * The task one polish is sent as. [protecting] is words the user has
     * already corrected by hand, so the model must not "fix" them back: a
     * cleanup pass that undoes a name the user spelled out themselves is
     * exactly the kind of help nobody asked for. At most
     * [MAXIMUM_PROTECTED_TERMS] travel.
     */
    fun task(protecting: List<String> = emptyList()): AiTask =
        AiTask.polish(protecting.take(MAXIMUM_PROTECTED_TERMS))

    /**
     * The assistant's text, or null when the response was unparsable or
     * choiceless. The caller treats those the same way it treats a network
     * failure — keep what the user already has — so neither wants an error to
     * interpret here.
     */
    fun contentFromChatCompletion(body: String): String? = CloudChat.content(body)

    /**
     * Send [raw] to be rewritten. Returns the polished text, or null when what
     * came back failed [accept] — the caller keeps the raw transcript either
     * way. Throws only whatever [chat] throws, which means the same thing to the
     * caller.
     */
    suspend fun polish(
        raw: String,
        chat: ChatCompletions,
        protectedTerms: List<String> = emptyList(),
    ): String? {
        val body = chat.chatCompletion(task(protectedTerms), raw)
        val content = contentFromChatCompletion(body) ?: return null
        val polished = content.trim()
        return if (accept(raw, polished)) polished else null
    }

    /**
     * Whether [polished] is a plausible rewrite of [raw]. The model is not
     * trusted to have followed the prompt: this is the last gate before text the
     * user did not type replaces text they did say.
     */
    fun accept(raw: String, polished: String): Boolean {
        val trimmedRaw = raw.trim()
        val trimmed = polished.trim()
        if (trimmed.isEmpty() || trimmedRaw.isEmpty()) return false

        // A rewrite moves the length in both directions — filler and repetition
        // come out, list markers and line breaks go in — but it moves it, it does
        // not collapse it. Anything outside this band is a different kind of
        // output: an answer to a question in the transcript, a summary, a
        // translation, or a truncation.
        //
        // `length` counts UTF-16 units where Swift's `count` counts grapheme
        // clusters. For the Latin and BMP-CJK text this sees they agree, and
        // where they do not (an emoji is two units and one cluster) the
        // discrepancy lands on both sides of a ratio and very nearly cancels. A
        // band this wide does not need more precision than that.
        val ratio = trimmed.length.toDouble() / trimmedRaw.length.toDouble()
        if (ratio < MINIMUM_LENGTH_RATIO || ratio > MAXIMUM_LENGTH_RATIO) return false

        // Simplified drift: the model rewriting Traditional Chinese into
        // Simplified is the one failure that looks like success. Only a *newly
        // introduced* simplified character counts — a user who dictated
        // simplified text in the first place gets their script back untouched.
        if (!containsSimplifiedChinese(trimmedRaw) && containsSimplifiedChinese(trimmed)) {
            return false
        }
        return true
    }

    /**
     * A heuristic drift detector, not a converter: a membership test against
     * high-frequency characters whose Traditional counterpart is a different
     * character (说/說, 时/時, 开/開…). It answers "did Simplified Chinese appear
     * here", nothing more — it cannot tell you a text is Traditional, and it is
     * not a script classifier. Over-rejecting is the safe direction: a rejected
     * polish just leaves the user with the raw transcript.
     */
    fun containsSimplifiedChinese(s: String): Boolean = s.any { it in SIMPLIFIED_ONLY }

    /**
     * Simplified-only characters, copied character-for-character from the Swift
     * original's `simplifiedOnly`. Characters that are also written this way in
     * Traditional Chinese (別, 份, 氣, 目, 內, 那…) are deliberately absent: they
     * would fire on perfectly good Traditional output.
     */
    private val SIMPLIFIED_ONLY: Set<Char> = (
        "说时后对开门问间东发经过还进远运动会员实处体验声记忆费术语议论证据坚决卖买风飞马鸟龙单双击战胜负责务际线联网络继续读书写听讲词汇报诉" +
            "应该脑头们几个从来没错误导师长辈坛贴质价钱财产业习惯题标号码现场适当选择优点败义愤骂" +
            "汉简传输车电话张欢乐学觉视观见亲让认识请谢谁边铁银钟页顺须顾预领频颜类显"
        ).toSet()
}
