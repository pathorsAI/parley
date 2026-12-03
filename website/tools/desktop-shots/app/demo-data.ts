// Fictional demo data for the Parley desktop screenshots. No real customers,
// no real people: companies are invented (北風工業 / Northwind, 晴光實驗室 /
// Halcyon Labs, 子午線 / Meridian) and speakers keep the app's own default
// labels (你 / 遠端 1 — You / Remote 1). Kept consistent with the iOS App
// Store screenshots' renewal conversation.
import type { ActionItem, DeliveryAssessment, TimelineEvent, TodoItem, TranscriptSegment } from "@repo/lib/types";
import type { HistoryEntry, HistoryEntrySummary } from "@repo/lib/history/types";

export type Lang = "zh" | "en";

const MIN = 60_000;
const SEC = 1000;
const at = (m: number, s: number) => m * MIN + s * SEC;

// ── Folders ───────────────────────────────────────────────────────────────
export function folders(lang: Lang) {
  const base = Date.UTC(2026, 5, 1);
  const zh = lang === "zh";
  return [
    { id: "f-renewals", name: zh ? "續約" : "Renewals", createdAt: base },
    { id: "f-newbiz", name: zh ? "新客戶" : "New business", createdAt: base + 1 },
    { id: "f-internal", name: zh ? "內部" : "Internal", createdAt: base + 2 },
  ];
}

// ── The renewal conversation (speaker A = client = remote 1, B = you/mic) ──
interface Line {
  who: "A" | "B";
  atMs: number;
  zh: string;
  en: string;
}

const RENEWAL: Line[] = [
  {
    who: "A",
    atMs: at(0, 12),
    zh: "平台整體我們用得很滿意，卡住的是席次——我們編了四十席，但報價回來是八十席。",
    en: "We're happy with the platform overall. The blocker is the seat count — we budgeted for forty and the quote came back at eighty.",
  },
  {
    who: "B",
    atMs: at(0, 27),
    zh: "四十席是企業版的最低門檻，我沒辦法再往下。我能做的是把今年的價格鎖到下一次續約。",
    en: "Forty is the floor on the enterprise tier, so I can't go under it. What I can do is hold this year's price through the next renewal.",
  },
  {
    who: "A",
    atMs: at(0, 44),
    zh: "鎖價有幫助。那你上週提到的導入時間呢，你說兩週？",
    en: "A price hold helps. What about the onboarding time you mentioned last week — you said two weeks?",
  },
  {
    who: "B",
    atMs: at(0, 58),
    zh: "兩週的前提是你們的 SSO 已經接在 Okta 上。如果還沒有，要多一週做身分對應。",
    en: "Two weeks assumes your SSO is already on Okta. If it isn't, add a week for the identity mapping.",
  },
  {
    who: "A",
    atMs: at(1, 16),
    zh: "已經接了。那請把含鎖價的新報價用書面寄給我，我週四拿去給財務。",
    en: "It is. Send the revised quote with the price hold in writing and I'll take it to finance on Thursday.",
  },
  {
    who: "B",
    atMs: at(1, 32),
    zh: "我明天早上寄給你，也會附上你們團隊要的資安問卷。",
    en: "I'll have it to you tomorrow morning, and I'll include the security questionnaire your team asked for.",
  },
];

function toSegment(line: Line, i: number, lang: Lang, offsetMs: number, next?: Line): TranscriptSegment {
  const text = lang === "zh" ? line.zh : line.en;
  const startMs = line.atMs + offsetMs;
  const endMs = next ? next.atMs + offsetMs - 1200 : startMs + 9000;
  return {
    id: `seg-${i}`,
    // The mic is "me" (speaker 0 → 你 / You); the far end is system audio,
    // diarized speaker 1 → 遠端 1 / Remote 1. Both are the app's defaults.
    source: line.who === "B" ? "me" : "them",
    speaker: line.who === "B" ? 0 : 1,
    text,
    isFinal: true,
    startMs,
    endMs,
  };
}

/** The finished meeting's full transcript (report scene). */
export function renewalSegments(lang: Lang): TranscriptSegment[] {
  return RENEWAL.map((l, i) => toSegment(l, i, lang, 0, RENEWAL[i + 1]));
}

// ── Live scene ────────────────────────────────────────────────────────────
/** Where in the meeting the live excerpt sits: the timer reads ~18:47, so the
 *  exchange is shifted to end there rather than at the 1:32 of the replay. */
