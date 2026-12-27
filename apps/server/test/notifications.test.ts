// Notifications against real Postgres and Redis: conditions announced once when they start and
// once when they end, the grace period for edges and radios, battery hysteresis, the sweep for
// repeaters that stop answering against each user's own threshold, and push delivery to devices.
import { inbox, markSeen } from "@/server/notifications/inbox";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  auditEvents,
  createDatabase,
  edges,
  grants,
  notifications,
  pushDevices,
  radios,
  repeaters,
  telemetrySamples,
  userAlertStates,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import type { PushResult, PushSender } from "@atalaya/push";
import { and, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fanOut, pruneNotifications, releasePush, sendDigest } from "@/server/jobs/notifications";
import { pendingMail } from "@/server/jobs/mail";
import { EMAIL_LIMIT, PUSH_LIMIT, quietState, setMute, setQuietHours } from "@/server/notifications/noise";
import { MAX_FAILURES, pendingPush, sendPush, type PushJob } from "@/server/jobs/push";
import { deviceLabel, registerDevice, removeDeviceByToken } from "@/server/notifications/devices";
import {
  batteryReading,
  checkEdge,
  checkRadio,
  clear,
  edgeConnected,
  forgetUnreachable,
  raise,
  repeaterReplied,
  sweepUnreachable,
} from "@/server/notifications/alerts";
import { rememberBrowser } from "@/server/browser";
import { clockTime, duration, renderEvent } from "@/server/notifications/catalogue";
import { setPreference, setUnreachableHours } from "@/server/notifications/preferences";
import { notificationsQueue, pendingNotifications, pendingReleases } from "@/server/notifications/queue";
import { unsubscribeKeyFrom } from "@/server/notifications/unsubscribe";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;

const HOUR = 3_600_000;
const ids = { owner: "", friend: "", quiet: "" };
let edgeId: string;
let radioId: string;
let repId: string;

