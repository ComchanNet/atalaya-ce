// Milestone 3 exit criteria, against real Postgres and Redis: viewer, editor and admin checks
// through the services and the data access layer, sharing by property and by repeater, the owner
// never removable, every grant change audited, and share notices sent as notifications by email.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  appendAuditEvent,
  auditEvents,
  commands,
  configSnapshots,
  createDatabase,
  grants,
  notifications,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { and, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessibleRepeaters, ForbiddenError, NotFoundError, ConflictError } from "@/server/dal";
import { startMailWorker } from "@/server/jobs/mail";
import {
  fanOut,
  markEmail,
  pendingNotifications,
  startNotificationWorker,
  type NotificationJob,
} from "@/server/jobs/notifications";
import { preferencesFor, setPreference, userPreferences } from "@/server/notifications/preferences";
import {
  readUnsubscribeToken,
  unsubscribeKeyFrom,
  unsubscribeToken,
} from "@/server/notifications/unsubscribe";
import { repeaterActivity } from "@/server/services/audit";
import * as edgesSvc from "@/server/services/edges";
import * as props from "@/server/services/properties";
import * as reps from "@/server/services/repeaters";
import * as sharing from "@/server/services/sharing";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;

const people = ["owner", "admin", "editor", "viewer", "propAdmin", "stranger", "banned"] as const;
type Person = (typeof people)[number];
const ids = {} as Record<Person, string>;
const as = (p: Person): edgesSvc.Ctx => ({ db, redis, userId: ids[p], publicUrl: "https://atalaya.test" });

let repA: string; // in the property, shared directly with admin, editor and viewer
let repB: string; // outside any property, shared with nobody
let propertyId: string;

async function addRepeater(radioId: string, name: string) {
  const [r] = await db
    .insert(repeaters)
    .values({
      ownerId: ids.owner,
      radioId,
      technology: "meshcore",
      publicKey: randomUUID().replace(/-/g, "").padEnd(64, "a"),
      name,
      status: "ready",
    })
    .returning();
  return r!.id;
}

const auditFor = async (resourceId: string) =>
  (await db.select().from(auditEvents).where(eq(auditEvents.resourceId, resourceId))).map((e) => e.action);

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
  for (const p of people) {
    ids[p] = randomUUID();
    await db.insert(users).values({
      id: ids[p],
      name: p[0]!.toUpperCase() + p.slice(1),
      email: `${p.toLowerCase()}@example.com`,
      username: p.toLowerCase(),
      banned: p === "banned",
    });
  }
  const { edge } = await edgesSvc.createEdge(as("owner"), "Site edge");
  const [radio] = await db
    .insert(radios)
    .values({
      edgeId: edge.id,
      ownerId: ids.owner,
      name: "Base radio",
      technology: "meshcore",
      transport: "simulated",
      transportConfig: { kind: "simulated", seed: "t" },
      status: "active",
    })
    .returning();
  repA = await addRepeater(radio!.id, "Hilltop");
  repB = await addRepeater(radio!.id, "Ridge");
  propertyId = (await props.createProperty(as("owner"), { name: "Cedar Ridge" })).id;
  await props.setRepeaterProperty(as("owner"), repA, propertyId);

  const A = { type: "repeater" as const, id: repA };
  await sharing.share(as("owner"), A, "ADMIN@example.com", "admin"); // email, any case
  await sharing.share(as("owner"), A, "@editor", "editor"); // username with @
  await sharing.share(as("owner"), A, "viewer", "viewer");
  await sharing.share(as("owner"), { type: "property", id: propertyId }, "propadmin", "admin");
});

afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