export const LIVE_OFFSET_MS = at(17, 40);
export const LIVE_ELAPSED_MS = at(18, 47);

export function liveSegments(lang: Lang): TranscriptSegment[] {
  const settled = RENEWAL.slice(0, 3).map((l, i) => toSegment(l, i, lang, LIVE_OFFSET_MS, RENEWAL[i + 1]));
  const partialLine = RENEWAL[3];
  const partial = toSegment(partialLine, 3, lang, LIVE_OFFSET_MS);
  partial.text = lang === "zh" ? "兩週的前提是你們的 SSO 已經" : "Two weeks assumes your SSO is already";
  partial.isFinal = false;
  partial.endMs = LIVE_ELAPSED_MS - 400;
  return [...settled, partial];
}

export function liveFindings(lang: Lang): TimelineEvent[] {
  const zh = lang === "zh";
  return [
    {
      id: "lf-seats",
      atMs: RENEWAL[0].atMs + LIVE_OFFSET_MS,
      side: "them",
      severity: "warn",
      source: "extra",
      title: zh ? "席次落差：編 40 席、報價 80 席" : "Seat gap: budgeted 40, quoted 80",
      detail: zh
        ? "客戶認可平台，真正卡住的是席次預算，不是單價——談判的槓桿在席次，不在折扣。"
        : "They like the platform; what's stuck is the seat budget, not the unit price — the lever is seats, not discount.",
      quotes: [RENEWAL[0][lang === "zh" ? "zh" : "en"]],
    },
    {
      id: "lf-hold",
      atMs: RENEWAL[1].atMs + LIVE_OFFSET_MS,
      side: "me",
      severity: "info",
      source: "extra",
      title: zh ? "用鎖價換席次" : "Price hold instead of fewer seats",
      detail: zh
        ? "守住 40 席企業版門檻，改以今年價格鎖到下次續約作為讓步；對方回應正面。"
        : "Held the 40-seat enterprise floor and offered this year's price through the next renewal; they took it well.",
    },
    {
      id: "lf-onboard",
      atMs: RENEWAL[2].atMs + LIVE_OFFSET_MS,
      side: "them",
      severity: "info",
      source: "extra",
      title: zh ? "導入時程是下一個顧慮" : "Onboarding time is the next concern",
      detail: zh
        ? "客戶在意兩週能不能上線；答案取決於 SSO 是否已接 Okta，先確認再承諾。"
        : "They care whether two weeks is real; it hinges on SSO already being on Okta — confirm before committing.",
    },
  ];
}

export function liveTodos(lang: Lang): TodoItem[] {
  const zh = lang === "zh";
  return [
    { id: "t1", text: zh ? "確認續約席次" : "Confirm the renewal seat count", done: true },
    { id: "t2", text: zh ? "提出價格鎖定方案" : "Offer a price hold", done: true },
    { id: "t3", text: zh ? "確認 SSO 是否已接 Okta" : "Check whether SSO is on Okta", done: false },
    { id: "t4", text: zh ? "約定書面報價寄出時間" : "Agree when the written quote goes out", done: false },
  ];
}

// ── Report scene (the finished renewal meeting) ────────────────────────────
function renewalFindings(lang: Lang): TimelineEvent[] {
  const zh = lang === "zh";
  return [
    {
      id: "rf-seats",
      atMs: RENEWAL[0].atMs,
      side: "them",
      severity: "warn",
      source: "extra",
      title: zh ? "席次落差：編 40 席、報價 80 席" : "Seat gap: budgeted 40, quoted 80",
      detail: zh
        ? "客戶認可平台，卡住的是席次預算，不是單價。"
        : "They like the platform; the seat budget is the blocker, not the unit price.",
    },
    {
      id: "rf-hold",
      atMs: RENEWAL[1].atMs,
      side: "me",
      severity: "info",
      source: "extra",
      title: zh ? "用鎖價換席次" : "Price hold instead of fewer seats",
      detail: zh
        ? "守住 40 席門檻，改以今年價格鎖到下次續約作為讓步。"
        : "Held the 40-seat floor; offered this year's price through the next renewal instead.",
    },
    {
      id: "rf-sso",
      atMs: RENEWAL[3].atMs,
      side: "them",
      severity: "info",
      source: "extra",
      title: zh ? "導入兩週的前提：SSO 已接 Okta" : "Two-week onboarding depends on Okta SSO",
      detail: zh ? "客戶確認已接，時程可以照兩週走。" : "They confirmed it is, so two weeks stands.",
    },
    {
      id: "rf-finance",
      atMs: RENEWAL[4].atMs,
      side: "them",
      severity: "info",
      source: "extra",
      title: zh ? "週四交財務" : "Goes to finance on Thursday",
      detail: zh
        ? "客戶要書面報價，週四帶去財務——這是明確的推進訊號。"
        : "They asked for the quote in writing to take to finance Thursday — a clear buying signal.",
    },
  ];
}

