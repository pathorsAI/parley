import { describe, expect, it } from "vitest";
import { applySpokenPunctuation as p } from "./spokenPunctuation";

describe("applySpokenPunctuation", () => {
  it("turns each spoken name into its mark", () => {
    expect(p("今天天氣很好逗號我們出去走走句號")).toBe("今天天氣很好，我們出去走走。");
    expect(p("你明天會來嗎問號")).toBe("你明天會來嗎？");
    expect(p("太好了驚嘆號")).toBe("太好了！");
    expect(p("太好了感嘆號")).toBe("太好了！");
    expect(p("注意冒號下午開會")).toBe("注意：下午開會");
    expect(p("第一分號第二")).toBe("第一；第二");
    expect(p("蘋果頓號香蕉頓號橘子")).toBe("蘋果、香蕉、橘子");
    expect(p("結論破折號先不做")).toBe("結論——先不做");
    expect(p("他說上引號好下引號")).toBe("他說「好」");
    expect(p("備註左括號選填右括號")).toBe("備註（選填）");
  });

  it("turns 換行 and 下一行 into a line break, keeping the line's own mark", () => {
    expect(p("第一點買牛奶。換行第二點買蛋")).toBe("第一點買牛奶。\n第二點買蛋");
    expect(p("第一點 下一行 第二點")).toBe("第一點\n第二點");
  });

  it("drops the marks and spaces the recognizer put around the spoken word", () => {
    expect(p("今天很好，逗號。我們出去")).toBe("今天很好，我們出去");
    expect(p("今天很好 逗號 我們出去")).toBe("今天很好，我們出去");
    expect(p("真的嗎。問號。")).toBe("真的嗎？");
  });

  it("handles several names in a row", () => {
    expect(p("好了句號換行下一段")).toBe("好了。\n下一段");
  });

  it("leaves a name used as a noun alone", () => {
    for (const s of [
      "這個句號要刪掉",
      "那個逗號可以拿掉",
      "幫我打逗號",
      "這裡加逗號比較好",
      "換行符號不見了",
      "自動換行要打開",
      "要不要換行",
      "逗號的用法很重要",
      "句號是什麼",
      "問號怎麼打",
      "請看下一行",
      "在逗號後面加空格",
      "這件事終於畫下句點",
      "我心裡打上問號",
      "一個大問號",
      "按換行鍵",
      "「逗號」這兩個字",
      "破折號應該用全形",
    ]) {
      expect(p(s)).toBe(s);
    }
  });

  it("converts after words that merely end in a guard-like character", () => {
    expect(p("這個功能逗號我們之後再談")).toBe("這個功能，我們之後再談");
    expect(p("明天要開會逗號記得準備")).toBe("明天要開會，記得準備");
    expect(p("現在逗號先這樣")).toBe("現在，先這樣");
    expect(p("我想一下逗號好")).toBe("我想一下，好");
    expect(p("今天晚上逗號有空嗎")).toBe("今天晚上，有空嗎");
    expect(p("事情很多逗號慢慢來")).toBe("事情很多，慢慢來");
    expect(p("但是逗號問題還在")).toBe("但是，問題還在");
  });

  it("treats 下一行 after 看 / 到 / 在 as a place, not a command", () => {
    expect(p("我們看下一行")).toBe("我們看下一行");
    expect(p("跳到下一行")).toBe("跳到下一行");
    // ...but 看到 before a comma is just a word.
    expect(p("我看到逗號他就走了")).toBe("我看到，他就走了");
  });

  it("still converts when the next clause starts with a common word", () => {
    expect(p("好累逗號要不要休息")).toBe("好累，要不要休息");
    expect(p("很冷逗號不過還好")).toBe("很冷，不過還好");
  });

  it("never touches text without a name, or English", () => {
    expect(p("我們明天見")).toBe("我們明天見");
    expect(p("add a comma here, period.")).toBe("add a comma here, period.");
    expect(p("")).toBe("");
  });

  it("converts a dictation that is only the name", () => {
    expect(p("逗號")).toBe("，");
    expect(p("換行")).toBe("\n");
  });

  it("is idempotent", () => {
    const once = p("今天很好逗號我們出去句號");
    expect(p(once)).toBe(once);
  });
});

describe("cost on a long dictation", () => {
  it("stays linear on a 10-minute dictation full of names and spaces", () => {
    const chunk = "我們今天討論新的功能逗號然後下一步     要準備句號換行";
    const long = chunk.repeat(250); // ~6,000 characters, 750 names
    const started = performance.now();
    const out = p(long);
    expect(performance.now() - started).toBeLessThan(200);
    expect(out).not.toContain("逗號");
    expect(out.split("\n").length).toBe(251);
  });
});
