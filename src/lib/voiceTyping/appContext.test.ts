import { describe, expect, it } from "vitest";
import { APP_CONTEXT_LINES, appCategory } from "./appContext";

describe("appCategory", () => {
  it("knows the common apps on both platforms", () => {
    expect(appCategory("com.apple.mail")).toBe("email");
    expect(appCategory("OUTLOOK.EXE")).toBe("email");
    expect(appCategory("com.tinyspeck.slackmacgap")).toBe("chat");
    expect(appCategory("jp.naver.line.mac")).toBe("chat");
    expect(appCategory("com.microsoft.VSCode")).toBe("code");
    expect(appCategory("com.googlecode.iterm2")).toBe("code");
    expect(appCategory("WindowsTerminal.exe")).toBe("code");
    expect(appCategory("notion.id")).toBe("docs");
    expect(appCategory("com.apple.Notes")).toBe("docs");
  });

  it("covers app families", () => {
    expect(appCategory("com.jetbrains.intellij")).toBe("code");
    expect(appCategory("com.jetbrains.pycharm.ce")).toBe("code");
    expect(appCategory("idea64.exe")).toBe("code");
  });

  it("gives no hint for browsers, unknown apps and nothing", () => {
    expect(appCategory("com.google.Chrome")).toBeNull();
    expect(appCategory("chrome.exe")).toBeNull();
    expect(appCategory("com.example.unknown")).toBeNull();
    expect(appCategory("")).toBeNull();
    expect(appCategory(null)).toBeNull();
    expect(appCategory(undefined)).toBeNull();
  });

  it("never licenses adding what was not said", () => {
    expect(APP_CONTEXT_LINES.email).toMatch(/Do not add a greeting/);
  });
});
