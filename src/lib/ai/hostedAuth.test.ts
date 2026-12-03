import { describe, expect, it, vi } from "vitest";

vi.mock("../log", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  REPROBE_AFTER_MS,
  hostedChatBlocked,
  noteHostedChatRejected,
  readRefusal,
  tokenFingerprint,
  type RefusalStore,
} from "./hostedAuth";

function memory(): RefusalStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe("noteHostedChatRejected", () => {
  it("pauses hosted chat when the session is valid elsewhere, then re-probes", async () => {
    const s = memory();
    const verdict = await noteHostedChatRejected("tok-1", "UNAUTHORIZED", {
      refreshSession: async () => {},
      token: () => "tok-1",
      now: () => 1000,
      store: s,
    });
    expect(verdict).toBe("refused");
    expect(readRefusal(s)).toEqual({ at: 1000, token: tokenFingerprint("tok-1"), code: "UNAUTHORIZED" });
    expect(hostedChatBlocked("tok-1", 1000 + REPROBE_AFTER_MS - 1, s)).toBe(true);
    // Time to try again.
    expect(hostedChatBlocked("tok-1", 1000 + REPROBE_AFTER_MS, s)).toBe(false);
  });

  it("records nothing when the cloud says the session is gone (signed out)", async () => {
    const s = memory();
    const refresh = vi.fn(async () => {});
    const verdict = await noteHostedChatRejected("tok-1", null, {
      refreshSession: refresh,
      token: () => null,
      now: () => 1,
      store: s,
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(verdict).toBe("signedOut");
    expect(readRefusal(s)).toBeNull();
  });

  it("records nothing when a new sign-in replaced the token meanwhile", async () => {
    const s = memory();
    await noteHostedChatRejected("old", null, {
      refreshSession: async () => {},
      token: () => "new",
      now: () => 1,
      store: s,
    });
    expect(hostedChatBlocked("new", 2, s)).toBe(false);
  });

  it("survives a re-validation that throws (offline)", async () => {
    const s = memory();
    const verdict = await noteHostedChatRejected("tok", null, {
      refreshSession: async () => {
        throw new Error("Load failed");
      },
      token: () => "tok",
      now: () => 5,
      store: s,
    });
    expect(verdict).toBe("refused");
  });
});

describe("hostedChatBlocked", () => {
  it("drops a refusal recorded for another session", async () => {
    const s = memory();
    await noteHostedChatRejected("a", null, { refreshSession: async () => {}, token: () => "a", now: () => 0, store: s });
    expect(hostedChatBlocked("b", 1, s)).toBe(false);
    expect(readRefusal(s)).toBeNull();
  });

  it("never blocks without a session", () => {
    expect(hostedChatBlocked(null, 0, memory())).toBe(false);
  });

  it("never stores the token itself", async () => {
    const s = memory();
    await noteHostedChatRejected("secret-token", null, {
      refreshSession: async () => {},
      token: () => "secret-token",
      now: () => 0,
      store: s,
    });
    expect([...s.data.values()].join()).not.toContain("secret-token");
  });
});
