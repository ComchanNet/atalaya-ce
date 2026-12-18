"use server";
import { revalidatePath } from "next/cache";
import { requireSiteAdmin } from "@/server/auth/session";
import { db } from "@/server/db";
import type { ActionState } from "@/server/errors";
import { checkAuditChain } from "@/server/jobs/audit";
import { redis } from "@/server/redis";

/** Checks the whole audit chain now. */
export async function verifyChainAction(): Promise<ActionState> {
  await requireSiteAdmin();
  const state = await checkAuditChain(db(), redis());
  revalidatePath("/admin/audit");
  if (!state) return { ok: false, message: "A check is already running. Reload in a moment." };
  return state.ok ? { ok: true } : { ok: false, message: `The chain breaks at entry ${state.broken!.id}.` };
}