describe("roles on a shared repeater", () => {
  it("lists what each person can reach, with their role", async () => {
    const reach = async (p: Person) =>
      (await accessibleRepeaters(db, ids[p])).map((r) => `${r.name}:${r.role}`).sort();
    expect(await reach("owner")).toEqual(["Hilltop:owner", "Ridge:owner"]);
    expect(await reach("admin")).toEqual(["Hilltop:admin"]);
    expect(await reach("editor")).toEqual(["Hilltop:editor"]);
    expect(await reach("viewer")).toEqual(["Hilltop:viewer"]);
    expect(await reach("propAdmin")).toEqual(["Hilltop:admin"]); // through the property
    expect(await reach("stranger")).toEqual([]);
  });

  it("a viewer sees status only and can change nothing", async () => {
    const v = as("viewer");
    const detail = await reps.repeaterDetail(db, ids.viewer, repA);
    expect(detail?.role).toBe("viewer");
    expect(detail?.snapshot).toBeNull();
    expect(detail?.history).toEqual([]);
    await expect(reps.readConfig(v, repA)).rejects.toThrow(ForbiddenError);
    await expect(reps.sendAdvert(v, repA)).rejects.toThrow(ForbiddenError);
    await expect(reps.requestTelemetry(v, repA)).rejects.toThrow(ForbiddenError);
    await expect(reps.rebootRepeater(v, repA)).rejects.toThrow(ForbiddenError);
    await expect(sharing.listGrants(v, { type: "repeater", id: repA })).rejects.toThrow(ForbiddenError);
    await expect(sharing.share(v, { type: "repeater", id: repA }, "stranger", "viewer")).rejects.toThrow(
      ForbiddenError,
    );
  });

  it("an editor reads settings and adverts, but cannot reboot, share, enroll or remove", async () => {
    const e = as("editor");
    const read = await reps.readConfig(e, repA);
    expect(read.command.requestedBy).toBe(ids.editor);
    await db.update(repeaters).set({ status: "ready" }).where(eq(repeaters.id, repA));
    await reps.sendAdvert(e, repA);
    await expect(reps.rebootRepeater(e, repA)).rejects.toThrow(ForbiddenError);
    await expect(reps.enrolAgain(e, repA, "pw")).rejects.toThrow(ForbiddenError);
    await expect(reps.removeRepeater(e, repA)).rejects.toThrow(ForbiddenError);
    await expect(sharing.share(e, { type: "repeater", id: repA }, "stranger", "viewer")).rejects.toThrow(
      ForbiddenError,
    );
    await expect(props.setRepeaterProperty(e, repA, null)).rejects.toThrow(ForbiddenError);
  });

  it("an admin reboots and manages sharing on the repeater, but cannot remove or move it", async () => {
    const a = as("admin");
    await reps.rebootRepeater(a, repA);
    const { grant } = await sharing.share(a, { type: "repeater", id: repA }, "stranger", "viewer");
    expect((await accessibleRepeaters(db, ids.stranger)).map((r) => r.role)).toEqual(["viewer"]);
    await sharing.changeGrant(a, grant.id, "editor");
    await sharing.removeGrant(a, grant.id);
    expect(await accessibleRepeaters(db, ids.stranger)).toEqual([]);

    await expect(reps.removeRepeater(a, repA)).rejects.toThrow(ForbiddenError);
    await expect(reps.enrolAgain(a, repA, "pw")).rejects.toThrow(ForbiddenError);
    await expect(props.setRepeaterProperty(a, repA, null)).rejects.toThrow(ForbiddenError);
    // An Admin on one repeater has no reach into its property.
    await expect(sharing.listGrants(a, { type: "property", id: propertyId })).rejects.toThrow(NotFoundError);
  });

  it("history: admins see every command, editors their own and settings reads, viewers none", async () => {
    const kinds = async (p: Person) =>
      (await reps.repeaterDetail(db, ids[p], repA))!.history
        .map((c) => `${c.kind}:${c.requestedBy === ids[p]}`)
        .sort();
    expect(await kinds("admin")).toEqual(["cli:false", "config.read:false", "reboot:true"]);
    expect(await kinds("editor")).toEqual(["cli:true", "config.read:true"]);
    expect(await kinds("viewer")).toEqual([]);
  });

  it("a stranger learns nothing: every action reads as not found", async () => {
    const s = as("stranger");
    expect(await reps.repeaterDetail(db, ids.stranger, repA)).toBeNull();
    for (const call of [
      () => reps.readConfig(s, repA),
      () => reps.sendAdvert(s, repA),
      () => reps.requestTelemetry(s, repA),
      () => reps.rebootRepeater(s, repA),
      () => reps.removeRepeater(s, repB),
      () => sharing.listGrants(s, { type: "repeater", id: repB }),
      () => props.propertyDetail(s, propertyId),
    ])
      await expect(call()).rejects.toThrow(NotFoundError);
  });
});