function renewalActions(lang: Lang): ActionItem[] {
  const zh = lang === "zh";
  return [
    {
      id: "a1",
      text: zh ? "寄出含價格鎖定的新報價（週四前）" : "Send the revised quote with the price hold (before Thursday)",
      done: false,
      linkedEventId: "rf-finance",
      atMs: RENEWAL[4].atMs,
      severity: "info",
    },
    {
      id: "a2",
      text: zh ? "附上資安問卷" : "Include the security questionnaire",
      done: false,
      linkedEventId: null,
      atMs: RENEWAL[5].atMs,
    },
    {
      id: "a3",
      text: zh ? "追蹤財務審核結果" : "Follow up on finance's review",
      done: false,
      linkedEventId: "rf-finance",
      atMs: RENEWAL[4].atMs,
      severity: "info",
    },
  ];
}

function renewalBrief(lang: Lang): string {
  if (lang === "zh") {
    return `## 談到哪裡
客戶認可平台，卡在席次（編 40 席 vs 報價 80 席）[0:12]。我方守住 40 席企業版門檻，改以今年價格鎖到下次續約作為讓步 [0:27]；導入時程兩週，前提 SSO 已接 Okta（已確認）[0:58] [1:16]。

## 雙方承諾
- **我方**：明早寄出含鎖價的書面報價，並附上資安問卷 [1:32]
- **客戶**：週四把報價交給財務 [1:16]

## 還不清楚的
- 財務審核要多久、最後由誰簽核——寄報價時順手問清楚。
- 八十席的報價是怎麼來的，客戶端是否有人還在用舊的席次估算。`;
  }
  return `## Where this landed
The customer is happy with the platform; the blocker is seats (budgeted 40 vs. quoted 80) [0:12]. We held the 40-seat enterprise floor and offered to hold this year's price through the next renewal instead [0:27]. Onboarding is two weeks, provided SSO is already on Okta — confirmed [0:58] [1:16].

## Commitments
- **Us:** send the revised quote with the price hold in writing tomorrow morning, with the security questionnaire [1:32]
- **Customer:** take the quote to finance on Thursday [1:16]

## Still unknown
- How long finance review takes and who signs off — ask when the quote goes out.
- Where the eighty-seat figure came from, and whether anyone on their side is still working from the old seat estimate.`;
}

function renewalDelivery(lang: Lang): DeliveryAssessment {
  const zh = lang === "zh";
  return {
    tone: "warm",
    toneEvidence: "",
    fillers: { level: "ok", examples: [], note: "" },
    pace: "comfortable",
    summary: zh
      ? "語氣穩定，條件講得清楚；每一次讓步都同時換到了對方的承諾。"
      : "Calm and clear on terms; every concession came with a commitment in return.",
  };
}

