// MQTT observers: a radio that publishes every packet it hears to MQTT brokers, in the format
// MeshCore's packet-capture observers use (see driver-meshcore's observer.ts).
import { z } from "zod";

/**
 * The region an observer reports, as brokers expect it: an airport's IATA code (three letters),
 * or TEST. Brokers such as meshcore-mqtt-broker refuse other codes.
 */
export const observerRegionSchema = z
  .string()
  .trim()
  .regex(/^([A-Za-z]{3}|test|TEST)$/, "Use a three-letter airport code (IATA), such as AUS, or TEST.")
  .transform((s) => s.toUpperCase());

/** How an observer logs in to a broker. The password travels only in `radio.sync`, never stored. */
export const brokerAuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("password"),
    username: z.string().min(1).max(128),
    password: z.string().max(256),
  }),
  /** A MeshCore auth token signed by the radio's own key; `audience` is the broker's `aud`. */
  z.object({ kind: z.literal("token"), audience: z.string().max(253).optional() }),
]);
export type BrokerAuth = z.infer<typeof brokerAuthSchema>;

const BROKER_PROTOCOLS = ["mqtt:", "mqtts:", "ws:", "wss:"];

/** Why `url` cannot be a broker's address, or null when it can. */
export function brokerUrlError(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "Enter the broker's address, such as wss://mqtt.example.org/mqtt or mqtts://mqtt.example.org:8883.";
  }
  if (!BROKER_PROTOCOLS.includes(u.protocol))
    return "The address must start with mqtt://, mqtts://, ws:// or wss://.";
  if (!u.hostname) return "The address needs a host name.";
  if (u.username || u.password)
    return "Put the username and password in their own fields, not in the address.";
  if ((u.protocol === "mqtt:" || u.protocol === "mqtts:") && u.pathname !== "" && u.pathname !== "/")
    return "Only ws:// and wss:// addresses take a path.";
  return null;
}

export const brokerUrlSchema = z
  .string()
  .trim()
  .max(512)
  .refine((u) => brokerUrlError(u) === null, { error: (i) => brokerUrlError(String(i.input)) ?? "" });

export const observerBrokerSchema = z.object({
  brokerId: z.uuid(),
  url: brokerUrlSchema,
  auth: brokerAuthSchema,
});
export type ObserverBroker = z.infer<typeof observerBrokerSchema>;

export const MAX_OBSERVER_BROKERS = 8;

/** A radio's observer: the region it reports and the brokers it publishes to. */
export const radioObserverSchema = z.object({
  region: observerRegionSchema,
  brokers: z.array(observerBrokerSchema).min(1).max(MAX_OBSERVER_BROKERS),
});
export type RadioObserver = z.infer<typeof radioObserverSchema>;

export const observerLinkStateSchema = z.enum(["connecting", "connected", "error"]);

/** How each of a radio's brokers is doing, as the edge reports it. */
export const observerBrokerStatusSchema = z.object({
  brokerId: z.uuid(),
  state: observerLinkStateSchema,
  error: z.string().max(300).optional(),
  /** Packets published since the edge connected to the broker. */
  published: z.number().int().min(0).optional(),
});
export type ObserverBrokerStatus = z.infer<typeof observerBrokerStatusSchema>;
