import { describe, expect, it } from "vitest";
import { translate, type TranslationKey } from "../../i18n/messages";
import type { MeetingPlaybook } from "./playbook";
import { playbookSummary } from "./playbookSummary";

function playbook(branches: number, topics: number): MeetingPlaybook {
  return {
    branches: Array.from({ length: branches }, (_, i) => ({ id: `b${i}`, when: "w", then: "t" })),
    topics: Array.from({ length: topics }, (_, i) => ({ id: `t${i}`, text: "x" })),
  };
}

const en = (key: TranslationKey, vars?: Record<string, string | number>) => translate("en", key, vars);
const zh = (key: TranslationKey, vars?: Record<string, string | number>) => translate("zh-TW", key, vars);

describe("playbookSummary", () => {
  it("reads as optional while empty", () => {
    expect(playbookSummary(playbook(0, 0), en)).toBe("Optional");
    expect(playbookSummary(playbook(0, 0), zh)).toBe("選填");
  });

  it("uses the singular for exactly one", () => {
    expect(playbookSummary(playbook(1, 1), en)).toBe("1 response · 1 topic");
  });

  it("uses the plural otherwise", () => {
    expect(playbookSummary(playbook(3, 2), en)).toBe("3 responses · 2 topics");
    expect(playbookSummary(playbook(3, 3), zh)).toBe("3 個應對 · 3 個話題");
  });

  it("leaves out a list that is empty", () => {
    expect(playbookSummary(playbook(2, 0), en)).toBe("2 responses");
    expect(playbookSummary(playbook(0, 1), en)).toBe("1 topic");
  });
});