// ── The library ───────────────────────────────────────────────────────────
interface Rec {
  id: string;
  zh: string;
  en: string;
  folderId: string | null;
  source: "live" | "upload";
  agoMs: number;
  durationMs: number;
  speakers: number;
  findings: number;
  actions: number;
  snippetZh: string;
  snippetEn: string;
}

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const RECORDINGS: Rec[] = [
  {
    id: "rec-northwind",
    zh: "續約條件討論 — 北風工業",
    en: "Renewal terms — Northwind",
    folderId: "f-renewals",
    source: "live",
    agoMs: 2 * HOUR,
    durationMs: at(24, 36),
    speakers: 2,
    findings: 4,
    actions: 3,
    snippetZh: RENEWAL[0].zh,
    snippetEn: RENEWAL[0].en,
  },
  {
    id: "rec-halcyon",
    zh: "新客戶需求訪談 — 晴光實驗室",
    en: "Discovery call — Halcyon Labs",
    folderId: "f-newbiz",
    source: "live",
    agoMs: DAY + 3 * HOUR,
    durationMs: at(32, 5),
    speakers: 3,
    findings: 5,
    actions: 4,
    snippetZh: "我們客服一天大概三百通電話，一半都在問出貨進度。",
    snippetEn: "Our support line takes about three hundred calls a day, and half of them ask where an order is.",
  },
  {
    id: "rec-sync",
    zh: "每週產品同步",
    en: "Weekly product sync",
    folderId: "f-internal",
    source: "live",
    agoMs: 2 * DAY + 5 * HOUR,
    durationMs: at(28, 40),
    speakers: 4,
    findings: 3,
    actions: 4,
    snippetZh: "這週的重點是把匯出功能收尾，週五前要能進測試。",
    snippetEn: "The main thing this week is finishing export so it can go to QA by Friday.",
  },
  {
    id: "rec-meridian",
    zh: "季度檢討 — 子午線",
    en: "Quarterly review — Meridian",
    folderId: null,
    source: "upload",
    agoMs: 3 * DAY + 2 * HOUR,
    durationMs: at(47, 11),
    speakers: 4,
    findings: 6,
    actions: 5,
    snippetZh: "先從上一季的續約率看起，整體九成一，比目標低兩個點。",
    snippetEn: "Let's start with last quarter's renewal rate — ninety-one percent, two points under target.",
  },
  {
    id: "rec-northwind-quote",
    zh: "報價說明 — 北風工業",
    en: "Quote walkthrough — Northwind",
    folderId: "f-renewals",
    source: "live",
    agoMs: 7 * DAY + 3 * HOUR,
    durationMs: at(29, 14),
    speakers: 3,
    findings: 4,
    actions: 3,
    snippetZh: "企業版是四十席起跳，導入大概兩週，看你們 SSO 的狀況。",
    snippetEn: "Enterprise starts at forty seats, and onboarding is about two weeks depending on your SSO.",
  },
  {
    id: "rec-sync-prev",
    zh: "每週產品同步",
    en: "Weekly product sync",
    folderId: "f-internal",
    source: "live",
    agoMs: 9 * DAY + 5 * HOUR,
    durationMs: at(31, 2),
    speakers: 4,
    findings: 2,
    actions: 5,
    snippetZh: "匯出功能先做 CSV，PDF 排到下個月。",
    snippetEn: "Export ships CSV first; PDF moves to next month.",
  },
  {
    id: "rec-northwind-kickoff",
    zh: "合作啟動 — 北風工業",
    en: "Kickoff — Northwind",
    folderId: "f-renewals",
    source: "upload",
    agoMs: 41 * DAY,
    durationMs: at(38, 20),
    speakers: 4,
    findings: 3,
    actions: 4,
    snippetZh: "這一年先從業務團隊開始，四十個人左右。",
    snippetEn: "This year starts with the sales team, around forty people.",
  },
  {
    id: "rec-halcyon-plan",
    zh: "導入規劃 — 晴光實驗室",
    en: "Onboarding plan — Halcyon Labs",
    folderId: "f-newbiz",
    source: "live",
    agoMs: 6 * DAY + 4 * HOUR,
    durationMs: at(21, 30),
    speakers: 2,
    findings: 2,
    actions: 3,
    snippetZh: "第一階段先接客服信箱，電話等下個月再上。",
    snippetEn: "Phase one is the support inbox; the phone line comes on next month.",
  },
];

export function summaries(lang: Lang, now: number): HistoryEntrySummary[] {
  return RECORDINGS.map((r) => ({
    id: r.id,
    title: lang === "zh" ? r.zh : r.en,
    source: r.source,
    createdAt: now - r.agoMs,
    durationMs: r.durationMs,
    speakerCount: r.speakers,
    findingsCount: r.findings,
    actionItemsCount: r.actions,
    hasAudio: true,
    analyzed: true,
    snippet: lang === "zh" ? r.snippetZh : r.snippetEn,
    folderId: r.folderId,
  }));
}

/** Full entry for `read_history_entry`. Only the renewal meeting is ever opened
 *  by a scene; the others get a minimal but valid entry. */
