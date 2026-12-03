import { describe, expect, it } from "vitest";
import {
  MAX_APP_STYLE_RULES,
  categoryRule,
  resolvePolishStyle,
  ruleCategory,
  sanitizeAppStyleRules,
} from "./appStyle";

describe("resolvePolishStyle", () => {
  const rules = [
    { app: categoryRule("code"), style: "off" as const },
    { app: "com.microsoft.VSCode", style: "faithful" as const },
    { app: categoryRule("chat"), style: "concise" as const },
  ];

  it("prefers the app's own rule, then its category, then the global style", () => {
    expect(resolvePolishStyle("tidy", rules, "com.microsoft.vscode")).toEqual({
      style: "faithful",
      source: "app",
    });
    expect(resolvePolishStyle("tidy", rules, "com.googlecode.iterm2")).toEqual({
      style: "off",
      source: "category",
    });
    expect(resolvePolishStyle("tidy", rules, "slack.exe")).toEqual({ style: "concise", source: "category" });
    expect(resolvePolishStyle("tidy", rules, "com.apple.mail")).toEqual({ style: "tidy", source: "global" });
  });

  it("can turn polish on for one app while it is off everywhere else", () => {
    const on = [{ app: "com.apple.mail", style: "tidy" as const }];
    expect(resolvePolishStyle("off", on, "com.apple.mail").style).toBe("tidy");
    expect(resolvePolishStyle("off", on, "com.apple.notes").style).toBe("off");
  });

  it("uses the global style with no rules or no app", () => {
    expect(resolvePolishStyle("concise", [], "com.apple.mail").style).toBe("concise");
    expect(resolvePolishStyle("concise", undefined, "com.apple.mail").style).toBe("concise");
    expect(resolvePolishStyle("concise", rules, null).style).toBe("concise");
  });
});

describe("sanitizeAppStyleRules", () => {
  it("keeps well-formed rules, trimmed, one per app (last wins)", () => {
    expect(
      sanitizeAppStyleRules([
        { app: " com.apple.mail ", style: "tidy" },
        { app: "COM.APPLE.MAIL", style: "off" },
        { app: "category:chat", style: "concise" },
      ]),
    ).toEqual([
      { app: "COM.APPLE.MAIL", style: "off" },
      { app: "category:chat", style: "concise" },
    ]);
  });

  it("drops anything malformed", () => {
    expect(sanitizeAppStyleRules("nope")).toEqual([]);
    expect(
      sanitizeAppStyleRules([
        null,
        { app: "", style: "tidy" },
        { app: "x", style: "loud" },
        { app: "category:games", style: "off" },
        { app: 3, style: "off" },
      ]),
    ).toEqual([]);
  });

  it("drops an app id longer than any real one", () => {
    expect(sanitizeAppStyleRules([{ app: "a".repeat(129), style: "off" }])).toEqual([]);
    expect(sanitizeAppStyleRules([{ app: "a".repeat(128), style: "off" }])).toHaveLength(1);
  });

  it("caps the list", () => {
    const many = Array.from({ length: MAX_APP_STYLE_RULES + 5 }, (_, i) => ({ app: `a${i}`, style: "off" }));
    expect(sanitizeAppStyleRules(many)).toHaveLength(MAX_APP_STYLE_RULES);
  });
});

describe("ruleCategory", () => {
  it("reads a category rule and nothing else", () => {
    expect(ruleCategory("category:email")).toBe("email");
    expect(ruleCategory("category:nope")).toBeNull();
    expect(ruleCategory("com.apple.mail")).toBeNull();
  });
});
