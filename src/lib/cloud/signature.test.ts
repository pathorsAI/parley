import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Parley app signature, webview side: the header comes from the Rust
// command, is added to cloud requests only, and a clock-skew refusal is
// re-signed and sent exactly once.

const ipc = vi.hoisted(() => ({
  cloudSignature: vi.fn<(args: { method: string; url: string; token: string | null }) => Promise<string | null>>(),
  cloudNoteServerTime: vi.fn<(args: { serverTime: number }) => Promise<void>>(),
}));
vi.mock("../ipc/commands", () => ipc);

const env = vi.hoisted(() => ({ tauri: true }));
vi.mock("../platform", () => ({ isTauri: () => env.tauri }));
vi.mock("../tauriEvents", () => ({ isTauri: () => env.tauri }));
vi.mock("../log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const auth = vi.hoisted(() => ({
  state: { cloudAuth: { token: "sess_abc123" } as { token: string } | null, setCloudAuth: vi.fn() },
}));
vi.mock("../store", () => ({ useStore: { getState: () => auth.state } }));

const { CLOUD_URL } = await import("./cloudUrl");
const { SIGNATURE_HEADER, fetchSigned, isCloudUrl, signedHeaders } = await import("./signature");
const { CloudError, cloudFetch, fetchMe, signOut } = await import("./client");
const { hostedChatFetch, signedWebviewFetch } = await import("../ai/hostedChat");
const { aiTask } = await import("../ai/tasks/catalog");

const SIG = "v1;k=desktop-1;t=1766000000;s=abc";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const skew = (serverTime: unknown = 1766000999) => json(403, { error: "app_signature_skew", serverTime });

type Call = [RequestInfo | URL, RequestInit | undefined];
const sigOf = (call: Call) => new Headers(call[1]?.headers).get(SIGNATURE_HEADER);

let fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  env.tauri = true;
  auth.state.cloudAuth = { token: "sess_abc123" };
  auth.state.setCloudAuth.mockReset();
  ipc.cloudSignature.mockReset().mockResolvedValue(SIG);
  ipc.cloudNoteServerTime.mockReset().mockResolvedValue(undefined);
  fetchMock = vi.fn(async () => json(200, { ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("isCloudUrl", () => {
  it("compares origins, not prefixes", () => {
    expect(isCloudUrl(`${CLOUD_URL}/me`)).toBe(true);
    expect(isCloudUrl(`${CLOUD_URL}.evil.example/me`)).toBe(false);
    expect(isCloudUrl(`https://evil.example/${CLOUD_URL}/me`)).toBe(false);
    expect(isCloudUrl("https://api.openai.com/v1/chat/completions")).toBe(false);
    expect(isCloudUrl("not a url")).toBe(false);
  });
});

describe("signedHeaders", () => {
  it("returns the command's header for a cloud URL", async () => {
    expect(await signedHeaders("post", `${CLOUD_URL}/feedback`, null)).toEqual({ [SIGNATURE_HEADER]: SIG });
    expect(ipc.cloudSignature).toHaveBeenCalledWith({ method: "POST", url: `${CLOUD_URL}/feedback`, token: null });
  });

  it("returns nothing when the build has no key", async () => {
    ipc.cloudSignature.mockResolvedValue(null);
    expect(await signedHeaders("GET", `${CLOUD_URL}/me`, "t")).toEqual({});
  });

  it("never asks Rust about another host", async () => {
    for (const url of ["https://api.openai.com/v1/chat/completions", `${CLOUD_URL}.evil.example/me`]) {
      expect(await signedHeaders("POST", url, "sk-key")).toEqual({});
    }
    expect(ipc.cloudSignature).not.toHaveBeenCalled();
  });

  it("outside Tauri (tests, browser preview) resolves to no header without throwing", async () => {
    env.tauri = false;
    expect(await signedHeaders("GET", `${CLOUD_URL}/me`, "t")).toEqual({});
    expect(ipc.cloudSignature).not.toHaveBeenCalled();
  });

  it("swallows a failing command", async () => {
    ipc.cloudSignature.mockRejectedValue(new Error("no such command"));
    expect(await signedHeaders("GET", `${CLOUD_URL}/me`, "t")).toEqual({});
  });
});

describe("fetchSigned", () => {
  it("sends a BYOK request untouched and never calls the command", async () => {
    const init = { method: "POST", headers: { Authorization: "Bearer sk-vendor" }, body: "{}" };
    await fetchSigned(fetchMock, "https://api.openai.com/v1/chat/completions", init);
    expect(ipc.cloudSignature).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][1]).toBe(init);
  });

  it("does not retry a stream body after a skew refusal", async () => {
    fetchMock.mockResolvedValueOnce(skew());
    const body = new ReadableStream();
    const res = await fetchSigned(fetchMock, `${CLOUD_URL}/recordings/r1/audio`, { method: "PUT", body });
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ipc.cloudNoteServerTime).not.toHaveBeenCalled();
  });

  it("does not retry when the request went out unsigned", async () => {
    ipc.cloudSignature.mockResolvedValue(null);
    fetchMock.mockResolvedValueOnce(skew());
    const res = await fetchSigned(fetchMock, `${CLOUD_URL}/me`, {});
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores a skew body without a numeric serverTime", async () => {
    fetchMock.mockResolvedValueOnce(skew("soon"));
    const res = await fetchSigned(fetchMock, `${CLOUD_URL}/me`, {});
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("cloudFetch", () => {
  it("adds the signature, bound to the method, URL and session token", async () => {
    await cloudFetch("/folders", { method: "POST", body: "{}" });
    expect(ipc.cloudSignature).toHaveBeenCalledWith({ method: "POST", url: `${CLOUD_URL}/folders`, token: "sess_abc123" });
    const call = fetchMock.mock.calls[0] as Call;
    expect(sigOf(call)).toBe(SIG);
    expect(new Headers(call[1]?.headers).get("authorization")).toBe("Bearer sess_abc123");
  });

  it("omits the header when the command returns null", async () => {
    ipc.cloudSignature.mockResolvedValue(null);
    await cloudFetch("/me/usage");
    expect(sigOf(fetchMock.mock.calls[0] as Call)).toBeNull();
  });

  it("re-signs and retries once after a clock-skew refusal", async () => {
    ipc.cloudSignature.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    fetchMock.mockResolvedValueOnce(skew(1766000999));
    const res = await cloudFetch("/folders", { method: "POST", body: JSON.stringify({ name: "a" }) });
    expect(res.status).toBe(200);
    expect(ipc.cloudNoteServerTime).toHaveBeenCalledWith({ serverTime: 1766000999 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => sigOf(c as Call))).toEqual(["first", "second"]);
    expect(fetchMock.mock.calls[1][1]?.body).toBe(JSON.stringify({ name: "a" }));
  });

  it("retries only once: a second skew refusal is an ordinary error", async () => {
    fetchMock.mockImplementation(async () => skew());
    await expect(cloudFetch("/me/usage")).rejects.toBeInstanceOf(CloudError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(auth.state.setCloudAuth).not.toHaveBeenCalled();
  });

  it("treats 426 and 403 app_signature_invalid as ordinary errors: no retry, no sign-out", async () => {
    for (const [status, error] of [
      [426, "app_update_required"],
      [403, "app_signature_invalid"],
    ] as const) {
      fetchMock.mockReset().mockResolvedValue(json(status, { error }));
      const err = await cloudFetch("/me/usage").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CloudError);
      expect((err as InstanceType<typeof CloudError>).status).toBe(status);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    expect(auth.state.setCloudAuth).not.toHaveBeenCalled();
    expect(ipc.cloudNoteServerTime).not.toHaveBeenCalled();
  });
});

describe("fetchMe and sign-out", () => {
  it("sign /me with the token being checked", async () => {
    fetchMock.mockResolvedValue(json(200, { user: null, activeOrganizationId: null }));
    await fetchMe("tok-2");
    expect(ipc.cloudSignature).toHaveBeenCalledWith({ method: "GET", url: `${CLOUD_URL}/me`, token: "tok-2" });
    expect(sigOf(fetchMock.mock.calls[0] as Call)).toBe(SIG);
  });

  it("sign the session revoke", async () => {
    await signOut();
    expect(ipc.cloudSignature).toHaveBeenCalledWith({
      method: "POST",
      url: `${CLOUD_URL}/auth/sign-out`,
      token: "sess_abc123",
    });
    expect(sigOf(fetchMock.mock.calls[0] as Call)).toBe(SIG);
  });
});

describe("hosted chat", () => {
  const url = `${CLOUD_URL}/v1/ai/report/chat/completions`;
  const init = () => ({
    method: "POST",
    headers: { Authorization: "Bearer sess_abc123", "user-agent": "ai-sdk/x" },
    body: JSON.stringify({ model: "parley-smart", messages: [] }),
  });

  it("adds the signature to the streamed call and keeps the body readable", async () => {
    fetchMock.mockResolvedValue(new Response("data: hi\n\n", { status: 200 }));
    const res = await hostedChatFetch(aiTask("filing"))(url, init());
    expect(await res.text()).toBe("data: hi\n\n");
    expect(ipc.cloudSignature).toHaveBeenCalledWith({ method: "POST", url, token: "sess_abc123" });
    const call = fetchMock.mock.calls[0] as Call;
    expect(sigOf(call)).toBe(SIG);
    // webviewFetch still strips the SDK's user-agent.
    expect(new Headers(call[1]?.headers).get("user-agent")).toBeNull();
  });

  it("omits the header when the command returns null", async () => {
    ipc.cloudSignature.mockResolvedValue(null);
    await signedWebviewFetch(url, init());
    expect(sigOf(fetchMock.mock.calls[0] as Call)).toBeNull();
  });

  it("re-signs and retries a skew refusal once, resending the JSON body", async () => {
    fetchMock.mockResolvedValueOnce(skew(1766000500));
    const res = await hostedChatFetch(aiTask("filing"))(url, init());
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(ipc.cloudNoteServerTime).toHaveBeenCalledWith({ serverTime: 1766000500 });
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { parley_task?: unknown };
    expect(body.parley_task).toBeDefined();
  });
});
