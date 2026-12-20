"use server";
import { headers } from "next/headers";
import { db } from "@/server/db";
import { requestOf, unsubscribe } from "@/server/notifications/service";

export async function unsubscribeAction(token: string): Promise<{ ok: boolean }> {
  const ok = await unsubscribe(db(), token, requestOf(await headers()), "link");
  return { ok };
}
