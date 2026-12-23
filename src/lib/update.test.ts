import { describe, it, expect, beforeEach, vi } from "vitest";

// The boundaries the update flow crosses: the updater and process plugins, the
// Tauri IPC `invoke` (the show-on-next-launch marker in
// src-tauri/src/autostart.rs), the toast, and the store (only for the UI
// language). Every call lands in one ordered `calls` log, because the order is
// the point: the marker must exist BEFORE install_update, which on Windows
// exits the process from inside the call.
const m = vi.hoisted(() => ({
  calls: [] as string[],
  check: vi.fn(),
  relaunch: vi.fn(),
  invoke: vi.fn(),
  install: vi.fn(),
  openUrl: vi.fn(),
  toast: Object.assign(vi.fn(), { loading: vi.fn(), error: vi.fn() }),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: () => m.check() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => m.relaunch() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (url: string) => m.openUrl(url) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => m.invoke(...args),
  Channel: class {
    constructor(public onmessage: (message: unknown) => void) {}
  },
}));
vi.mock("sonner", () => ({ toast: m.toast }));
vi.mock("./tauriEvents", () => ({ isTauri: () => true }));
vi.mock("./store", () => ({ useStore: { getState: () => ({ settings: { language: "en" } }) } }));
vi.mock("./log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  attachConsoleOnce: vi.fn(),
}));

import { DOWNLOAD_URL, checkForUpdate, forceUpdate } from "./update";

/** The handle `check` returned, which install_update must be given. */
const RID = 7;

/** An Update stand-in; its install_update settles the way `outcome` says,
 *  after reporting `pcts`. */
function fakeUpdate(outcome: "installs" | "fails", pcts: number[] = []) {
  m.install.mockImplementation(async (args: { rid: number; onProgress: { onmessage: (pct: number) => void } }) => {
    expect(args.rid).toBe(RID);
    pcts.forEach((pct) => args.onProgress.onmessage(pct));
    if (outcome === "fails") throw new Error("signature mismatch");
  });
  return { rid: RID, version: "9.9.9", body: "" };
}

/** Surface the update toast and click its "Update & restart" action. */
async function clickUpdateAndRestart(update: ReturnType<typeof fakeUpdate>) {
  m.check.mockResolvedValueOnce(update);
  await checkForUpdate();
  const options = m.toast.mock.lastCall?.[1] as { action: { onClick: () => void } };
  options.action.onClick();
}

beforeEach(() => {
  m.calls.length = 0;
  m.check.mockReset();
  m.relaunch.mockReset().mockImplementation(async () => {
    m.calls.push("relaunch");
  });
  m.install.mockReset();
  m.invoke.mockReset().mockImplementation(async (cmd: string, args: unknown) => {
    m.calls.push(cmd);
    if (cmd === "install_update") await m.install(args);
  });
  m.toast.mockReset();
  m.toast.loading.mockReset();
  m.toast.error.mockReset();
  m.openUrl.mockReset().mockImplementation(async (url: string) => {
    m.calls.push(`open ${url}`);
  });
});