describe("property sharing", () => {
  it("a property Admin manages the property and the repeaters in it, but cannot delete it", async () => {
    const p = as("propAdmin");
    expect((await props.propertyDetail(p, propertyId)).repeaters.map((r) => r.name)).toEqual(["Hilltop"]);
    await props.updateProperty(p, propertyId, { name: "Cedar Ridge", location: "North valley" });
    const list = await sharing.listGrants(p, { type: "repeater", id: repA });
    expect(list.grants.map((g) => g.role).sort()).toEqual(["admin", "editor", "viewer"]);
    await reps.rebootRepeater(p, repA);
    await expect(props.deleteProperty(p, propertyId)).rejects.toThrow(ForbiddenError);
    // Ridge is outside the property, so out of reach.
    await expect(reps.rebootRepeater(p, repB)).rejects.toThrow(NotFoundError);
  });

  it("the higher of the property and repeater grants applies", async () => {
    const { grant } = await sharing.share(
      as("owner"),
      { type: "property", id: propertyId },
      "viewer",
      "editor",
    );
    expect((await reps.repeaterDetail(db, ids.viewer, repA))?.role).toBe("editor");
    await sharing.removeGrant(as("owner"), grant.id);
    expect((await reps.repeaterDetail(db, ids.viewer, repA))?.role).toBe("viewer");
  });

  it("a repeater can only join a property of the same owner", async () => {
    const other = await props.createProperty(as("propAdmin"), { name: "Pat's own" });
    await expect(props.setRepeaterProperty(as("owner"), repB, other.id)).rejects.toThrow(ConflictError);
  });
});

describe("the owner", () => {
  it("cannot be granted, downgraded or removed by anyone, and nobody grants themselves", async () => {
    for (const p of ["admin", "propAdmin"] as const)
      await expect(sharing.share(as(p), { type: "repeater", id: repA }, "owner", "viewer")).rejects.toThrow(
        /ownership is not a grant/,
      );
    await expect(
      sharing.share(as("owner"), { type: "repeater", id: repA }, "owner", "admin"),
    ).rejects.toThrow(/ownership is not a grant/);
    await expect(
      sharing.share(as("admin"), { type: "repeater", id: repA }, "admin", "viewer"),
    ).rejects.toThrow(/your own access/);
    // There is no grant row for the owner to change or remove.
    const ownerGrants = await db.select().from(grants).where(eq(grants.userId, ids.owner));
    expect(ownerGrants).toEqual([]);
    expect((await reps.repeaterDetail(db, ids.owner, repA))?.role).toBe("owner");
  });

  it("only existing, active accounts can be added", async () => {
    const A = { type: "repeater" as const, id: repA };
    // Someone who may not share hears the same whoever they name.
    const refusals = await Promise.all(
      ["nobody@example.com", "stranger", "owner", "banned"].map((who) =>
        sharing.share(as("editor"), A, who, "viewer").catch((e: Error) => `${e.name}: ${e.message}`),
      ),
    );
    expect(new Set(refusals)).toEqual(new Set([refusals[0]]));
    expect(refusals[0]).toMatch(/Only the owner and Admins/);
    await expect(sharing.share(as("owner"), A, "nobody@example.com", "viewer")).rejects.toThrow(
      /ask one to add/,
    );
    await expect(sharing.share(as("owner"), A, "banned", "viewer")).rejects.toThrow(NotFoundError);
    await expect(sharing.share(as("owner"), A, "admin", "admin")).rejects.toThrow(/already Admin/);
  });

  it("anyone can leave; leaving ends access", async () => {
    const [g] = await db
      .select()
      .from(grants)
      .where(and(eq(grants.userId, ids.viewer), eq(grants.resourceId, repA)));
    await sharing.removeGrant(as("viewer"), g!.id);
    expect(await reps.repeaterDetail(db, ids.viewer, repA)).toBeNull();
  });
});

describe("a repeater's activity", () => {
  it("shows an editor no one else's address", async () => {
    for (const who of ["admin", "editor"] as const)
      await appendAuditEvent(db, {
        actorKind: "user",
        actorUserId: ids[who],
        action: "config.change_requested",
        resourceType: "repeater",
        resourceId: repA,
        ip: who === "admin" ? "192.0.2.1" : "192.0.2.2",
      });
    const addresses = async (who: Person, full: boolean) =>
      (await repeaterActivity(db, { repeaterId: repA, userId: ids[who], full, kind: "settings" })).events
        .slice(0, 2)
        .map((e) => e.ip);
    expect(await addresses("editor", false)).toEqual(["192.0.2.2", null]);
    expect(await addresses("admin", true)).toEqual(["192.0.2.2", "192.0.2.1"]);
  });
});

