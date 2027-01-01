// @vitest-environment node
import { describe, expect, it } from "vitest";
import { extractDocumentedRoutingChain } from "./readmeRoutingChain";

const README_ROW =
  "| `KUBIK_ROUTING_CHAIN` | Catalog order | Comma-separated Standalone Provider failover order (`daytona,blaxel,instabox`). |";

describe("extractDocumentedRoutingChain", () => {
  it("extracts the backticked failover order from the KUBIK_ROUTING_CHAIN row", () => {
    expect(
      extractDocumentedRoutingChain(["# CLI", "", README_ROW, ""].join("\n")),
    ).toBe("daytona,blaxel,instabox");
  });

  it("returns null when the row is missing, so the caller fails explicitly", () => {
    expect(
      extractDocumentedRoutingChain("# CLI\n\nNo chain here.\n"),
    ).toBeNull();
  });

  it("returns null when the row has no backticked failover order", () => {
    expect(
      extractDocumentedRoutingChain(
        "| `KUBIK_ROUTING_CHAIN` | Catalog order | Failover order. |",
      ),
    ).toBeNull();
  });

  it("returns a different value when a Provider was appended, so equality fails", () => {
    const appended = README_ROW.replace(
      "(`daytona,blaxel,instabox`)",
      "(`daytona,blaxel,instabox,extra`)",
    );
    expect(
      extractDocumentedRoutingChain(["# CLI", "", appended, ""].join("\n")),
    ).toBe("daytona,blaxel,instabox,extra");
  });
});