describe("update & restart", () => {
  it("marks the next launch to show the window before downloading, then relaunches", async () => {
    await clickUpdateAndRestart(fakeUpdate("installs"));
    await vi.waitFor(() => expect(m.calls).toContain("relaunch"));
    expect(m.calls).toEqual(["mark_show_on_next_launch", "install_update", "relaunch"]);
    expect(m.toast.error).not.toHaveBeenCalled();
  });

  it("clears the marker when the install fails, since nothing will relaunch", async () => {
    await clickUpdateAndRestart(fakeUpdate("fails"));
    await vi.waitFor(() => expect(m.calls).toContain("clear_show_on_next_launch"));
    expect(m.calls).toEqual(["mark_show_on_next_launch", "install_update", "clear_show_on_next_launch"]);
    expect(m.toast.error).toHaveBeenCalled();
  });

  it("says the update failed (not 'reopen') when nothing was installed, and offers a retry", async () => {
    // A bad signature used to surface as "installed, please reopen": the user
    // reopened into the old version and got the same prompt, forever.
    const update = fakeUpdate("fails");
    await clickUpdateAndRestart(update);
    await vi.waitFor(() => expect(m.toast.error).toHaveBeenCalled());
    const [message, options] = m.toast.error.mock.lastCall as [string, { action?: { label: string; onClick: () => void } }];
    expect(message).toMatch(/didn't install/);
    expect(message).not.toMatch(/reopen/);
    expect(options.action?.label).toBe("Retry");
    options.action?.onClick();
    await vi.waitFor(() => expect(m.install).toHaveBeenCalledTimes(2));
  });

  it("tells the user to reopen only when the install succeeded and the relaunch didn't", async () => {
    m.relaunch.mockRejectedValue(new Error("translocated"));
    await clickUpdateAndRestart(fakeUpdate("installs"));
    await vi.waitFor(() => expect(m.toast.error).toHaveBeenCalled());
    expect(m.toast.error.mock.lastCall?.[0]).toMatch(/reopen/);
  });

  it("keeps the marker when only the relaunch fails: the update is staged", async () => {
    m.relaunch.mockImplementation(async () => {
      m.calls.push("relaunch");
      throw new Error("translocated");
    });
    await clickUpdateAndRestart(fakeUpdate("installs"));
    await vi.waitFor(() => expect(m.toast.error).toHaveBeenCalled());
    expect(m.calls).toEqual(["mark_show_on_next_launch", "install_update", "relaunch"]);
  });

  it("still updates when the marker cannot be written", async () => {
    m.invoke.mockImplementation(async (cmd: string) => {
      m.calls.push(cmd);
      if (cmd === "mark_show_on_next_launch") throw new Error("read-only data dir");
    });
    await clickUpdateAndRestart(fakeUpdate("installs"));
    await vi.waitFor(() => expect(m.calls).toContain("relaunch"));
    expect(m.calls).toEqual(["mark_show_on_next_launch", "install_update", "relaunch"]);
  });
});

// The "update required" dialog's button: update in place, else the download page.
describe("forceUpdate", () => {
  it("installs and relaunches through the updater when a build is found", async () => {
    m.check.mockResolvedValueOnce(fakeUpdate("installs"));
    const pcts: number[] = [];
    expect(await forceUpdate((p) => pcts.push(p))).toBe("relaunched");
    expect(m.calls).toEqual(["mark_show_on_next_launch", "install_update", "relaunch"]);
    expect(m.openUrl).not.toHaveBeenCalled();
  });

  it("reports download progress", async () => {
    const update = fakeUpdate("installs", [25, 100]);
    m.check.mockResolvedValueOnce(update);
    const pcts: number[] = [];
    await forceUpdate((p) => pcts.push(p));
    expect(pcts).toEqual([25, 100]);
  });

  it("opens the download page when there is no update", async () => {
    m.check.mockResolvedValueOnce(null);
    expect(await forceUpdate(() => {})).toBe("opened");
    expect(m.openUrl).toHaveBeenCalledWith(DOWNLOAD_URL);
  });

  it("opens the download page when the check fails", async () => {
    m.check.mockRejectedValueOnce(new Error("offline"));
    expect(await forceUpdate(() => {})).toBe("opened");
    expect(m.openUrl).toHaveBeenCalledWith(DOWNLOAD_URL);
  });

  it("opens the download page when the install fails", async () => {
    m.check.mockResolvedValueOnce(fakeUpdate("fails"));
    expect(await forceUpdate(() => {})).toBe("opened");
    expect(m.calls).toEqual([
      "mark_show_on_next_launch",
      "install_update",
      "clear_show_on_next_launch",
      `open ${DOWNLOAD_URL}`,
    ]);
  });

  it("says reopen when the install finished but the relaunch did not", async () => {
    m.relaunch.mockRejectedValue(new Error("translocated"));
    m.check.mockResolvedValueOnce(fakeUpdate("installs"));
    expect(await forceUpdate(() => {})).toBe("reopen");
    expect(m.openUrl).not.toHaveBeenCalled();
  });

  it("reports an error only when the updater and the browser both fail", async () => {
    m.check.mockResolvedValueOnce(null);
    m.openUrl.mockRejectedValueOnce(new Error("no browser"));
    expect(await forceUpdate(() => {})).toBe("error");
  });

  it("never shows the update toast", async () => {
    m.check.mockResolvedValueOnce(fakeUpdate("fails"));
    await forceUpdate(() => {});
    expect(m.toast).not.toHaveBeenCalled();
    expect(m.toast.error).not.toHaveBeenCalled();
  });
});