describe("audit and notices", () => {
  it("records every grant change", async () => {
    const actions = await auditFor(repA);
    expect(actions.filter((a) => a === "grant.created").length).toBeGreaterThanOrEqual(4);
    expect(actions).toContain("grant.changed");
    expect(actions).toContain("grant.removed");
    expect(actions).toContain("repeater.property_changed");
    expect(await auditFor(propertyId)).toEqual(
      expect.arrayContaining(["property.created", "grant.created", "grant.removed", "property.updated"]),
    );
  });

  it("queues a notice for each new grant and the workers send it by email", async () => {
    const queued = await pendingNotifications(redis);
    const toAdmin = queued.find((j) => j.userIds?.includes(ids.admin));
    expect(toAdmin).toMatchObject({
      event: "share.received",
      details: { role: "admin", resourceName: "Hilltop", sharedBy: "Owner" },
      resource: { type: "repeater", id: repA },
      actorId: ids.owner,
    });
    expect(queued.some((j) => j.userIds?.includes(ids.propAdmin) && j.resource?.type === "property")).toBe(
      true,
    );

    const sent: { to: string; subject: string; text: string; headers?: Record<string, string> }[] = [];
    const log = pino({ level: "silent" });
    const conns = [0, 1].map(() => redis.duplicate({ maxRetriesPerRequest: null }));
    const notifier = startNotificationWorker({
      connection: conns[0]!,
      db,
      redis,
      logger: log,
      publicUrl: "https://atalaya.test",
      unsubscribeKey: unsubscribeKeyFrom("x".repeat(32)),
    });
    const mail = startMailWorker({
      connection: conns[1]!,
      logger: log,
      deliver: async (_kind, email) => void sent.push(email),
      markNotification: (id, status) => markEmail(db, id, status),
    });
    // Access removed before the notice went out (the stranger's grant, and the viewer, who removed
    // their own) means the notice is not sent.
    const expected = 3;
    try {
      const deadline = Date.now() + 15_000;
      while (sent.length < expected && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      await notifier.close();
      await mail.close();
      for (const c of conns) c.disconnect();
    }
    const admin = sent.find((e) => e.to === "admin@example.com");
    expect(admin?.subject).toBe("Owner shared Hilltop with you");
    expect(admin?.text).toContain(`https://atalaya.test/repeaters/${repA}`);
    expect(admin?.text).toContain("Owner added you to the repeater Hilltop as an Admin.");
    expect(admin?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(admin?.headers?.["List-Unsubscribe"]).toMatch(
      /^<https:\/\/atalaya\.test\/api\/notifications\/unsubscribe\?token=.+>$/,
    );
    expect(sent.map((e) => e.to).sort()).toEqual([
      "admin@example.com",
      "editor@example.com",
      "propadmin@example.com",
    ]);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, ids.admin));
    expect(rows.map((r) => r.emailStatus)).toContain("sent");
  });
});

