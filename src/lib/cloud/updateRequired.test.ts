import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "Update required": a Parley Cloud 426 `app_update_required` — to a REST
// call, hosted chat, or (through the backend's session code) the live STT
// handshake — raises one app-wide flag. Nothing else does: other statuses,
// other bodies, other hosts.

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
const { fetchSigned, hasSigningKey } = await import("./signature");
const { cloudFetch, fetchMe } = await import("./client");
const { hostedChatFetch, signedWebviewFetch } = await import("../ai/hostedChat");
const { aiTask } = await import("../ai/tasks/catalog");
const { dismissUpdateRequired, isUpdateRequiredResponse, markUpdateRequired, useUpdateRequired } = await import(
  "./updateRequired"
);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const updateRequired = () => json(426, { error: "app_update_required", minVersion: "9.9.9" });
const required = () => useUpdateRequired.getState().required;

let fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  env.tauri = true;
  auth.state.cloudAuth = { token: "sess_abc123" };
  auth.state.setCloudAuth.mockReset();
  ipc.cloudSignature.mockReset().mockResolvedValue("v1;k=desktop-1;t=1;s=x");
  ipc.cloudNoteServerTime.mockReset().mockResolvedValue(undefined);
  fetchMock = vi.fn(async () => json(200, { ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  useUpdateRequired.setState({ required: false, dismissed: false });
});

afterEach(() => vi.unstubAllGlobals());

describe("isUpdateRequiredResponse", () => {
  it("is true only for a 426 whose error is app_update_required", async () => {
    expect(await isUpdateRequiredResponse(updateRequired())).toBe(true);
    expect(await isUpdateRequiredResponse(json(426, { error: "something_else" }))).toBe(false);
    expect(await isUpdateRequiredResponse(new Response("upgrade", { status: 426 }))).toBe(false);
    for (const status of [401, 403, 500, 200]) {
      expect(await isUpdateRequiredResponse(json(status, { error: "app_update_required" }))).toBe(false);
    }
  });

  it("leaves the response readable", async () => {
    const res = updateRequired();
    await isUpdateRequiredResponse(res);
    expect(((await res.json()) as { error: string }).error).toBe("app_update_required");
  });
});

describe("REST calls to Parley Cloud", () => {
  it("raises the flag on a 426 app_update_required, and keeps the session", async () => {
    fetchMock.mockResolvedValue(updateRequired());
    await expect(cloudFetch("/me/usage")).rejects.toThrow();
    expect(required()).toBe(true);
    expect(auth.state.setCloudAuth).not.toHaveBeenCalled();
  });

  it("raises it from /me too (the launch-time session check)", async () => {
    fetchMock.mockResolvedValue(updateRequired());
    await expect(fetchMe("tok")).rejects.toThrow();
    expect(required()).toBe(true);
  });

  it("raises it from an unsigned build as well", async () => {
    ipc.cloudSignature.mockResolvedValue(null);
    fetchMock.mockResolvedValue(updateRequired());
    await expect(cloudFetch("/me/usage")).rejects.toThrow();
    expect(required()).toBe(true);
  });

  it("does not raise it for 401, 403, 500 or another 426", async () => {
    for (const res of [
      json(401, { error: "unauthorized" }),
      json(403, { error: "app_signature_invalid" }),
      json(500, { error: "app_update_required" }),
      json(426, { error: "nope" }),
    ]) {
      fetchMock.mockReset().mockResolvedValue(res);
      await cloudFetch("/me/usage").catch(() => undefined);
    }
    expect(required()).toBe(false);
  });
});

describe("hosted chat", () => {
  const url = `${CLOUD_URL}/v1/ai/report/chat/completions`;
  const init = () => ({
    method: "POST",
    headers: { Authorization: "Bearer sess_abc123" },
    body: JSON.stringify({ model: "parley-smart", messages: [] }),
  });

  it("raises the flag on a 426 app_update_required", async () => {
    fetchMock.mockResolvedValue(updateRequired());
    const res = await hostedChatFetch(aiTask("filing"))(url, init());
    expect(res.status).toBe(426);
    expect(required()).toBe(true);
  });
});

describe("other hosts", () => {
  it("never raise the flag, whatever they answer", async () => {
    fetchMock.mockResolvedValue(updateRequired());
    await signedWebviewFetch("https://api.openai.com/v1/chat/completions", { method: "POST" });
    await fetchSigned(globalThis.fetch, `${CLOUD_URL}.evil.example/me`);
    expect(required()).toBe(false);
  });
});

describe("the flag", () => {
  it("is idempotent, and Later only hides the dialog", () => {
    markUpdateRequired("stt");
    markUpdateRequired("rest");
    dismissUpdateRequired();
    expect(useUpdateRequired.getState()).toEqual({ required: true, dismissed: true });
  });
});

describe("hasSigningKey", () => {
  it("follows the signing command's answer for a cloud URL", async () => {
    expect(await hasSigningKey()).toBe(true);
    expect(ipc.cloudSignature).toHaveBeenCalledWith({ method: "GET", url: `${CLOUD_URL}/me`, token: null });
    ipc.cloudSignature.mockResolvedValue(null);
    expect(await hasSigningKey()).toBe(false);
  });

  it("is false outside Tauri", async () => {
    env.tauri = false;
    expect(await hasSigningKey()).toBe(false);
  });
});
