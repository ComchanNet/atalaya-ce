import dns from "node:dns";
import { afterEach, expect, it, vi } from "vitest";
import { meshcoreFactory } from "../src/edge";

afterEach(() => vi.restoreAllMocks());

it("says why a radio's name cannot be connected to, also when it has several addresses", async () => {
  vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _options: unknown, done: unknown) =>
    (done as (err: null, addresses: dns.LookupAddress[]) => void)(null, [
      { address: "127.0.0.2", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ])) as typeof dns.lookup);
  // Nothing listens on the port for "discard".
  await expect(
    meshcoreFactory.probe({ kind: "tcp", host: "radio.test", port: 9 }, AbortSignal.timeout(5_000)),
  ).rejects.toThrow("connect ECONNREFUSED 127.0.0.2:9; connect ECONNREFUSED 127.0.0.1:9");
});
