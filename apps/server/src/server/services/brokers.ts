// MQTT brokers a user's radios publish to as observers, and which radios do. A broker belongs to
// one user, who alone sees and changes it; its password is kept sealed and is sent only to the
// edges of radios that use it, in their radio set.
import { edges, mqttBrokers, radioObserverBrokers, radios, type Database } from "@atalaya/db";
import { OBSERVER_SERVICES, serviceAudience } from "@atalaya/driver-meshcore";
import {
  brokerUrlError,
  type EdgeDevice,
  MAX_OBSERVER_BROKERS,
  observerRegionSchema,
  type BrokerAuth,
  type RadioObserver,
} from "@atalaya/protocol";
import { and, asc, eq, inArray } from "drizzle-orm";
import { ConflictError, NotFoundError } from "../dal/errors";
import { publishUserEvent } from "../gateway/bus";
import { sealStored, unsealStored, type SealKey } from "../secrets";
import { bumpRadioSet, type Ctx } from "./edges";

export type Broker = typeof mqttBrokers.$inferSelect;

/** What the UI may show of a broker: never the password, only whether one is set. */
export interface BrokerView {
  id: string;
  name: string;
  url: string;
  auth: Broker["auth"];
  username: string | null;
  hasPassword: boolean;
  tokenAudience: string | null;
  /** The radios publishing to it. */
  radios: { id: string; name: string; edgeId: string }[];
}

export interface BrokerInput {
  name: string;
  url: string;
  auth: Broker["auth"];
  username?: string;
  /** Undefined or empty keeps the stored password; `null` clears it. */
  password?: string | null;
  tokenAudience?: string;
}

const binding = (brokerId: string) => `mqtt-broker:${brokerId}`;

function checkInput(input: BrokerInput) {
  const name = input.name.trim();
  if (!name) throw new ConflictError("Give the broker a name.");
  if (name.length > 80) throw new ConflictError("Keep the name to 80 characters.");
  const urlError = brokerUrlError(input.url.trim());
  if (urlError) throw new ConflictError(urlError);
  if (input.auth === "password" && !input.username?.trim())
    throw new ConflictError("Enter the username the broker expects.");
  if ((input.username?.length ?? 0) > 128) throw new ConflictError("Keep the username to 128 characters.");
  if ((input.password?.length ?? 0) > 256) throw new ConflictError("Keep the password to 256 characters.");
  if ((input.tokenAudience?.length ?? 0) > 253)
    throw new ConflictError("Keep the audience to 253 characters.");
}

/**
 * The chosen brokers a device cannot publish to, and why. A password is the device's to check: it is
 * not opened for this. Null device limits: an edge on a computer, which can take all of them.
 */
export function deviceBrokerProblems(
  device: EdgeDevice | null,
  region: string,
  chosen: Pick<Broker, "id" | "name" | "url" | "auth" | "username" | "tokenAudience">[],
): Map<string, string> {
  const out = new Map<string, string>();
  const limits = device?.observer;
  if (!limits) return out;
  const long = (text: string | null, max: number) => Buffer.byteLength(text ?? "") > max;
  // In a fixed order, so that the same ones are left out each time.
  const inOrder = chosen.toSorted((a, b) => (a.id < b.id ? -1 : 1));
  let taken = 0;
  for (const b of inOrder) {
    const problem =
      region === "TEST"
        ? "This device does not take the region TEST. Use an airport code."
        : long(b.url, limits.maxUrlBytes)
          ? `Its address is too long for this device, which takes ${limits.maxUrlBytes} characters.`
          : b.auth === "password" && long(b.username, limits.maxUsernameBytes)
            ? `Its username is too long for this device, which takes ${limits.maxUsernameBytes} characters.`
            : b.auth === "token" && !b.tokenAudience
              ? "This device needs the token's audience. Fill it in under MQTT brokers."
              : b.auth === "token" && long(b.tokenAudience, limits.maxAudienceBytes)
                ? `Its audience is too long for this device, which takes ${limits.maxAudienceBytes} characters.`
                : taken >= limits.maxBrokers
                  ? `This device can publish to ${limits.maxBrokers} brokers at most.`
                  : null;
    if (problem) out.set(b.id, problem);
    else taken++;
  }
  return out;
}

