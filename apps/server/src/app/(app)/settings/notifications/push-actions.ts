"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { enqueuePush } from "@/server/jobs/push";
import {
  isPushToken,
  registerDevice,
  removeDevice,
  removeDeviceByToken,
  replaceToken,
} from "@/server/notifications/devices";
import { requestOf } from "@/server/notifications/service";
import { pushEnabled } from "@/server/push";
import { limit, TooManyRequestsError } from "@/server/rate-limit";
import { redis } from "@/server/redis";

/**
 * Adds this browser to the signed-in user's devices. With `oldToken`, the browser's token changed
 * and the device keeps its place.
 */
export async function registerPushDeviceAction(
  token: string,
  oldToken?: string,
): Promise<{ ok: true; deviceId: string } | { ok: false }> {
  const user = await requireUser();
  if (!pushEnabled() || !isPushToken(token) || (oldToken !== undefined && !isPushToken(oldToken)))
    return { ok: false };
  if (oldToken && oldToken !== token) await replaceToken(db(), user.id, oldToken, token);
  const { id } = await registerDevice(db(), user.id, token, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  return { ok: true, deviceId: id };
}

export async function removePushDeviceAction(id: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (!z.uuid().safeParse(id).success) return { ok: false };
  const ok = await removeDevice(db(), user.id, id, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  return { ok };
}

/** Stops push to this browser, as when its user turns it off or signs out. */
export async function forgetThisBrowserAction(token: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (!isPushToken(token)) return { ok: false };
  await removeDeviceByToken(db(), user.id, token, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  return { ok: true };
}

/** Sends a test notification to every device of the signed-in user. */
export async function sendTestPushAction(): Promise<{ ok: boolean; message: string }> {
  const user = await requireUser();
  if (!pushEnabled()) return { ok: false, message: "Push notifications are not set up on this server." };
  try {
    await limit(redis(), "pushTest", user.id);
  } catch (e) {
    if (e instanceof TooManyRequestsError) return { ok: false, message: e.message };
    throw e;
  }
  await enqueuePush(redis(), {
    userId: user.id,
    message: {
      title: "Atalaya test notification",
      body: "Push notifications reach this device.",
      link: "/settings/notifications",
      tag: "test",
      urgency: "normal",
    },
  });
  return { ok: true, message: "Sent. It should arrive on each of your devices within a minute." };
}