const deps = () => ({ db, redis });
const notifyDeps = () => ({
  db,
  redis,
  logger: pino({ level: "silent" }),
  publicUrl: "https://atalaya.test",
  unsubscribeKey: unsubscribeKeyFrom("k".repeat(32)),
});
const pending = () => pendingNotifications(redis);

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startTestDatabase(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
  ]);
  await runMigrations(
    pg.getConnectionUri(),
    fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
  );
  db = createDatabase({ url: pg.getConnectionUri(), max: 5 });
  redis = new Redis(`redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
  for (const k of Object.keys(ids) as (keyof typeof ids)[]) {
    ids[k] = randomUUID();
    await db.insert(users).values({
      id: ids[k],
      name: k[0]!.toUpperCase() + k.slice(1),
      email: `${k}@example.com`,
      username: k,
      timeZone: k === "owner" ? "America/Chicago" : null,
    });
  }
  const [edge] = await db
    .insert(edges)
    .values({ ownerId: ids.owner, name: "Site edge", keyPrefix: "p", keyHash: "h", status: "online" })
    .returning();
  edgeId = edge!.id;
  const [radio] = await db
    .insert(radios)
    .values({
      edgeId,
      ownerId: ids.owner,
      name: "Base radio",
      technology: "meshcore",
      transport: "simulated",
      transportConfig: { kind: "simulated", seed: "n" },
      status: "active",
      linkStatus: "connected",
    })
    .returning();
  radioId = radio!.id;
  const [rep] = await db
    .insert(repeaters)
    .values({
      ownerId: ids.owner,
      radioId,
      technology: "meshcore",
      publicKey: "ab".repeat(32),
      name: "Hilltop",
      status: "ready",
    })
    .returning();
  repId = rep!.id;
  for (const u of [ids.friend, ids.quiet])
    await db.insert(grants).values({
      userId: u,
      resourceType: "repeater",
      resourceId: repId,
      role: "viewer",
      grantedBy: ids.owner,
    });
});

afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

beforeEach(async () => {
  await notificationsQueue(redis).obliterate({ force: true });
});

describe("conditions", () => {
  const resource = { type: "edge" as const, id: "e-1" };
  const details = { edgeName: "Site edge", since: new Date().toISOString() };

  it("announces a condition once, however often it is raised, and its end once", async () => {
    const raised = await Promise.all(
      [1, 2, 3].map(() => raise(deps(), { event: "edge.offline", resource, details })),
    );
    expect(raised.filter(Boolean)).toHaveLength(1);
    const cleared = await Promise.all(
      [1, 2].map(() => clear(deps(), { event: "edge.offline", resource, details: () => details })),
    );
    expect(cleared.filter(Boolean)).toHaveLength(1);
    const jobs = await pending();
    expect(jobs).toHaveLength(2);
    const [start, end] = [jobs.find((j) => !j.recovers)!, jobs.find((j) => j.recovers)!];
    expect(end.recovers).toBe(start.dedupKey);
    expect(end.dedupKey).toBe(`${start.dedupKey}:cleared`);
  });
});

describe("edges and radios", () => {
  it("announces an edge still offline after the grace period, not one that came back", async () => {
    const since = Date.now() - 6 * 60_000;
    await db
      .update(edges)
      .set({ status: "offline", lastSeenAt: new Date(since) })
      .where(eq(edges.id, edgeId));
    // A later disconnect has its own check.
    await checkEdge(deps(), edgeId, since - 60_000);
    expect(await pending()).toHaveLength(0);
    await checkEdge(deps(), edgeId, since);
    expect((await pending()).map((j) => j.event)).toEqual(["edge.offline"]);

    await db.update(edges).set({ status: "online" }).where(eq(edges.id, edgeId));
    await checkEdge(deps(), edgeId, since);
    await edgeConnected(deps(), edgeId);
    const jobs = await pending();
    expect(jobs.filter((j) => j.recovers)).toHaveLength(1);
  });

  it("announces a radio down on an online edge, and says nothing while the edge is offline", async () => {
    const since = Date.now() - 6 * 60_000;
    await db
      .update(radios)
      .set({ linkStatus: "error", linkChangedAt: new Date(since), lastConnectedAt: new Date(since - HOUR) })
      .where(eq(radios.id, radioId));
    await db.update(edges).set({ status: "offline" }).where(eq(edges.id, edgeId));
    await checkRadio(deps(), radioId, since);
    expect(await pending()).toHaveLength(0);

    await db.update(edges).set({ status: "online" }).where(eq(edges.id, edgeId));
    await checkRadio(deps(), radioId, since);
    const [job] = await pending();
    expect(job).toMatchObject({ event: "radio.disconnected", resource: { type: "radio", id: radioId } });
    await db.update(radios).set({ linkStatus: "connected" }).where(eq(radios.id, radioId));
  });
});

describe("battery", () => {
  it("is low at 20% or less, and recovered only at 25% or more", async () => {
    const rep = { id: repId, name: "Hilltop" };
    await batteryReading(deps(), rep, 15, 20);
    await batteryReading(deps(), rep, 18, 20);
    await batteryReading(deps(), rep, 22, 20);
    expect((await pending()).map((j) => !!j.recovers)).toEqual([false]);
    await batteryReading(deps(), rep, 30, 20);
    const jobs = await pending();
    expect(jobs.map((j) => !!j.recovers).sort()).toEqual([false, true]);
    expect(jobs.find((j) => j.recovers)?.details).toMatchObject({ percent: 30 });
  });
});

describe("repeaters that stop answering", () => {
  const lastReply = Date.now() - 5 * HOUR;

  beforeAll(async () => {
    await db
      .update(repeaters)
      .set({ lastReplyAt: new Date(lastReply) })
      .where(eq(repeaters.id, repId));
    await setPreference(db, ids.owner, "repeater.unreachable", "email", true);
    await setUnreachableHours(db, ids.owner, 4);
    await setPreference(db, ids.friend, "repeater.unreachable", "email", true); // default: 12 hours
    // ids.quiet has the alert off.
  });

  it("needs a request since the last answer that reached the radio and got none", async () => {
    expect(await sweepUnreachable(deps())).toBe(0);
    await db.insert(telemetrySamples).values({
      repeaterId: repId,
      collectedAt: new Date(lastReply + HOUR),
      outcome: "edge_offline",
    });
    expect(await sweepUnreachable(deps())).toBe(0);
  });

  it("tells each user once their own threshold has passed", async () => {
    await db
      .insert(telemetrySamples)
      .values({ repeaterId: repId, collectedAt: new Date(lastReply + 2 * HOUR), outcome: "timeout" });
    // Two sweeps at once tell the owner (4 hours) once; the friend (12 hours) not yet.
    const told = await Promise.all([sweepUnreachable(deps()), sweepUnreachable(deps())]);
    expect(told[0]! + told[1]!).toBe(1);
    expect(await sweepUnreachable(deps())).toBe(0);
    const later = new Date(Date.now() + 8 * HOUR);
    expect(await sweepUnreachable(deps(), later)).toBe(1);

    const jobs = await pending();
    expect(jobs.map((j) => j.userIds)).toEqual(expect.arrayContaining([[ids.owner], [ids.friend]]));
    expect(new Set(jobs.map((j) => j.dedupKey)).size).toBe(1);
    // Both are sent, worded in each reader's time zone.
    for (const j of jobs) await fanOut(notifyDeps(), j);
    const rows = await db.select().from(notifications).where(eq(notifications.dedupKey, jobs[0]!.dedupKey));
    expect(rows.map((r) => r.userId).sort()).toEqual([ids.owner, ids.friend].sort());
    const owner = rows.find((r) => r.userId === ids.owner)!;
    expect(owner.title).toBe("Hilltop is not answering");
    expect(owner.body).toContain(clockTime(new Date(lastReply).toISOString(), "America/Chicago"));
  });

  it("follows the browser's time zone and locale for someone who picked neither", async () => {
    const at = "2026-12-20T19:50:00Z";
    let n = 0;
    const bodyFor = async (userId: string) => {
      const dedupKey = `browser-zone-${++n}`;
      await fanOut(notifyDeps(), {
        event: "repeater.unreachable",
        details: { repeaterName: "Hilltop", since: at },
        resource: { type: "repeater", id: repId },
        userIds: [userId],
        dedupKey,
      });
      const [row] = await db.select().from(notifications).where(eq(notifications.dedupKey, dedupKey));
      await db.delete(notifications).where(eq(notifications.dedupKey, dedupKey));
      return row!.body;
    };
    // Before a browser has said, UTC.
    expect(await bodyFor(ids.friend)).toContain("20 Dec, 19:50 UTC");
    await rememberBrowser(db, ids.friend, { timeZone: "America/New_York", locale: "en-US" });
    expect(await bodyFor(ids.friend)).toContain(clockTime(at, "America/New_York", "en-US"));
    // A browser that says nothing changes nothing.
    await rememberBrowser(db, ids.friend, { timeZone: null, locale: null });
    await rememberBrowser(db, ids.friend, { timeZone: "Asia/Kolkata", locale: null });
    expect(await bodyFor(ids.friend)).toContain(clockTime(at, "Asia/Kolkata", "en-US"));
    // What the owner picked wins over their browser.
    await rememberBrowser(db, ids.owner, { timeZone: "Asia/Kolkata", locale: null });
    expect(await bodyFor(ids.owner)).toContain(clockTime(at, "America/Chicago"));
  });

  it("does not count a repeater whose edge is offline now", async () => {
    await db.delete(userAlertStates);
    await db.update(edges).set({ status: "offline" }).where(eq(edges.id, edgeId));
    expect(await sweepUnreachable(deps(), new Date(Date.now() + 8 * HOUR))).toBe(0);
    await db.update(edges).set({ status: "online" }).where(eq(edges.id, edgeId));
    // Put back the states the previous test left.
    expect(await sweepUnreachable(deps(), new Date(Date.now() + 8 * HOUR))).toBe(2);
    await notificationsQueue(redis).obliterate({ force: true });
  });

  it("tells the people who heard it stopped that it answers again, and no one else", async () => {
    await repeaterReplied(deps(), repId);
    const [job] = await pending();
    expect(job?.recovers).toBeTruthy();
    await fanOut(notifyDeps(), job!);
    const rows = await db.select().from(notifications).where(eq(notifications.dedupKey, job!.dedupKey));
    expect(rows.map((r) => r.userId).sort()).toEqual([ids.owner, ids.friend].sort());
    expect(rows[0]!.title).toBe("Hilltop is answering again");
    expect(await db.select().from(userAlertStates)).toHaveLength(0);
    const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, repId));
    expect(rep!.lastReplyAt!.getTime()).toBeGreaterThan(lastReply);
    // A second answer has nothing to clear.
    await notificationsQueue(redis).obliterate({ force: true });
    await repeaterReplied(deps(), repId);
    expect(await pending()).toHaveLength(0);
  });

  it("forgets an open alert when the user turns it off, so no recovery follows", async () => {
    await db.insert(userAlertStates).values({
      userId: ids.friend,
      resourceType: "repeater",
      resourceId: repId,
      condition: "repeater.unreachable",
      startedAt: new Date(),
    });
    await forgetUnreachable(db, ids.friend);
    expect(await db.select().from(userAlertStates)).toHaveLength(0);
  });
});

describe("wording", () => {
  const ctx = (phase: "raised" | "cleared" = "raised") => ({
    resource: { type: "repeater" as const, id: "r1" },
    phase,
    timeZone: "Asia/Kolkata",
    now: new Date("2026-12-20T12:00:00Z"),
  });

  it("writes times in the reader's zone and lengths in words", () => {
    expect(clockTime("2026-12-20T00:00:00Z", "Asia/Kolkata")).toBe("20 Dec, 05:30 GMT+5:30");
    expect(duration(45 * 60_000)).toBe("45 minutes");
    expect(duration(14 * HOUR)).toBe("14 hours");
    expect(duration(80 * HOUR)).toBe("3 days");
  });

  it("names the settings that changed, without their values", () => {
    const r = renderEvent(
      "repeater.config_changed",
      {
        repeaterName: "Hilltop",
        changedBy: "Sam",
        fields: ["Name", "Frequency", "TX power", "Advert"],
        status: "partial",
      },
      ctx(),
    );
    expect(r.body).toBe("Sam changed Name, Frequency and 2 more on Hilltop: partly applied.");
    expect(r.link).toBe("/repeaters/r1?tab=settings");
    const two = renderEvent(
      "repeater.apply_failed",
      { repeaterName: "Hilltop", fields: ["Name", "Frequency"], status: "failed" },
      ctx(),
    );
    expect(two.body).toBe("Your change to Name and Frequency on Hilltop was not applied.");
  });

  it("words the end of a condition with how long it lasted", () => {
    const r = renderEvent(
      "repeater.unreachable",
      { repeaterName: "Hilltop", since: "2026-12-19T22:00:00Z" },
      ctx("cleared"),
    );
    expect(r.body).toBe("Hilltop answered again after 14 hours without a reply.");
  });
});

describe("push", () => {
  const request = { ip: null, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36" };
  const token = (name: string) => `${name}-${"t".repeat(40)}`;
  const message = { title: "T", body: "B", link: "/", tag: "x", urgency: "normal" as const };

  /** A sender whose answer per token is set by the test. */
  function fakeSender(answers: Record<string, Partial<PushResult>>) {
    const sent: string[][] = [];
    const sender: PushSender = {
      kind: "firebase",
      async send(tokens) {
        sent.push(tokens);
        return tokens.map((t) => ({ token: t, ok: true, ...answers[t] }));
      },
    };
    return { sender, sent };
  }

  beforeEach(async () => {
    await db.delete(pushDevices);
  });

  it("names a device after its browser and system", () => {
    expect(deviceLabel(request.userAgent)).toBe("Chrome on Linux");
    expect(
      deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1"),
    ).toBe("Safari on iOS");
    expect(deviceLabel(null)).toBe("Browser on another system");
  });

  it("queues one push per notification, urgent for a problem, and none without push set up", async () => {
    await setPreference(db, ids.owner, "edge.offline", "push", true);
    const job = {
      event: "edge.offline" as const,
      details: { edgeName: "Site edge", since: new Date().toISOString() },
      resource: { type: "edge" as const, id: edgeId },
      dedupKey: `edge.offline:push:${randomUUID()}`,
    };
    expect(await fanOut({ ...notifyDeps(), pushEnabled: false }, job)).toBe(0);
    expect(await fanOut({ ...notifyDeps(), pushEnabled: true }, job)).toBe(1);
    await fanOut({ ...notifyDeps(), pushEnabled: true }, job);
    const [row] = await db.select().from(notifications).where(eq(notifications.dedupKey, job.dedupKey));
    expect(row).toMatchObject({ emailStatus: "none", pushStatus: "queued" });
    const pushes = (await pendingPush(redis)).filter((p) => p.notificationId === row!.id);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.message).toMatchObject({
      title: "Site edge is offline",
      link: `/edges/${edgeId}`,
      tag: `edge.offline:edge:${edgeId}`,
      urgency: "high",
    });
    await setPreference(db, ids.owner, "edge.offline", "push", false);
  });

  it("retries only the devices not yet reached, forgets dead tokens and counts failures", async () => {
    for (const n of ["good", "flaky", "gone"]) await registerDevice(db, ids.friend, token(n), request);
    const { sender, sent } = fakeSender({
      [token("flaky")]: { ok: false, error: "messaging/internal-error" },
      [token("gone")]: { ok: false, dead: true },
    });
    const job: PushJob = { userId: ids.friend, message };

    const first = await sendPush({ db, sender }, job, false);
    expect(first.status).toBeUndefined();
    expect(first.done).toHaveLength(1);
    const left = await db.select().from(pushDevices).where(eq(pushDevices.userId, ids.friend));
    expect(left.map((d) => d.token).sort()).toEqual([token("flaky"), token("good")]);
    expect(left.find((d) => d.token === token("flaky"))!.failures).toBe(0);

    const last = await sendPush({ db, sender }, { ...job, done: first.done }, true);
    expect(sent[1]).toEqual([token("flaky")]);
    expect(last.status).toBe("sent");
    const [flaky] = await db
      .select()
      .from(pushDevices)
      .where(eq(pushDevices.token, token("flaky")));
    expect(flaky).toMatchObject({ failures: 1, disabledAt: null });
    expect(flaky!.lastError).toContain("internal-error");
  });

  it("stops sending to a device that fails five notifications in a row", async () => {
    await registerDevice(db, ids.friend, token("broken"), request);
    const { sender, sent } = fakeSender({ [token("broken")]: { ok: false, error: "x" } });
    for (let i = 0; i < MAX_FAILURES; i++)
      expect((await sendPush({ db, sender }, { userId: ids.friend, message }, true)).status).toBe("failed");
    const [d] = await db
      .select()
      .from(pushDevices)
      .where(eq(pushDevices.token, token("broken")));
    expect(d!.disabledAt).not.toBeNull();
    expect((await sendPush({ db, sender }, { userId: ids.friend, message }, true)).status).toBe("skipped");
    expect(sent).toHaveLength(MAX_FAILURES);
  });

  it("gives up on a request Firebase refuses as a whole without blaming the devices", async () => {
    await registerDevice(db, ids.friend, token("fine"), request);
    const sender: PushSender = {
      kind: "firebase",
      send: async () => {
        throw new Error("app/invalid-credential");
      },
    };
    await expect(sendPush({ db, sender }, { userId: ids.friend, message }, false)).rejects.toThrow();
    const last = await sendPush({ db, sender }, { userId: ids.friend, message }, true);
    expect(last).toMatchObject({ status: "failed", error: "app/invalid-credential" });
    const [d] = await db
      .select()
      .from(pushDevices)
      .where(eq(pushDevices.token, token("fine")));
    expect(d).toMatchObject({ failures: 0, disabledAt: null });
  });

  it("moves a browser to whoever turns push on in it, and signing out removes it", async () => {
    const t = token("shared");
    const a = await registerDevice(db, ids.friend, t, request);
    expect(a.added).toBe(true);
    expect((await registerDevice(db, ids.friend, t, request)).added).toBe(false);
    const b = await registerDevice(db, ids.quiet, t, request);
    expect(b).toEqual({ id: a.id, added: true });
    const [d] = await db.select().from(pushDevices).where(eq(pushDevices.token, t));
    expect(d!.userId).toBe(ids.quiet);

    await removeDeviceByToken(db, ids.friend, t, request);
    expect(await db.select().from(pushDevices).where(eq(pushDevices.token, t))).toHaveLength(0);
    const audit = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "push_device.removed"), eq(auditEvents.resourceId, ids.quiet)));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(t);
  });
});

describe("the bell", () => {
  const send = async (event: "edge.offline" | "admin.audit_chain_broken", key: string) =>
    (await db.insert(notifications).values({
      userId: ids.owner,
      event,
      title: key,
      body: "",
      dedupKey: `bell:${key}`,
      ...(event === "edge.offline" ? { resourceType: "edge", resourceId: edgeId } : {}),
    })) && undefined;

  it("lists what the person may still see, and counts what came since they looked", async () => {
    await db.delete(notifications).where(eq(notifications.userId, ids.owner));
    await send("edge.offline", "first");
    // For site admins only: the person is not one.
    await send("admin.audit_chain_broken", "secret");
    let box = await inbox(db, ids.owner);
    expect(box.items.map((i) => i.title)).toEqual(["first"]);
    expect(box.unread).toBe(1);

    await markSeen(db, ids.owner, new Date(box.items[0]!.at));
    expect(await inbox(db, ids.owner)).toMatchObject({ unread: 0, items: [{ unread: false }] });
    await send("edge.offline", "second");
    box = await inbox(db, ids.owner);
    expect(box.items.map((i) => [i.title, i.unread])).toEqual([
      ["second", true],
      ["first", false],
    ]);
    // Someone else's edge, or one that is gone, is not shown.
    await db
      .update(notifications)
      .set({ resourceId: randomUUID() })
      .where(eq(notifications.dedupKey, "bell:first"));
    expect((await inbox(db, ids.owner)).items.map((i) => i.title)).toEqual(["second"]);
  });
});

describe("noise control", () => {
  const req = { ip: null, userAgent: null };
  const at = (iso: string) => new Date(iso);
  let seq = 0;
  /** An "edge offline" notification for the owner, unique each time. */
  const offline = () => ({
    event: "edge.offline" as const,
    details: { edgeName: "Site edge", since: new Date().toISOString() },
    resource: { type: "edge" as const, id: edgeId },
    dedupKey: `edge.offline:noise:${randomUUID()}:${seq++}`,
  });
  const rowOf = async (dedupKey: string) =>
    (await db.select().from(notifications).where(eq(notifications.dedupKey, dedupKey)))[0];
  const push = () => ({ ...notifyDeps(), pushEnabled: true });

  beforeEach(async () => {
    await setPreference(db, ids.owner, "edge.offline", "email", true);
    await setPreference(db, ids.owner, "edge.offline", "push", true);
    await setQuietHours(db, ids.owner, null, req);
  });

  it("works out quiet hours across midnight and a change of the clocks", () => {
    const q = { start: 22 * 60, end: 7 * 60, zone: "America/Chicago" };
    // 23:00 in Chicago (UTC-6): quiet until 07:00, 13:00 UTC.
    expect(quietState(q, at("2026-12-20T05:00:00Z"))).toEqual({
      quiet: true,
      endsAt: at("2026-12-20T13:00:00Z"),
    });
    expect(quietState(q, at("2026-12-20T14:00:00Z"))).toEqual({ quiet: false });
    expect(quietState({ ...q, start: 9 * 60, end: 17 * 60 }, at("2026-12-20T16:00:00Z")).quiet).toBe(true);
    // The night the clocks go forward (14 March 2027): 07:00 is then UTC-5, 12:00 UTC.
    expect(quietState(q, at("2027-03-14T04:00:00Z"))).toEqual({
      quiet: true,
      endsAt: at("2027-03-14T12:00:00Z"),
    });
    expect(quietState(null, at("2026-12-20T05:00:00Z"))).toEqual({ quiet: false });
  });

  it("ends quiet hours after the hour the clocks skip, and once when they repeat one", () => {
    const ends = (end: number, now: string) => {
      const q = quietState({ start: 22 * 60, end, zone: "America/Chicago" }, at(now));
      return q.quiet ? q.endsAt.toISOString() : "not quiet";
    };
    // 8 March 2026: 02:00 becomes 03:00, which is 08:00 UTC.
    for (const end of [120, 150, 180])
      for (const now of ["2026-03-08T05:00:00Z", "2026-03-08T07:45:00Z"])
        expect(ends(end, now)).toBe("2026-03-08T08:00:00.000Z");
    expect(ends(210, "2026-03-08T05:00:00Z")).toBe("2026-03-08T08:30:00.000Z");
    // 1 November 2026: 01:00 to 02:00 happens twice. The first 01:30 is 06:30 UTC.
    expect(ends(90, "2026-11-01T05:00:00Z")).toBe("2026-11-01T06:30:00.000Z");
    expect(ends(120, "2026-11-01T05:00:00Z")).toBe("2026-11-01T08:00:00.000Z");
  });

  it("tells nobody about a muted edge or its radios, until it is unmuted", async () => {
    await setMute(db, ids.owner, { type: "edge", id: edgeId }, true, req);
    expect(await fanOut(push(), offline())).toBe(0);
    await setPreference(db, ids.owner, "radio.disconnected", "email", true);
    const radio = {
      event: "radio.disconnected" as const,
      details: { radioName: "Base radio", edgeName: "Site edge", edgeId, since: new Date().toISOString() },
      resource: { type: "radio" as const, id: radioId },
      dedupKey: `radio.disconnected:noise:${randomUUID()}`,
    };
    expect(await fanOut(push(), radio)).toBe(0);
    await setMute(db, ids.owner, { type: "edge", id: edgeId }, false, req);
    expect(await fanOut(push(), offline())).toBe(1);
    await setPreference(db, ids.owner, "radio.disconnected", "email", false);
  });

  it("holds push in quiet hours and sends email, then sends what was held when they end", async () => {
    // 01:00 in Chicago, quiet 22:00 to 07:00 (13:00 UTC).
    const night = at("2026-12-21T07:00:00Z");
    await setQuietHours(db, ids.owner, { start: 22 * 60, end: 7 * 60, zone: "America/Chicago" }, req);
    const a = offline();
    const b = offline();
    await fanOut(push(), a, night);
    expect(await rowOf(a.dedupKey)).toMatchObject({ pushStatus: "held", emailStatus: "queued" });
    expect(await pendingReleases(redis)).toContainEqual(
      expect.objectContaining({ name: "release-push", userId: ids.owner }),
    );
    // Still quiet: nothing goes, and it waits for the end again.
    expect(await releasePush(push(), ids.owner, night)).toBe(0);
    await fanOut(push(), b, night);

    const morning = at("2026-12-21T13:00:00Z");
    expect(await releasePush(push(), ids.owner, morning)).toBe(2);
    const aId = (await rowOf(a.dedupKey))!.id;
    const summary = (await pendingPush(redis)).find((p) => p.notificationIds?.includes(aId));
    expect(summary?.notificationIds).toHaveLength(2);
    expect(summary?.message).toMatchObject({
      title: "2 notifications from Atalaya",
      urgency: "normal",
      link: "/",
    });
    expect(await rowOf(b.dedupKey)).toMatchObject({ pushStatus: "queued" });
    expect(await releasePush(push(), ids.owner, morning)).toBe(0);
  });

  it("holds push past the limit for one summary at the end of the window", async () => {
    const now = at("2026-12-22T10:01:00Z");
    const jobs = Array.from({ length: PUSH_LIMIT + 2 }, offline);
    for (const j of jobs) await fanOut(push(), j, now);
    const held = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, ids.owner), eq(notifications.pushStatus, "held")));
    expect(held).toHaveLength(2);
    const release = (await pendingReleases(redis)).filter((r) => r.name === "release-push");
    expect(release.some((r) => r.delay === at("2026-12-22T10:10:00Z").getTime() - now.getTime())).toBe(true);
    expect(await releasePush(push(), ids.owner, at("2026-12-22T10:10:00Z"))).toBe(2);
  });

  it("sends email past the hourly limit as one digest", async () => {
    await setPreference(db, ids.owner, "edge.offline", "push", false);
    const now = at("2026-12-23T10:05:00Z");
    const jobs = Array.from({ length: EMAIL_LIMIT + 3 }, offline);
    for (const j of jobs) await fanOut(notifyDeps(), j, now);
    expect(await rowOf(jobs.at(-1)!.dedupKey)).toMatchObject({ emailStatus: "held" });
    expect(await rowOf(jobs[0]!.dedupKey)).toMatchObject({ emailStatus: "queued" });
    expect(await pendingReleases(redis)).toContainEqual(
      expect.objectContaining({ name: "email-digest", userId: ids.owner }),
    );
    expect(await sendDigest(notifyDeps(), ids.owner, at("2026-12-23T11:00:00Z"))).toBe(3);
    const digest = (await pendingMail(redis)).find(
      (m) => m.kind === "notification" && m.notificationIds?.length,
    );
    expect(digest).toMatchObject({ email: { subject: "3 more notifications from Atalaya" } });
    expect(digest && "notificationIds" in digest ? digest.notificationIds : []).toHaveLength(3);
    expect(await sendDigest(notifyDeps(), ids.owner)).toBe(0);
  });

  it("does not tell a user about a repeater they muted when it stops answering", async () => {
    await db.delete(userAlertStates);
    await db
      .update(repeaters)
      .set({ lastReplyAt: new Date(Date.now() - 30 * HOUR) })
      .where(eq(repeaters.id, repId));
    await db
      .insert(telemetrySamples)
      .values({ repeaterId: repId, collectedAt: new Date(Date.now() - HOUR), outcome: "timeout" });
    await setPreference(db, ids.friend, "repeater.unreachable", "email", true);
    await setMute(db, ids.friend, { type: "repeater", id: repId }, true, req);
    await sweepUnreachable(deps());
    const told = await db.select().from(userAlertStates).where(eq(userAlertStates.userId, ids.friend));
    expect(told).toHaveLength(0);
    await setMute(db, ids.friend, { type: "repeater", id: repId }, false, req);
    await setPreference(db, ids.friend, "repeater.unreachable", "email", false);
  });

  it("cleans up old notifications, unseen devices and mutes of things that are gone", async () => {
    const old = new Date(Date.now() - 100 * 86_400_000);
    const j = offline();
    await fanOut(notifyDeps(), j);
    await db
      .update(notifications)
      .set({ createdAt: old, emailStatus: "sent" })
      .where(eq(notifications.dedupKey, j.dedupKey));
    await registerDevice(db, ids.friend, `stale-${"s".repeat(30)}`, req);
    await db.update(pushDevices).set({ lastSeenAt: old });
    await setMute(db, ids.friend, { type: "repeater", id: randomUUID() }, true, req);
    const removed = await pruneNotifications(db);
    expect(removed).toMatchObject({ devices: 1, mutes: 1 });
    expect(removed.notifications).toBeGreaterThanOrEqual(1);
    expect(await rowOf(j.dedupKey)).toBeUndefined();
  });
});