describe("notifications", () => {
  const key = unsubscribeKeyFrom("y".repeat(32));
  const deps = () => ({
    db,
    redis,
    logger: pino({ level: "silent" }),
    publicUrl: "https://atalaya.test",
    unsubscribeKey: key,
  });
  const share = (userIds: string[], dedupKey: string, actorId = ids.owner): NotificationJob => ({
    event: "share.received",
    details: { sharedBy: "Owner", resourceName: "Hilltop", role: "editor" },
    resource: { type: "repeater", id: repA },
    userIds,
    actorId,
    dedupKey,
  });

  it("uses the event's defaults until the user changes them", async () => {
    expect((await preferencesFor(db, [ids.editor], "share.received")).get(ids.editor)).toEqual({
      email: true,
      push: false,
    });
    await setPreference(db, ids.editor, "share.received", "email", false);
    expect((await userPreferences(db, ids.editor, ["share.received"]))["share.received"]).toEqual({
      email: false,
      push: false,
    });
    await setPreference(db, ids.editor, "share.received", "email", true);
  });

  it("sends once per user and occurrence, and never to the actor, the banned or anyone without access", async () => {
    const job = share([ids.editor, ids.owner, ids.banned, ids.stranger], "test:once");
    expect(await fanOut(deps(), job)).toBe(1);
    expect(await fanOut(deps(), job)).toBe(0);
    const rows = await db.select().from(notifications).where(eq(notifications.dedupKey, "test:once"));
    expect(rows.map((r) => r.userId)).toEqual([ids.editor]);
    expect(rows[0]).toMatchObject({ title: "Hilltop was shared with you", link: `/repeaters/${repA}` });
  });

  it("sends nothing to a user who turned the email off", async () => {
    await setPreference(db, ids.admin, "share.received", "email", false);
    expect(await fanOut(deps(), share([ids.admin], "test:off"))).toBe(0);
    await setPreference(db, ids.admin, "share.received", "email", true);
  });

  it("signs unsubscribe tokens for one user and one event", () => {
    const token = unsubscribeToken(key, ids.admin, "share.received");
    expect(readUnsubscribeToken(key, token)).toEqual({ userId: ids.admin, event: "share.received" });
    expect(readUnsubscribeToken(unsubscribeKeyFrom("z".repeat(32)), token)).toBeNull();
    const [body, sig] = token.split(".");
    const forged = `${Buffer.from(`${ids.owner}\nshare.received`).toString("base64url")}.${sig}`;
    expect(readUnsubscribeToken(key, forged)).toBeNull();
    expect(readUnsubscribeToken(key, `${body}`)).toBeNull();
    expect(readUnsubscribeToken(key, "")).toBeNull();
  });
});

describe("the location map", () => {
  it("plots only the neighbors in the property whose settings the person may read", async () => {
    const [radio] = await db.select({ id: radios.id }).from(radios).limit(1);
    const locate = async (repeaterId: string, lat: number, lon: number) => {
      const [snap] = await db
        .insert(configSnapshots)
        .values({
          repeaterId,
          technology: "meshcore",
          source: "read",
          config: { values: { lat, lon }, fields: {} },
        })
        .returning();
      await db.update(repeaters).set({ currentSnapshotId: snap!.id }).where(eq(repeaters.id, repeaterId));
    };
    const tower = await addRepeater(radio!.id, "Water Tower");
    const unset = await addRepeater(radio!.id, "Barn");
    for (const r of [tower, unset]) await props.setRepeaterProperty(as("owner"), r, propertyId);
    await locate(repA, 37.77, -122.42);
    await locate(tower, 37.78, -122.41);
    await locate(unset, 0, 0); // MeshCore's "no location"

    const [a] = await db.select().from(repeaters).where(eq(repeaters.id, repA));
    const names = async (p: Person) => (await reps.neighbourLocations(db, ids[p], a!)).map((n) => n.name);
    expect(await names("owner")).toEqual(["Water Tower"]);
    expect(await names("propAdmin")).toEqual(["Water Tower"]);
    // Shared on Hilltop alone: the tower's location is not theirs to see.
    expect(await names("editor")).toEqual([]);
    expect(await names("viewer")).toEqual([]);
    expect(reps.locationOf({ lat: 0, lon: 0 })).toBeNull();
    expect(reps.locationOf({ lat: 91, lon: 0 })).toBeNull();
    expect(reps.locationOf({})).toBeNull();
    expect(reps.locationOf({ lat: 37.5, lon: -122 })).toEqual({ lat: 37.5, lon: -122 });
  });
});

describe("deleting", () => {
  it("deleting a property drops its grants and keeps its repeaters", async () => {
    await props.deleteProperty(as("owner"), propertyId);
    expect(await accessibleRepeaters(db, ids.propAdmin)).toEqual([]);
    expect(await db.select().from(grants).where(eq(grants.resourceId, propertyId))).toEqual([]);
    const [a] = await db.select().from(repeaters).where(eq(repeaters.id, repA));
    expect(a?.propertyId).toBeNull();
  });

  it("removing a repeater drops its grants and keeps the command log", async () => {
    await reps.removeRepeater(as("owner"), repA);
    expect(await db.select().from(grants).where(eq(grants.resourceId, repA))).toEqual([]);
    expect(await accessibleRepeaters(db, ids.admin)).toEqual([]);
    const log = await db
      .select()
      .from(commands)
      .where(eq(commands.edgeId, (await db.select().from(radios))[0]!.edgeId));
    expect(log.length).toBeGreaterThan(0);
    expect(await auditFor(repA)).toContain("repeater.removed");
  });
});
