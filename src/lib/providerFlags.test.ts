import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import { getProviderFlag, PROVIDER_FLAGS } from "./providerFlags";

describe("providerFlags", () => {
  it("gives every catalog Provider its own flag", () => {
    const ids = [...PROVIDER_CATALOG_BY_ID.keys()];
    expect(Object.keys(PROVIDER_FLAGS).sort()).toEqual([...ids].sort());
    const designs = ids.map((id) => {
      const flag = getProviderFlag(id);
      expect(flag.ink || flag.red, id).toBeTruthy();
      return JSON.stringify(flag);
    });
    expect(new Set(designs).size).toBe(designs.length);
  });

  it("falls back to a plain flag before a Provider is picked", () => {
    expect(getProviderFlag(null)).toEqual({});
  });
});
