// Neighbor tables: the frames in the layout a real repeater sends, and the paged walk against the
// simulated companion, with replies lost, late, and a table that changes during the walk.
import type { RadioRuntime } from "@atalaya/driver-core";
import { parseNeighboursCli, type NeighboursResult, type Operation } from "@atalaya/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMeshcoreFactory,
  SIM_ADMIN_PASSWORD,
  SimulatedCompanion,
  simulateNeighbourHeard,
} from "../src/edge";
import { Code, neighboursRequest, parseBinaryResponse, parseNeighbours, parseSent } from "../src/edge/frames";

/** A neighbors reply: total, count, then prefix, seconds since heard, SNR × 4 per row. */
function reply(total: number, rows: [string, number, number][]): Uint8Array {
  const size = rows[0] ? rows[0][0].length / 2 + 5 : 0;
  const out = Buffer.alloc(4 + rows.length * size);
  out.writeUInt16LE(total, 0);
  out.writeUInt16LE(rows.length, 2);
  rows.forEach(([prefix, secs, snr4], i) => {
    const at = 4 + i * size;
    Buffer.from(prefix, "hex").copy(out, at);
    out.writeUInt32LE(secs, at + prefix.length / 2);
    out.writeInt8(snr4, at + prefix.length / 2 + 4);
  });
  return new Uint8Array(out);
}

describe("neighbor frames", () => {
  // A first page as firmware 1.17.1 sends it, four rows of 22. The keys are made up.
  const firstPage = reply(22, [
    ["a1b2c3d4", 3277, 44],
    ["b1000002", 6077, -7],
    ["b1000003", 8432, -33],
    ["b1000004", 8752, -11],
  ]);

  it("reads a page: the total, and each row's prefix, age and SNR in dB", () => {
    expect(parseNeighbours(firstPage, 4)).toEqual({
      total: 22,
      rows: [
        { prefix: "a1b2c3d4", heardSecsAgo: 3277, snr: 11 },
        { prefix: "b1000002", heardSecsAgo: 6077, snr: -1.75 },
        { prefix: "b1000003", heardSecsAgo: 8432, snr: -8.25 },
        { prefix: "b1000004", heardSecsAgo: 8752, snr: -2.75 },
      ],
    });
  });

  it("reads longer prefixes, and an empty page", () => {
    const six = reply(22, [["a1b2c3d40001", 3358, 44]]);
    expect(parseNeighbours(six, 6)?.rows).toEqual([{ prefix: "a1b2c3d40001", heardSecsAgo: 3358, snr: 11 }]);
    expect(parseNeighbours(reply(0, []), 4)).toEqual({ total: 0, rows: [] });
  });

  it("refuses a page shorter than its count says", () => {
    expect(parseNeighbours(firstPage.subarray(0, firstPage.length - 1), 4)).toBeNull();
    expect(parseNeighbours(new Uint8Array([1, 0]), 4)).toBeNull();
  });

  it("builds the request as the firmware reads it", () => {
    expect(Array.from(neighboursRequest(8, 0x0110, 4, 0xdeadbeef))).toEqual([
      0x06, 0, 8, 0x10, 0x01, 0, 4, 0xef, 0xbe, 0xad, 0xde,
    ]);
  });

  it("matches a binary response to its send by tag", () => {
    const sent = new Uint8Array([Code.Sent, 0, 0x78, 0x56, 0x34, 0x12, 0xb8, 0x0b, 0, 0]);
    expect(parseSent(sent)).toEqual({ tag: 0x12345678, estTimeoutMs: 3000 });
    const push = new Uint8Array([Code.PushBinaryResponse, 0, 0x78, 0x56, 0x34, 0x12, ...firstPage]);
    const r = parseBinaryResponse(push);
    expect(r?.tag).toBe(0x12345678);
    expect(parseNeighbours(r!.data, 4)?.total).toBe(22);
  });

  it("reads the CLI reply, which holds only what fits in one packet", () => {
    // A CLI reply: 8 of 22 neighbors. The keys are made up.
    const text =
      "A1B2C3D4:3375:44\nB1000002:6175:-7\nB1000003:8530:-33\nB1000004:8850:-11\n" +
      "B1000005:20654:-13\nB1000006:21190:11\nB1000007:32504:48\nB1000008:36637:46";
    const rows = parseNeighboursCli(text);
    expect(rows).toHaveLength(8);
    expect(rows[0]).toEqual({ prefix: "a1b2c3d4", heardSecsAgo: 3375, snr: 11 });
    expect(rows[2]).toEqual({ prefix: "b1000003", heardSecsAgo: 8530, snr: -8.25 });
    expect(parseNeighboursCli("-none-")).toEqual([]);
  });
});

