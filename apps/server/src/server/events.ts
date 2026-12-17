import type { Redis } from "ioredis";
import { logger } from "./logger";
import { redis } from "./redis";

type Listener = (data: string) => void;

interface Hub {
  sub: Redis;
  listeners: Map<string, Set<Listener>>;
}

const globalForHub = globalThis as unknown as { atalayaEventHub?: Hub };

/** One Redis subscriber per process, fanned out to every open SSE stream. */
function hub(): Hub {
  if (globalForHub.atalayaEventHub) return globalForHub.atalayaEventHub;
  const sub = redis().duplicate();
  const listeners = new Map<string, Set<Listener>>();
  sub.on("message", (channel: string, data: string) => {
    for (const fn of listeners.get(channel) ?? []) fn(data);
  });
  sub.on("error", (err) => logger.warn({ err: err.message }, "event hub redis error"));
  return (globalForHub.atalayaEventHub = { sub, listeners });
}

export function subscribe(channel: string, fn: Listener): () => void {
  const h = hub();
  let set = h.listeners.get(channel);
  if (!set) {
    set = new Set();
    h.listeners.set(channel, set);
    void h.sub.subscribe(channel);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) {
      h.listeners.delete(channel);
      void h.sub.unsubscribe(channel);
    }
  };
}
