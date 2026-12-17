import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The "update required" dialog: its copy in both languages, no way out for an
// official build (a signing key) and a "Later" for one without, and a button
// that goes through the updater before falling back to the download page.

vi.mock("../lib/log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));
const m = vi.hoisted(() => ({ forceUpdate: vi.fn() }));
vi.mock("../lib/update", () => ({ forceUpdate: (onPct: (p: number) => void) => m.forceUpdate(onPct) }));
vi.mock("../lib/cloud/signature", () => ({ hasSigningKey: async () => true }));
// The real dictionaries, without the store hook, so the view can also be
// called as a plain function to reach its buttons' handlers.
const lang = vi.hoisted(() => ({ current: "zh-TW" as "zh-TW" | "en" }));
vi.mock("../i18n", async () => {
  const { translate } = await import("../i18n/messages");
  return {
    useI18n: () => ({
      language: lang.current,
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate(lang.current, key, vars),
    }),
  };
});

import { useLiveStore } from "../lib/store";
import { useUpdateRequired } from "../lib/cloud/updateRequired";
import {
  UpdateRequiredDialog,
  UpdateRequiredView,
  runForceUpdate,
  type UpdateRequiredViewProps,
} from "./UpdateRequiredDialog";

// A server render reads each zustand store's INITIAL state object.
const LIVE = useLiveStore.getInitialState();
const PRISTINE_STATUS = LIVE.meetingStatus;
const FLAG = useUpdateRequired.getInitialState();

function setLanguage(language: "zh-TW" | "en") {
  lang.current = language;
}

const props = (over: Partial<UpdateRequiredViewProps> = {}): UpdateRequiredViewProps => ({
  canDismiss: false,
  busy: false,
  pct: null,
  notice: null,
  onUpdate: vi.fn(),
  onLater: vi.fn(),
  ...over,
});

const view = (over: Partial<UpdateRequiredViewProps> = {}) =>
  renderToStaticMarkup(createElement(UpdateRequiredView, props(over)));

/** Every `<button>`-ish element (has onClick) in a rendered element tree. */
function clickables(node: ReactNode, out: ReactElement<{ onClick?: () => void }>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => clickables(n, out));
  else if (isValidElement<{ onClick?: () => void; children?: ReactNode }>(node)) {
    if (node.props.onClick) out.push(node);
    clickables(node.props.children, out);
  }
  return out;
}

beforeEach(() => {
  setLanguage("zh-TW");
  m.forceUpdate.mockReset();
});

afterEach(() => {
  LIVE.meetingStatus = PRISTINE_STATUS;
  Object.assign(FLAG, { required: false, dismissed: false });
});

describe("copy", () => {
  it("says only that this version must be updated, in Traditional Chinese", () => {
    const html = view();
    expect(html).toContain("請更新 Parley");
    expect(html).toContain("這個版本已無法繼續使用，請更新到最新版本。");
    expect(html).toContain("立即更新");
    expect(html).not.toMatch(/簽章|安全|API/);
  });

  it("and in English", () => {
    setLanguage("en");
    const html = view({ canDismiss: true });
    expect(html).toContain("Update Parley");
    expect(html).toContain("This version can no longer be used. Please update to the latest version.");
    expect(html).toContain("Update now");
    expect(html).toContain("Later");
    expect(html).not.toMatch(/signature|security|API/i);
  });

  it("shows progress while updating, and the existing inline error after", () => {
    setLanguage("en");
    expect(view({ busy: true, pct: 42 })).toContain("Updating… 42%");
    expect(view({ notice: "error" })).toContain("The update didn&#x27;t install");
    expect(view({ notice: "reopen" })).toContain("please quit and reopen Parley");
  });
});

describe("dismissal", () => {
  it("an official build (signing key) gets the update button only", () => {
    const p = props({ canDismiss: false });
    const buttons = clickables(UpdateRequiredView(p));
    expect(buttons).toHaveLength(1);
    buttons[0].props.onClick?.();
    expect(p.onUpdate).toHaveBeenCalledOnce();
    expect(view()).not.toContain("稍後");
    // No backdrop or close control to click.
    expect(view()).not.toMatch(/aria-label="(關閉|Dismiss|Close)"/);
  });

  it("a build without a key can choose Later", () => {
    const p = props({ canDismiss: true });
    const buttons = clickables(UpdateRequiredView(p));
    expect(buttons).toHaveLength(2);
    buttons[0].props.onClick?.();
    expect(p.onLater).toHaveBeenCalledOnce();
    expect(view({ canDismiss: true })).toContain("稍後");
  });
});

describe("UpdateRequiredDialog", () => {
  const render = () => renderToStaticMarkup(createElement(UpdateRequiredDialog));

  it("renders only while the flag is set and not dismissed", () => {
    expect(render()).toBe("");
    Object.assign(FLAG, { required: true });
    expect(render()).toContain("請更新 Parley");
    Object.assign(FLAG, { dismissed: true });
    expect(render()).toBe("");
  });

  it("waits for a recording to end, so Stop stays reachable", () => {
    Object.assign(FLAG, { required: true });
    LIVE.meetingStatus = "recording";
    expect(render()).toBe("");
  });

  it("offers no Later until the signing-key answer arrives", () => {
    Object.assign(FLAG, { required: true });
    expect(render()).not.toContain("稍後");
  });
});

describe("the update button", () => {
  it("goes through the updater and stays quiet when it relaunches or opens the page", async () => {
    const onPct = vi.fn();
    for (const result of ["relaunched", "opened"]) {
      m.forceUpdate.mockResolvedValueOnce(result);
      expect(await runForceUpdate(onPct)).toBeNull();
    }
    expect(m.forceUpdate).toHaveBeenCalledWith(onPct);
  });

  it("shows reopen or the error when that is how it ended", async () => {
    m.forceUpdate.mockResolvedValueOnce("reopen");
    expect(await runForceUpdate(() => {})).toBe("reopen");
    m.forceUpdate.mockResolvedValueOnce("error");
    expect(await runForceUpdate(() => {})).toBe("error");
    m.forceUpdate.mockRejectedValueOnce(new Error("boom"));
    expect(await runForceUpdate(() => {})).toBe("error");
  });
});