export function entry(id: string, lang: Lang, now: number): HistoryEntry {
  const r = RECORDINGS.find((x) => x.id === id) ?? RECORDINGS[0];
  const base: HistoryEntry = {
    id: r.id,
    title: lang === "zh" ? r.zh : r.en,
    source: r.source,
    createdAt: now - r.agoMs,
    durationMs: r.durationMs,
    segments: [],
    speakerNames: {},
    findings: [],
    actionItems: [],
    analyzed: true,
    meetingContext: "",
    meetingBatna: "",
    meetingTarget: "",
    meetingFloor: "",
    audio: null,
    folderId: r.folderId,
    filingSuggestion: null,
    filingSuggested: true,
  };
  if (r.id !== "rec-northwind") return base;
  return {
    ...base,
    segments: renewalSegments(lang),
    findings: renewalFindings(lang),
    actionItems: renewalActions(lang),
    brief: renewalBrief(lang),
    deliveryAssessment: renewalDelivery(lang),
    speechRateHz: 3.3,
    meetingKind: "sales",
  };
}

// ── Before the renewal call (home / draft / voice typing) ───────────────────
/** The main-window scenes set before the renewal call (home, the draft, voice
 *  typing): the finished renewal is not in the library yet, so 最近錄音 and
 *  the folder counts agree with the draft that is about to start. */
export function summariesBeforeRenewal(lang: Lang, now: number): HistoryEntrySummary[] {
  return summaries(lang, now).filter((s) => s.id !== "rec-northwind");
}

// ── Meeting drafts ─────────────────────────────────────────────────────────
export const RENEWAL_DRAFT_ID = "draft-northwind-renewal";

function renewalContext(lang: Lang): string {
  return lang === "zh"
    ? "北風工業採購窗口與 IT 主管。現行合約下個月到期，報價是企業版 80 席；他們預算只編了 40 席。上週說明時我提過導入約兩週。目標：守住 40 席企業版門檻，週內拿到財務審核時程。"
    : "Northwind's procurement lead and their IT manager. The current contract ends next month; we quoted 80 enterprise seats and they budgeted for 40. On last week's call I said onboarding takes about two weeks. Goal: hold the 40-seat enterprise floor and leave with a date for finance's review.";
}

function renewalAgenda(lang: Lang): TodoItem[] {
  return liveTodos(lang).map((t) => ({ id: `d-${t.id}`, text: t.text, done: false }));
}

function renewalPlaybook(lang: Lang) {
  const zh = lang === "zh";
  return {
    branches: (
      [
        ["pb-b1", zh ? "說席次太多、預算不夠" : "The seat count is over budget", zh ? "不降席次，改提今年價格鎖到下次續約" : "Keep the seats; offer to hold this year's price through the next renewal"],
        ["pb-b2", zh ? "追問導入要多久" : "Pushing on onboarding time", zh ? "SSO 已接 Okta 就是兩週，沒有就多一週" : "Two weeks if SSO is on Okta; add a week if not"],
        ["pb-b3", zh ? "提到在比較其他廠商" : "Comparing another vendor", zh ? "問他們最在意哪一項，別先談價格" : "Ask what matters most to them before talking price"],
      ] as const
    ).map(([id, when, response]) => ({ id, when, then: response })), // NOSONAR typescript:S7739 — `then` is the playbook schema field (src/lib/meeting/playbook.ts)
    topics: [
      { id: "pb-t1", text: zh ? "財務審核要多久、誰簽核" : "How long finance review takes, and who signs" },
      { id: "pb-t2", text: zh ? "資安問卷進度" : "Where the security questionnaire stands" },
      { id: "pb-t3", text: zh ? "明年客服團隊要不要一起加入" : "Whether their support team joins next year" },
    ],
  };
}

