import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import { getProviderCode, PROVIDER_CODES } from "./providerCodes";

describe("providerCodes", () => {
  it("gives every catalog Provider its own code", () => {
    const ids = [...PROVIDER_CATALOG_BY_ID.keys()];
    expect(Object.keys(PROVIDER_CODES).sort()).toEqual([...ids].sort());
    const codes = Object.values(PROVIDER_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("falls back to a question mark before a Provider is picked", () => {
    expect(getProviderCode(null)).toBe("?");
  });
});
