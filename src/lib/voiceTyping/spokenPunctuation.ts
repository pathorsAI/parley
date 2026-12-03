//! Spoken punctuation names → the marks they name, for Chinese dictation.
//!
//! Saying 「逗號」 is how people put a comma where the recognizer would not,
//! and they expect 逗號 to become ， and 破折號 to become ——. Parley left the
//! word in the text unless the LLM polish happened to fix it, and polish is optional,
//! skips short dictations, and never reaches the live preview. This pass is
//! deterministic, offline and zero-latency, and runs on the joined transcript
//! before softenPausePeriods (transcript.ts). So it works with polish off, and
//! what the overlay shows is what gets pasted.
//!
//! The hard part is the word used as a noun: 「這個句號要刪掉」, 「打逗號」,
//! 「換行符號」, 「自動換行」 talk about punctuation and must stay as said. A
//! name is only taken as a mark when nothing around it says "noun":
//!
//! - not right after a word that makes it an object or a thing (個, 這, 那,
//!   打, 加, 用, 的, 有, 是, 叫, 自動, 要, …);
//! - not right before a word that continues it as a noun (符號, 鍵, 的, 是,
//!   要, 怎麼, 用法, 前面, 」, …).
//!
//! When it is taken, the marks and spaces the recognizer put around the spoken
//! word go with it ("很好，逗號。我們" → "很好，我們"). Before a line break the
//! previous mark stays: a list item may end with 。.
//!
//! Han only. ASCII text is never touched, and neither are English names for
//! marks: "comma" is far more often just the word. No imports on purpose:
//! bundled into the overlay window, like punctuation.ts.

/** Each spoken name and the mark it produces. Traditional and Simplified,
 *  since a provider's output reaches here already converted but a custom
 *  dictionary or a mixed run might not be. */
const NAMES: ReadonlyArray<readonly [string, string]> = [
  ["驚嘆號", "！"],
  ["驚歎號", "！"],
  ["感嘆號", "！"],
  ["感歎號", "！"],
  ["惊叹号", "！"],
  ["感叹号", "！"],
  ["破折號", "——"],
  ["破折号", "——"],
  ["刪節號", "……"],
  ["省略號", "……"],
  ["删节号", "……"],
  ["省略号", "……"],
  ["上引號", "「"],
  ["下引號", "」"],
  ["上引号", "「"],
  ["下引号", "」"],
  ["左括號", "（"],
  ["右括號", "）"],
  ["左括号", "（"],
  ["右括号", "）"],
  ["下一行", "\n"],
  ["逗號", "，"],
  ["逗号", "，"],
  ["句號", "。"],
  ["句点", "。"],
  ["句點", "。"],
  ["句号", "。"],
  ["問號", "？"],
  ["问号", "？"],
  ["冒號", "："],
  ["冒号", "："],
  ["分號", "；"],
  ["分号", "；"],
  ["頓號", "、"],
  ["顿号", "、"],
  ["換行", "\n"],
  ["换行", "\n"],
];

const MARK_OF = new Map(NAMES);

/** Longest first, so 驚嘆號 wins over anything it contains. */
const PATTERN = new RegExp(
  [...MARK_OF.keys()].sort((a, b) => b.length - a.length).join("|"),
  "gu",
);

/** Words right before a name that make it the thing being talked about:
 *  determiners and measure words (這個, 一個, 那些), verbs that take it as an
 *  object (打, 加, 用, 刪, 放, 改, 換成), possession and being (的, 有, 是, 叫),
 *  and modifiers that make 換行 a feature (自動, 不要, 要不要). Checked as a
 *  suffix of the text before the name, after skipping spaces. */