/** Saved drafts as the persisted store holds them (parley-settings → drafts). */
export function drafts(lang: Lang, now: number) {
  const zh = lang === "zh";
  const FIVE = 5 * MIN;
  // The renewal call: the next round five minutes at least six minutes out,
  // so 即將開始 reads "in 6–10 min" whenever the shot is taken.
  const renewalAt = Math.ceil((now + 6 * MIN) / FIVE) * FIVE;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(10, 0, 0, 0);
  // Next Tuesday, at least two days out (never "in 1 days").
  const tuesday = new Date(now);
  tuesday.setDate(tuesday.getDate() + ((2 - tuesday.getDay() + 7) % 7 || 7) + (tuesday.getDay() === 1 ? 7 : 0));
  tuesday.setHours(15, 30, 0, 0);
  const base = {
    meetingBatna: "",
    meetingTarget: "",
    meetingFloor: "",
    meetingOrgShare: null,
  };
  return [
    {
      ...base,
      id: RENEWAL_DRAFT_ID,
      title: zh ? "續約條件討論 — 北風工業" : "Renewal terms — Northwind",
      meetingAt: renewalAt,
      meetingEndAt: renewalAt + 45 * MIN,
      reminderLeadMin: 10,
      // Ten minutes before has already passed for a call six to ten minutes
      // out: the reminder fired, as it would have on a real install.
      remindedFor: renewalAt,
      meetingContext: renewalContext(lang),
      todos: renewalAgenda(lang),
      playbook: renewalPlaybook(lang),
      meetingFolderId: "f-renewals",
      updatedAt: now - 3 * HOUR,
    },
    {
      ...base,
      id: "draft-halcyon-kickoff",
      title: zh ? "導入啟動會議 — 晴光實驗室" : "Onboarding kickoff — Halcyon Labs",
      meetingAt: tomorrow.getTime(),
      meetingEndAt: tomorrow.getTime() + 60 * MIN,
      reminderLeadMin: 5,
      remindedFor: null,
      meetingContext: zh
        ? "晴光實驗室客服主管與兩位組長。第一階段先接客服信箱。"
        : "Halcyon Labs' head of support and two team leads. Phase one is the support inbox.",
      todos: [
        { id: "h1", text: zh ? "確認上線日期" : "Agree the go-live date", done: false },
        { id: "h2", text: zh ? "指定客戶端窗口" : "Name an owner on their side", done: false },
        { id: "h3", text: zh ? "列出要匯入的歷史資料" : "List the history to import", done: false },
      ],
      playbook: { branches: [], topics: [] },
      meetingFolderId: "f-newbiz",
      updatedAt: now - DAY,
    },
    {
      ...base,
      id: "draft-meridian-qbr",
      title: zh ? "季度檢討追蹤 — 子午線" : "QBR follow-up — Meridian",
      meetingAt: tuesday.getTime(),
      meetingEndAt: tuesday.getTime() + 30 * MIN,
      reminderLeadMin: 15,
      remindedFor: null,
      meetingContext: "",
      todos: [
        { id: "m1", text: zh ? "回顧續約率改善計畫" : "Review the renewal-rate plan", done: false },
        { id: "m2", text: zh ? "確認下一季目標" : "Confirm next quarter's target", done: false },
      ],
      playbook: { branches: [], topics: [] },
      meetingFolderId: null,
      updatedAt: now - 2 * DAY,
    },
  ];
}

// ── The meeting window (the renewal call, 18:47 in) ──────────────────────────
/** Earlier lines of the same call, before the live excerpt. */
const EARLIER: Line[] = [
  {
    who: "B",
    atMs: at(15, 2),
    zh: "上週報價說明之後，你們內部有討論出什麼結論嗎？",
    en: "Since last week's walkthrough, has anything been decided on your side?",
  },
  {
    who: "A",
    atMs: at(15, 21),
    zh: "大方向是要續，客服那邊也想明年一起加進來，不過今年先處理業務團隊。",
    en: "The direction is to renew. Support wants in next year too, but this year it's the sales team first.",
  },
  {
    who: "B",
    atMs: at(16, 40),
    zh: "了解，那我們今天就先把業務團隊的條件談定。",
    en: "Got it. Then let's settle the terms for the sales team today.",
  },
];

export function meetingSegments(lang: Lang): TranscriptSegment[] {
  const earlier = EARLIER.map((l, i) => {
    const seg = toSegment(l, i, lang, 0, EARLIER[i + 1] ?? { ...RENEWAL[0], atMs: RENEWAL[0].atMs + LIVE_OFFSET_MS });
    return { ...seg, id: `seg-e${i}` };
  });
  return [...earlier, ...liveSegments(lang)];
}

/** The agenda as the meeting has it: the first two covered (one ticked by the
 *  AI where it heard it, one by you), the SSO question coming up now. */
export function meetingTodos(lang: Lang): TodoItem[] {
  return liveTodos(lang).map((t, i) => {
    if (i === 0) return { ...t, done: true, doneBy: "ai" as const, doneAtMs: RENEWAL[0].atMs + LIVE_OFFSET_MS };
    if (i === 1) return { ...t, done: true, doneBy: "user" as const };
    return t;
  });
}