// ---- the walk ----------------------------------------------------------------------------

let n = 0;
const open: RadioRuntime[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.disconnect();
});

/** A radio with three simulated repeaters, enrolled on the first (Hilltop: 18 neighbors). */
async function enrolled(timing: ConstructorParameters<typeof SimulatedCompanion>[1] = {}) {
  const requests: number[] = [];
  const f = createMeshcoreFactory({
    createConnection: (t) => {
      if (t.kind !== "simulated") throw new Error("simulated only");
      return new SimulatedCompanion(t, {
        ...timing,
        onNeighbours: (key, offset) => {
          requests.push(offset);
          timing.onNeighbours?.(key, offset);
        },
      });
    },
    selfInfoTimeoutMs: 1000,
    minReplyMs: 800,
    maxReplyMs: 1500,
    pageRetryDelayMs: 200,
  });
  const transport = { kind: "simulated" as const, seed: `nb-${process.pid}-${++n}`, repeaters: 3 };
  const rt = f.create(transport);
  open.push(rt);
  await rt.connect(AbortSignal.timeout(5000));
  const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
  await rt.execute(node!.publicKey, { kind: "enrol" }, AbortSignal.timeout(15_000), {
    secret: SIM_ADMIN_PASSWORD,
  });
  const walk = (op: Partial<Extract<Operation, { kind: "neighbours" }>> = {}) =>
    rt.execute(
      node!.publicKey,
      { kind: "neighbours", ...op },
      AbortSignal.timeout(30_000),
    ) as Promise<NeighboursResult>;
  return { rt, node: node!, transport, requests, walk };
}

