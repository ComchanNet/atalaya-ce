// Fixed-window rate limits in Redis, shared by every replica.
import type { Redis } from "ioredis";
import { ConflictError } from "./dal/errors";

export interface Rule {
  limit: number;
  windowS: number;
  /** Said to the user when the limit is reached. */
  message: string;
}

export const RULES = {
  cli: { limit: 30, windowS: 60, message: "Too many commands in a minute. Wait a moment and try again." },
  export: { limit: 10, windowS: 60, message: "Too many exports in a minute. Wait a moment and try again." },
  share: { limit: 30, windowS: 3600, message: "Too many invitations in an hour. Try again later." },
  firmware: { limit: 30, windowS: 3600, message: "Too many firmware files in an hour. Try again later." },
  /** Per edge: each install fetches its file once. */
  firmwareFetch: { limit: 60, windowS: 3600, message: "Too many firmware downloads in an hour." },
  pushTest: {
    limit: 5,
    windowS: 300,
    message: "Too many test notifications. Wait a few minutes and try again.",
  },
} as const satisfies Record<string, Rule>;
export type Bucket = keyof typeof RULES;

/** The limit is reached. Its message is safe to show; `retryAfterS` suits a Retry-After header. */
export class TooManyRequestsError extends ConflictError {
  constructor(
    message: string,
    readonly retryAfterS: number,
  ) {
    super(message);
    this.name = "TooManyRequestsError";
  }
}

export const rateKey = (bucket: string, id: string) => `atalaya:rate:${bucket}:${id}`;

/** Counts one use; throws once more than `limit` happen within the window. */
export async function limit(
  redis: Redis,
  bucket: Bucket,
  id: string,
  rule: Rule = RULES[bucket],
): Promise<void> {
  const key = rateKey(bucket, id);
  const [[, n], , [, ttl]] = (await redis
    .multi()
    .incr(key)
    .expire(key, rule.windowS, "NX")
    .ttl(key)
    .exec()) as [[Error | null, number], unknown, [Error | null, number]];
  if (n > rule.limit) throw new TooManyRequestsError(rule.message, ttl > 0 ? ttl : rule.windowS);
}
