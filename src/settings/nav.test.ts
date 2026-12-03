import { describe, expect, it } from "vitest";
import { categoryFromHash, categoryFromId } from "./nav";

describe("Settings navigation", () => {
  it("accepts panel IDs in hashes and navigation events", () => {
    expect(categoryFromHash("#settings/evaluations")).toBe("evaluations");
    expect(categoryFromId("provider")).toBe("provider");
  });

  it("rejects the Context link and the retired Dictionary panel as destinations", () => {
    expect(categoryFromHash("#settings/dictionary")).toBeNull();
    expect(categoryFromHash("#settings/context")).toBeNull();
    expect(categoryFromId("context")).toBeNull();
  });
});
