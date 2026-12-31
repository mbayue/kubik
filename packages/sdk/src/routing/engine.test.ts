import { describe, expect, it } from "vitest";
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
});