const NOUN_BEFORE = [
  // Determiners and measure words: 這個句號, 那些逗號, 什麼符號.
  "個", "這", "那", "些", "種", "每", "哪", "什麼", "什么",
  // Verbs that take the mark as their object: 打逗號, 加逗號, 刪句號.
  "打", "加", "用", "刪", "删", "放", "改", "換成", "换成", "改成", "太多", "太少",
  "的", "沒有", "没有", "這是", "那是", "不是", "叫", "把", "被",
  // 換行 as a feature or a question: 自動換行, 要不要換行.
  "自動", "自动", "不要", "不會", "不会", "可以", "不用", "怎麼", "怎么",
  // Idioms: 畫下句點, 打上問號, 一個大問號.
  "畫下", "画下", "劃下", "划下", "畫上", "画上", "打上", "加上", "個大",
  "從", "从", "往", "第",
  "「", "“", "\"", "'",
];
// Deliberately absent: single characters that also END ordinary words, where
// the name right after them is a real spoken mark — 功能逗號 (能), 開會逗號
// (會), 現在逗號 (在), 一下逗號 (下), 晚上逗號 (上), 很多逗號 (多), 重要逗號
// (要), 但是逗號 (是). Their noun uses are caught by the multi-character forms
// above, or by the word after the name.

/** Extra words before a LINE-BREAK name that make it a place, not a command:
 *  看下一行, 跳到下一行, 在下一行. Only for those names: before 逗號 the same
 *  characters end ordinary words (看到, 現在). */
const LINE_BEFORE = ["看", "到", "在", "往"];

/** Words right after a name that continue it as a noun. */
const NOUN_AFTER = [
  "符號", "符号", "符", "鍵", "键", "的", "是", "用法", "前面", "後面", "后面",
  "怎麼", "怎么", "應該", "应该", "嗎", "吗", "呢", "太多", "太少", "改成", "換成", "换成",
  "」", "”", "\"", "'",
];
// Deliberately absent: words that just as often open the next clause after a
// real spoken mark (要, 會, 不, 也, 還是, 跟, …) — "好累逗號要不要休息".

/** Marks and spaces the recognizer may have put around a spoken name. */
const SURROUNDING = /[\s，。、,.]/u;

function endsWithAny(s: string, words: readonly string[]): boolean {
  return words.some((w) => s.endsWith(w));
}

function startsWithAny(s: string, words: readonly string[]): boolean {
  return words.some((w) => s.startsWith(w));
}

/** Whether the name at `start..end` of `text` is spoken punctuation rather
 *  than a word about punctuation. Exported for tests. */
/** How far around a name the guards look. Every guard word is at most a few
 *  characters, and the spaces the recognizer adds are short, so a fixed
 *  window keeps the whole pass linear in the dictation's length. */
const GUARD_WINDOW = 12;

export function isSpokenMark(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - GUARD_WINDOW), start).trimEnd();
  const after = text.slice(end, end + GUARD_WINDOW).trimStart();
  if (endsWithAny(before, NOUN_BEFORE)) return false;
  if (MARK_OF.get(text.slice(start, end)) === "\n" && endsWithAny(before, LINE_BEFORE)) return false;
  if (startsWithAny(after, NOUN_AFTER)) return false;
  return true;
}

/**
 * Replace spoken punctuation names with their marks. Pure; leaves the text
 * unchanged when nothing qualifies (the common case costs one regex test).
 */
export function applySpokenPunctuation(text: string): string {
  if (!PATTERN.test(text)) return text;
  PATTERN.lastIndex = 0;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(PATTERN)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!isSpokenMark(text, start, end)) continue;
    const mark = MARK_OF.get(m[0]) ?? m[0];
    let head = text.slice(last, start);
    // The recognizer's own marks and spaces around the spoken word go — except
    // a mark before a line break, which may end the line on purpose.
    if (mark === "\n") head = head.trimEnd();
    else while (head && SURROUNDING.test(head.slice(-1))) head = head.slice(0, -1);
    out += head + mark;
    last = end;
    while (last < text.length && SURROUNDING.test(text[last])) last++;
  }
  return out + text.slice(last);
}