export function meetingContext(lang: Lang): string {
  return renewalContext(lang);
}

export function meetingPlaybook(lang: Lang) {
  return renewalPlaybook(lang);
}

/** The live suggestions shown so far, as showLiveSuggestion receives them. The
 *  last one is still on screen. */
export function suggestionCards(lang: Lang) {
  const zh = lang === "zh";
  const pb = renewalPlaybook(lang);
  return [
    {
      mode: "turn" as const,
      atMs: at(2, 14),
      finalsAtShow: 2,
      items: [
        {
          key: "g:agenda-open",
          kind: "generated" as const,
          text: zh ? "先確認今天要談定的範圍：席次、價格、導入時程" : "Set today's scope first: seats, price, onboarding time",
          source: null,
          confidence: 0.8,
        },
      ],
    },
    {
      mode: "lull" as const,
      atMs: at(6, 40),
      finalsAtShow: 9,
      items: [{ key: "t:pb-t2", kind: "topic" as const, text: pb.topics[1].text, source: null, confidence: 0.74 }],
    },
    {
      mode: "turn" as const,
      atMs: at(9, 32),
      finalsAtShow: 14,
      items: [
        { key: "b:pb-b3", kind: "branch" as const, text: pb.branches[2].then, source: pb.branches[2].when, confidence: 0.88 },
      ],
    },
    {
      mode: "lull" as const,
      atMs: at(13, 5),
      finalsAtShow: 21,
      items: [{ key: "t:pb-t3", kind: "topic" as const, text: pb.topics[2].text, source: null, confidence: 0.7 }],
    },
    {
      mode: "lull" as const,
      atMs: at(16, 58),
      finalsAtShow: 3,
      items: [
        { key: "t:pb-t1", kind: "topic" as const, text: pb.topics[0].text, source: null, confidence: 0.82 },
      ],
    },
    {
      mode: "turn" as const,
      atMs: RENEWAL[0].atMs + LIVE_OFFSET_MS + 9000,
      finalsAtShow: 4,
      items: [
        { key: "b:pb-b1", kind: "branch" as const, text: pb.branches[0].then, source: pb.branches[0].when, confidence: 0.91 },
      ],
    },
    {
      mode: "turn" as const,
      atMs: RENEWAL[2].atMs + LIVE_OFFSET_MS + 8000,
      finalsAtShow: 6,
      items: [
        { key: "b:pb-b2", kind: "branch" as const, text: pb.branches[1].then, source: pb.branches[1].when, confidence: 0.94 },
        {
          key: "g:confirm-okta",
          kind: "generated" as const,
          text: zh ? "先問：「你們的 SSO 現在是接在 Okta 上嗎？」" : "Ask first: “Is your SSO on Okta today?”",
          source: null,
          confidence: 0.77,
        },
      ],
    },
  ];
}

/** One question asked of the coach this meeting, with its answer. */
export function coachCards(lang: Lang) {
  if (lang === "zh") {
    return [
      {
        id: "ask-1",
        question: "到目前為止談了什麼？",
        answer:
          "- 客戶要續約，卡在**席次**：預算 40 席、報價 80 席。\n- 你守住 40 席門檻，改提**今年價格鎖到下次續約**，對方說有幫助。\n- 現在在問**導入時程**：上週你說兩週。\n\n**下一步**：先確認 SSO 是否已接 Okta，再承諾兩週。",
        busy: false,
      },
      {
        id: "ask-2",
        question: "對方還有什麼沒回答的？",
        answer:
          "1. **財務審核要多久**，最後誰簽核——還沒問。\n2. **資安問卷**的進度，對方沒提。\n\n可以在約定寄報價時一起問：「報價寄過去之後，財務那邊大概多久會有結果？」",
        busy: false,
      },
    ];
  }
  return [
    {
      id: "ask-1",
      question: "What's been covered so far?",
      answer:
        "- They want to renew; the blocker is **seats** — budgeted 40, quoted 80.\n- You held the 40-seat floor and offered a **price hold through the next renewal**; they said it helps.\n- Now they're asking about **onboarding time** — you said two weeks last week.\n\n**Next:** confirm SSO is on Okta before committing to two weeks.",
      busy: false,
    },
    {
      id: "ask-2",
      question: "What haven't they answered yet?",
      answer:
        "1. **How long finance review takes**, and who signs off — not asked yet.\n2. Where the **security questionnaire** stands — they haven't said.\n\nAsk both when you agree on the quote: “Once the quote is with you, how long does finance usually take?”",
      busy: false,
    },
  ];
}