async function ownedBroker({ db, userId }: Ctx, brokerId: string) {
  const [b] = await db
    .select()
    .from(mqttBrokers)
    .where(and(eq(mqttBrokers.id, brokerId), eq(mqttBrokers.ownerId, userId)))
    .limit(1);
  if (!b) throw new NotFoundError("Broker not found");
  return b;
}

/** The edges whose radio sets carry this broker: they get the change. */
async function edgesUsing(db: Database, brokerId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ edgeId: radios.edgeId })
    .from(radioObserverBrokers)
    .innerJoin(radios, eq(radios.id, radioObserverBrokers.radioId))
    .where(and(eq(radioObserverBrokers.brokerId, brokerId), eq(radios.status, "active")));
  return rows.map((r) => r.edgeId);
}

export async function listBrokers({ db, userId }: Ctx): Promise<BrokerView[]> {
  const rows = await db
    .select()
    .from(mqttBrokers)
    .where(eq(mqttBrokers.ownerId, userId))
    .orderBy(asc(mqttBrokers.name));
  const uses = rows.length
    ? await db
        .select({
          brokerId: radioObserverBrokers.brokerId,
          id: radios.id,
          name: radios.name,
          edgeId: radios.edgeId,
        })
        .from(radioObserverBrokers)
        .innerJoin(radios, eq(radios.id, radioObserverBrokers.radioId))
        .where(
          inArray(
            radioObserverBrokers.brokerId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(asc(radios.name))
    : [];
  return rows.map((b) => ({
    id: b.id,
    name: b.name,
    url: b.url,
    auth: b.auth,
    username: b.username,
    hasPassword: b.passwordSealed !== null,
    tokenAudience: b.tokenAudience,
    radios: uses.filter((u) => u.brokerId === b.id).map(({ id, name, edgeId }) => ({ id, name, edgeId })),
  }));
}

function sealKeyOf(ctx: Ctx): SealKey {
  if (!ctx.sealKey) throw new Error("brokers: storing a password needs ctx.sealKey");
  return ctx.sealKey;
}

export async function createBroker(ctx: Ctx, input: BrokerInput): Promise<Broker> {
  checkInput(input);
  const [b] = await ctx.db
    .insert(mqttBrokers)
    .values({
      ownerId: ctx.userId,
      name: input.name.trim(),
      url: input.url.trim(),
      auth: input.auth,
      username: input.auth === "password" ? input.username!.trim() : null,
      tokenAudience: input.auth === "token" ? input.tokenAudience?.trim() || null : null,
    })
    .returning();
  if (input.auth === "password" && input.password) {
    const sealed = sealStored(sealKeyOf(ctx), input.password, binding(b!.id));
    await ctx.db.update(mqttBrokers).set({ passwordSealed: sealed }).where(eq(mqttBrokers.id, b!.id));
  }
  return b!;
}

/**
 * The services a radio can start publishing to at once: all but those that give each user a login.
 * `true`: a device that is still to come.
 */
export const servicesFor = (device: EdgeDevice | true | null) =>
  OBSERVER_SERVICES.filter((s) => (s.auth !== "password" || s.login) && (device || !s.deviceOnly)).toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );

/** Whether a broker is this service, whatever its owner calls it. */
export const isService = (b: Pick<Broker, "url" | "auth">, s: { url: string; auth: string }) =>
  b.auth === s.auth && sameAddress(b.url, s.url);

/** `wss://host/` and `wss://host:443` are one address. */
function sameAddress(a: string, b: string) {
  const plain = (url: string) => {
    const u = URL.parse(url);
    if (!u) return url;
    const port = u.port || { "wss:": "443", "ws:": "80", "mqtts:": "8883", "mqtt:": "1883" }[u.protocol];
    return `${u.protocol}//${u.hostname.toLowerCase()}:${port}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  };
  return plain(a) === plain(b);
}

/** The user's broker for a known service, added when they have none yet. */
async function brokerForService(ctx: Ctx, name: string, device: EdgeDevice | null) {
  const service = servicesFor(device).find((s) => s.name === name);
  if (!service) throw new NotFoundError("This service is not known here.");
  const mine = await ctx.db.select().from(mqttBrokers).where(eq(mqttBrokers.ownerId, ctx.userId));
  const has = mine.find((b) => isService(b, service));
  if (has) return { broker: has, added: false };
  const tokenAudience = serviceAudience(service);
  const broker = await createBroker(ctx, {
    name: service.name,
    url: service.url,
    auth: service.auth,
    ...service.login,
    ...(tokenAudience ? { tokenAudience } : {}),
  });
  return { broker, added: true };
}

export async function updateBroker(ctx: Ctx, brokerId: string, input: BrokerInput): Promise<Broker> {
  const b = await ownedBroker(ctx, brokerId);
  checkInput(input);
  let passwordSealed = b.passwordSealed;
  if (input.auth !== "password" || input.password === null) passwordSealed = null;
  else if (input.password) passwordSealed = sealStored(sealKeyOf(ctx), input.password, binding(b.id));
  const [next] = await ctx.db
    .update(mqttBrokers)
    .set({
      name: input.name.trim(),
      url: input.url.trim(),
      auth: input.auth,
      username: input.auth === "password" ? input.username!.trim() : null,
      passwordSealed,
      tokenAudience: input.auth === "token" ? input.tokenAudience?.trim() || null : null,
      updatedAt: new Date(),
    })
    .where(eq(mqttBrokers.id, b.id))
    .returning();
  for (const edgeId of await edgesUsing(ctx.db, b.id)) await bumpRadioSet(ctx, edgeId);
  return next!;
}

/** Removes a broker. Radios that used it stop publishing to it; one left with none is no observer. */
export async function deleteBroker(ctx: Ctx, brokerId: string): Promise<Broker> {
  const b = await ownedBroker(ctx, brokerId);
  const affected = await edgesUsing(ctx.db, b.id);
  await ctx.db.delete(mqttBrokers).where(eq(mqttBrokers.id, b.id));
  for (const edgeId of affected) await bumpRadioSet(ctx, edgeId);
  return b;
}

/**
 * Like `setRadioObserver`, also publishing to known services. Their brokers are added to the user's,
 * and go again when the radio does not take them all.
 */
export async function setRadioObserverWithServices(
  ctx: Ctx,
  radioId: string,
  input: { region: string; brokerIds: string[]; services: string[] },
) {
  const [row] = await ctx.db
    .select({ device: edges.device })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(radios.id, radioId), eq(radios.ownerId, ctx.userId)))
    .limit(1);
  if (!row) throw new NotFoundError("Radio not found");
  const brokerIds = [...input.brokerIds];
  const added: Broker[] = [];
  try {
    for (const name of input.services) {
      const of = await brokerForService(ctx, name, row.device as EdgeDevice | null);
      if (of.added) added.push(of.broker);
      brokerIds.push(of.broker.id);
    }
    return { ...(await setRadioObserver(ctx, radioId, { region: input.region, brokerIds })), added };
  } catch (error) {
    if (added.length)
      await ctx.db.delete(mqttBrokers).where(
        inArray(
          mqttBrokers.id,
          added.map((b) => b.id),
        ),
      );
    throw error;
  }
}

export async function setRadioObserverWithService(
  ctx: Ctx,
  radioId: string,
  { service, ...input }: { region: string; brokerIds: string[]; service: string },
) {
  const { added, ...set } = await setRadioObserverWithServices(ctx, radioId, {
    ...input,
    services: [service],
  });
  return { ...set, added: added[0] ?? null };
}

/**
 * Makes a radio an observer publishing to `brokerIds` under `region`, or stops it (`region`
 * null). Every broker must be the radio owner's.
 */
export async function setRadioObserver(
  ctx: Ctx,
  radioId: string,
  input: { region: string | null; brokerIds: string[] },
) {
  const [row] = await ctx.db
    .select({ radio: radios, device: edges.device })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(radios.id, radioId), eq(radios.ownerId, ctx.userId)))
    .limit(1);
  if (!row) throw new NotFoundError("Radio not found");
  const { radio } = row;
  const device = row.device as EdgeDevice | null;
  let region: string | null = null;
  const brokerIds = [...new Set(input.brokerIds)];
  if (input.region !== null) {
    const r = observerRegionSchema.safeParse(input.region);
    if (!r.success) throw new ConflictError(r.error.issues[0]?.message ?? "Enter a region code.");
    region = r.data;
    if (brokerIds.length === 0) throw new ConflictError("Choose at least one broker to publish to.");
    if (brokerIds.length > MAX_OBSERVER_BROKERS)
      throw new ConflictError(`A radio publishes to at most ${MAX_OBSERVER_BROKERS} brokers.`);
    const mine = await ctx.db
      .select()
      .from(mqttBrokers)
      .where(and(inArray(mqttBrokers.id, brokerIds), eq(mqttBrokers.ownerId, ctx.userId)));
    if (mine.length !== brokerIds.length) throw new NotFoundError("Broker not found");
    if (device && !device.observer)
      throw new ConflictError("This device publishes only to the brokers set on the device itself.");
    const [problem] = deviceBrokerProblems(device, region, mine);
    if (problem) throw new ConflictError(`${mine.find((b) => b.id === problem[0])!.name}: ${problem[1]}`);
  }
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(radios)
      .set({ observerRegion: region, ...(region === null ? { observerStatus: [] } : {}) })
      .where(eq(radios.id, radio.id));
    await tx.delete(radioObserverBrokers).where(eq(radioObserverBrokers.radioId, radio.id));
    if (region !== null)
      await tx
        .insert(radioObserverBrokers)
        .values(brokerIds.map((brokerId) => ({ radioId: radio.id, brokerId })));
  });
  if (radio.status === "active") await bumpRadioSet(ctx, radio.edgeId);
  await publishUserEvent(ctx.redis, ctx.userId, { kind: "radio", id: radio.id, edgeId: radio.edgeId });
  return { radio, region, brokerIds };
}

/**
 * The observer settings of an edge's radios, as `radio.sync` carries them, with passwords opened.
 * Only for the gateway, on its way to the edge. Radios without a usable broker are left out.
 */
export async function observersForEdge(
  db: Database,
  sealKey: SealKey | undefined,
  edgeId: string,
  device: EdgeDevice | null,
): Promise<Map<string, RadioObserver>> {
  if (device && !device.observer) return new Map();
  const rows = await db
    .select({ radioId: radios.id, region: radios.observerRegion, broker: mqttBrokers })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .innerJoin(radioObserverBrokers, eq(radioObserverBrokers.radioId, radios.id))
    .innerJoin(mqttBrokers, eq(mqttBrokers.id, radioObserverBrokers.brokerId))
    .where(and(eq(radios.edgeId, edgeId), eq(radios.status, "active")));
  const out = new Map<string, RadioObserver>();
  // A device has one radio. The edge page says why a broker was left out.
  const problems = deviceBrokerProblems(
    device,
    rows[0]?.region ?? "",
    rows.map((r) => r.broker),
  );
  for (const { radioId, region, broker } of rows) {
    if (!region || problems.has(broker.id)) continue;
    let auth: BrokerAuth;
    if (broker.auth === "password") {
      if (!sealKey) continue; // this replica cannot open it: leave the broker out, never send it blank
      let password = "";
      try {
        password = broker.passwordSealed
          ? unsealStored(sealKey, broker.passwordSealed, binding(broker.id))
          : "";
      } catch {
        continue; // sealed under another secret: the owner must enter it again
      }
      auth = { kind: "password", username: broker.username ?? "", password };
    } else if (broker.auth === "token")
      auth = { kind: "token", ...(broker.tokenAudience ? { audience: broker.tokenAudience } : {}) };
    else auth = { kind: "none" };
    const entry = out.get(radioId) ?? { region, brokers: [] };
    entry.brokers.push({ brokerId: broker.id, url: broker.url, auth });
    out.set(radioId, entry);
  }
  return out;
}