describe("reading a neighbor table", () => {
  it("reads every page and merges them", async () => {
    const { walk, requests } = await enrolled();
    const r = await walk({ pageSize: 8 });
    expect(r).toMatchObject({ total: 18, offset: 0, complete: true, pages: 3, source: "binary" });
    expect(new Set(r.rows.map((x) => x.prefix)).size).toBe(18);
    expect(requests).toEqual([0, 8, 16]);
    // Newest first, as the repeater sorts them.
    const ages = r.rows.map((x) => x.heardSecsAgo);
    expect([...ages].sort((a, b) => a - b)).toEqual(ages);
  });

  it("advances by the rows a page holds, not by the count asked for", async () => {
    const { walk, requests } = await enrolled();
    // The repeater fits 14 rows of 4-byte prefixes in a packet; 20 were asked for.
    const r = await walk({ pageSize: 20 });
    expect(r).toMatchObject({ total: 18, complete: true, pages: 2 });
    expect(requests).toEqual([0, 14]);
  });

  it("asks again for a page whose reply was lost", async () => {
    const { walk, requests } = await enrolled({ lose: ["neighbours", "neighbours"] });
    const r = await walk({ pageSize: 8 });
    expect(r).toMatchObject({ total: 18, complete: true });
    expect(r.rows).toHaveLength(18);
    expect(requests).toEqual([0, 0, 0, 8, 16]);
  }, 20_000);

  it("takes a late reply to an earlier try", async () => {
    // The first reply arrives after its wait (1.5 s at most here) and the pause before asking
    // again (200 ms): while the second try waits, which takes it.
    // The second try's own reply is lost, so only the late one can answer the page.
    const lose = ["neighbours-late"];
    let firsts = 0;
    const { walk, requests } = await enrolled({
      lose,
      lateMs: 1900,
      onNeighbours: (_, offset) => {
        if (offset === 0 && ++firsts === 2) lose.push("neighbours");
      },
    });
    const r = await walk({ pageSize: 8 });
    expect(r).toMatchObject({ total: 18, complete: true });
    expect(r.rows).toHaveLength(18);
    expect(requests).toEqual([0, 0, 8, 16]);
  }, 20_000);

  it("returns the pages it read when a later page never answers", async () => {
    const lose: string[] = [];
    const { walk } = await enrolled({
      lose,
      onNeighbours: (_, offset) => {
        if (offset > 0) lose.push("neighbours");
      },
    });
    const r = await walk({ pageSize: 8 });
    expect(r).toMatchObject({ total: 18, offset: 0, complete: false, stoppedCode: "timeout", pages: 1 });
    expect(r.rows).toHaveLength(8);
  }, 30_000);

  it("returns the pages it read when the command runs out of time part-way", async () => {
    const stop = new AbortController();
    const lose: string[] = [];
    const { rt, node } = await enrolled({
      lose,
      onNeighbours: (_, offset) => {
        if (offset === 8) {
          lose.push("neighbours");
          setTimeout(() => stop.abort(new Error("time")), 100);
        }
      },
    });
    const r = (await rt.execute(
      node.publicKey,
      { kind: "neighbours", pageSize: 8 },
      stop.signal,
    )) as NeighboursResult;
    expect(r).toMatchObject({ complete: false, stoppedCode: "timeout", pages: 1 });
    expect(r.rows).toHaveLength(8);
  });

  it("fails the step when not even the first page answers", async () => {
    const lose = Array.from({ length: 8 }, () => "neighbours");
    const { walk } = await enrolled({ lose });
    await expect(walk({ pageSize: 8 })).rejects.toMatchObject({ code: "timeout" });
  }, 30_000);

  it("resumes from an offset", async () => {
    const { walk, requests } = await enrolled();
    const r = await walk({ pageSize: 8, offset: 8 });
    expect(r).toMatchObject({ total: 18, offset: 8, complete: true });
    expect(r.rows).toHaveLength(10);
    expect(requests).toEqual([8, 16]);
  });

  it("reads again from the start when a neighbor is heard during the walk", async () => {
    let heard = false;
    const ctx: { transport?: { kind: "simulated"; seed: string; repeaters: number }; key?: string } = {};
    const { walk, transport, node, requests } = await enrolled({
      onNeighbours: (_, offset) => {
        if (offset === 8 && !heard && ctx.transport && ctx.key) {
          heard = true;
          simulateNeighbourHeard(ctx.transport, ctx.key);
        }
      },
    });
    ctx.transport = transport;
    ctx.key = node.publicKey;
    const r = await walk({ pageSize: 8 });
    expect(r).toMatchObject({ total: 19, complete: true });
    expect(r.rows).toHaveLength(19);
    expect(requests.slice(0, 3)).toEqual([0, 8, 16]);
    expect(requests[3]).toBe(0);
  });

  it("answers the CLI with only what fits in one reply", async () => {
    const { rt, node, walk } = await enrolled();
    const text = (await rt.execute(
      node.publicKey,
      { kind: "cli", command: "neighbors" },
      AbortSignal.timeout(10_000),
    )) as string;
    const cli = parseNeighboursCli(text);
    const all = new Set((await walk()).rows.map((x) => x.prefix));
    expect(cli.length).toBeGreaterThan(0);
    expect(cli.length).toBeLessThan(18);
    for (const row of cli) expect(all.has(row.prefix)).toBe(true);
  });
});