// ── Voice typing ───────────────────────────────────────────────────────────
interface Dictation {
  agoMs: number;
  app: string;
  zh: string;
  en: string;
  style?: "tidy" | "concise";
}

const DICTATIONS: Dictation[] = [
  {
    agoMs: 12 * MIN,
    app: "com.tinyspeck.slackmacgap",
    zh: "北風的續約會等一下就開，報價我先用 40 席企業版準備，鎖價條款請法務幫忙看一下。",
    en: "Northwind's renewal call is coming up. I'm preparing the quote on the 40-seat enterprise tier — could legal look over the price-hold clause?",
    style: "tidy",
  },
  {
    agoMs: 47 * MIN,
    app: "com.apple.mail",
    zh: "Hi Dana，附上更新後的 onboarding 時程，SSO 接好之後兩週可以上線，有問題隨時跟我說。",
    en: "Hi Dana, attached is the updated onboarding timeline. Once SSO is connected we can go live in two weeks. Let me know if anything comes up.",
    style: "tidy",
  },
  {
    agoMs: 2 * HOUR + 5 * MIN,
    app: "com.apple.Notes",
    zh: "晴光實驗室：客服一天三百通，一半在問出貨進度，先從信箱開始導入。",
    en: "Halcyon Labs: three hundred support calls a day, half about order status. Start with the inbox.",
    style: "concise",
  },
  {
    agoMs: 3 * HOUR + 20 * MIN,
    app: "com.linear",
    zh: "匯出功能的 CSV 欄位順序跟網頁版不一致，週五前修好再進 QA。",
    en: "The CSV export's column order doesn't match the web app. Fix it before Friday so it can go to QA.",
  },
  {
    agoMs: DAY + 2 * HOUR,
    app: "com.tinyspeck.slackmacgap",
    zh: "Meridian 的 QBR 追蹤改到下週二下午三點半，deck 我今晚更新。",
    en: "Meridian's QBR follow-up moved to next Tuesday at three thirty. I'll update the deck tonight.",
    style: "tidy",
  },
  {
    agoMs: DAY + 5 * HOUR,
    app: "com.google.Chrome",
    zh: "請問貴公司目前的 SSO 是用 Okta 還是 Azure AD？",
    en: "Is your company's SSO on Okta or Azure AD today?",
  },
  {
    agoMs: 2 * DAY + 3 * HOUR,
    app: "com.apple.Notes",
    zh: "週會重點：匯出先做 CSV，PDF 下個月，客服明年再評估。",
    en: "Sync notes: export ships CSV first, PDF next month, support team to be revisited next year.",
    style: "concise",
  },
  {
    agoMs: 2 * DAY + 6 * HOUR,
    app: "com.tinyspeck.slackmacgap",
    zh: "Meridian 季度檢討的重點我晚點整理到 Notion。",
    en: "I'll put the key points from the Meridian review into Notion later today.",
    style: "tidy",
  },
  {
    agoMs: 3 * DAY + 1 * HOUR,
    app: "com.apple.mail",
    zh: "謝謝您今天撥空，會議記錄跟下一步已整理在附件，有需要調整的地方再麻煩告訴我。",
    en: "Thank you for your time today. The notes and next steps are attached; let me know if anything needs changing.",
    style: "tidy",
  },
];

/** The voice-typing log as `read_voice_history` returns it: JSONL. */
export function voiceHistory(lang: Lang, now: number): string {
  return DICTATIONS.map((d, i) =>
    JSON.stringify({
      id: `vt-${i}`,
      text: lang === "zh" ? d.zh : d.en,
      ts: now - d.agoMs,
      appBundleId: d.app,
      ...(d.style ? { polishStyle: d.style } : {}),
    }),
  ).join("\n");
}

/** The overlay mid-dictation: committed runs, then the tentative tail. */
export function overlayRuns(lang: Lang): { finals: string[]; tail: string } {
  return lang === "zh"
    ? { finals: ["好，我下午三點前把新的報價寄給你，"], tail: "裡面會包含鎖價條款跟" }
    : { finals: ["Sure, I'll send the revised quote before three, "], tail: "with the price hold and the" };
}
