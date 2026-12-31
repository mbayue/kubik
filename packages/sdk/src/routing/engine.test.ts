import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG } from "../providers/catalog.js";
import { DEFAULT_ROUTING_CHAIN } from "./engine.js";

describe("DEFAULT_ROUTING_CHAIN", () => {
  it("keeps the exact default chain order with docker last", () => {
    expect(DEFAULT_ROUTING_CHAIN).toEqual([
      "daytona",
      "blaxel",
      "instabox",
      "boxd",
      "luxor",
      "modal",
      "vercel",
      "sprites",
      "archil",
      "boat",
      "smolmachines",
      "docker",
    ]);
  });

  it("is derived from PROVIDER_CATALOG with docker moved last", () => {
    expect(DEFAULT_ROUTING_CHAIN).toEqual([
      ...PROVIDER_CATALOG.filter((p) => p.id !== "docker").map((p) => p.id),
      "docker",
    ]);
  });
});
