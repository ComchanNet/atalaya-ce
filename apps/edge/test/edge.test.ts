import { describe, expect, it } from "vitest";
import { backoffDelay } from "../src/backoff";
import { gatewayUrl, loadConfig } from "../src/config";

describe("edge config", () => {
  it("builds a wss gateway URL from the server URL", () => {
    expect(gatewayUrl("https://atalaya.example.com/some/path?x=1", false)).toBe(
      "wss://atalaya.example.com/api/edge/v1/ws",
    );
  });

  it("refuses plain text unless allowed", () => {
    expect(() => gatewayUrl("http://localhost:3000", false)).toThrow(/https/);
    expect(gatewayUrl("http://localhost:3000", true)).toBe("ws://localhost:3000/api/edge/v1/ws");
  });

  it("validates the API key shape without echoing it", () => {
    let message = "";
    try {
      loadConfig({ ATALAYA_API_KEY: "secret-value", ATALAYA_URL: "https://a.example" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/ATALAYA_API_KEY/);
    expect(message).not.toContain("secret-value");
    expect(
      loadConfig({ ATALAYA_API_KEY: `atl_edge_0123abcd_${"k".repeat(43)}`, ATALAYA_URL: "https://a.example" })
        .ATALAYA_DATA_DIR,
    ).toBe("/data");
  });
});

describe("backoff", () => {
  it("grows exponentially with jitter and caps at 60s", () => {
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(0, () => 1)).toBe(1000);
    expect(backoffDelay(3, () => 1)).toBe(8000);
    expect(backoffDelay(20, () => 1)).toBe(60_000);
  });
});
