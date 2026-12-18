import { headers } from "next/headers";
import { env } from "@/env";
import { requireUser } from "./auth/session";
import { isUserError } from "./dal";
import { db } from "./db";
import { redis } from "./redis";
import { sealKeyFrom } from "./secrets";
import type { Ctx } from "./services/edges";

/** The signed-in user's service context for a Server Action, with request details for audits. */
export async function actionCtx(): Promise<Ctx> {
  const [user, h] = await Promise.all([requireUser(), headers()]);
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || null;
  const e = env();
  return {
    db: db(),
    redis: redis(),
    userId: user.id,
    sealKey: sealKeyFrom(e.BETTER_AUTH_SECRET),
    request: { ip: ip && /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null, userAgent: h.get("user-agent") },
    publicUrl: e.ATALAYA_PUBLIC_URL,
  };
}

/** Turns an access or state error into a message for the form; anything else is a real failure. */
export function actionFailure(error: unknown): { ok: false; message: string } {
  if (isUserError(error)) return { ok: false, message: error.message };
  throw error;
}
