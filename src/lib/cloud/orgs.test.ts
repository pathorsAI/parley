import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client")>()),
  cloudFetch: vi.fn(),
}));

import { CloudError, cloudFetch as realCloudFetch } from "./client";
import { listMyInvitations } from "./orgs";

const cloudFetch = vi.mocked(realCloudFetch);

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** Make the next cloud call fail the way `cloudFetch` does on a non-2xx. */
const refuse = (error: CloudError) => {
  cloudFetch.mockRejectedValue(error);
};

// Braces matter: a function returned from beforeEach is run as its teardown,
// and mockReset returns the mock.
beforeEach(() => {
  cloudFetch.mockReset();
});

describe("listMyInvitations", () => {
  it("keeps the invitations that can still be accepted", async () => {
    cloudFetch.mockResolvedValue(
      json([
        { id: "i-live", organizationId: "o-1", status: "pending", expiresAt: "2999-01-01T00:00:00Z" },
        { id: "i-expired", organizationId: "o-2", status: "pending", expiresAt: "2020-01-01T00:00:00Z" },
      ]),
    );
    expect((await listMyInvitations()).map((i) => i.id)).toEqual(["i-live"]);
  });

  it("answers none for an account whose email is not verified", async () => {
    refuse(
      new CloudError(
        "Email verification required to view or list invitations for the session email",
        "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION",
        403,
      ),
    );
    expect(await listMyInvitations()).toEqual([]);
  });

  it("still throws any other refusal", async () => {
    refuse(new CloudError("no", "FORBIDDEN", 403));
    await expect(listMyInvitations()).rejects.toThrow("no");
  });
});
