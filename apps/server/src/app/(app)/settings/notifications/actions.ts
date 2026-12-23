"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { edges, repeaters } from "@atalaya/db";
import { eq } from "drizzle-orm";
import { requireUser } from "@/server/auth/session";
import { repeaterRole } from "@/server/dal";
import { isQuietMinute, setMute, setQuietHours } from "@/server/notifications/noise";
import { markSeen } from "@/server/notifications/inbox";
import { viewerTimeZone } from "@/server/time-zone";
import { db } from "@/server/db";
import { CHANNELS, eventsFor, UNREACHABLE_HOUR_CHOICES } from "@/server/notifications/catalogue";
import { changePreference, changeUnreachableHours, requestOf } from "@/server/notifications/service";

const input = z.object({ event: z.string(), channel: z.enum(CHANNELS), on: z.boolean() });

export async function setNotificationChannelAction(
  event: string,
  channel: string,
  on: boolean,
): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = input.safeParse({ event, channel, on });
  if (!parsed.success) return { ok: false };
  const allowed = eventsFor(user).find((e) => e === parsed.data.event);
  if (!allowed) return { ok: false };
  await changePreference(
    db(),
    user.id,
    allowed,
    parsed.data.channel,
    parsed.data.on,
    requestOf(await headers()),
  );
  revalidatePath("/settings/notifications");
  return { ok: true };
}

/** How long a repeater may stay quiet before "A repeater stops answering" is sent. */
export async function setUnreachableHoursAction(hours: number): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (!(UNREACHABLE_HOUR_CHOICES as readonly number[]).includes(hours)) return { ok: false };
  await changeUnreachableHours(db(), user.id, hours, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  return { ok: true };
}

/** The bell's list was opened: everything up to `at`, its newest, is read. */
export async function markNotificationsSeenAction(at: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = z.iso.datetime().safeParse(at);
  if (!parsed.success) return { ok: false };
  await markSeen(db(), user.id, new Date(parsed.data));
  return { ok: true };
}

/** Quiet hours: push waits until they end; email still goes. `null` turns them off. */
export async function setQuietHoursWindowAction(
  window: { start: number; end: number } | null,
): Promise<{ ok: boolean; zone?: string }> {
  const user = await requireUser();
  if (window && (!isQuietMinute(window.start) || !isQuietMinute(window.end) || window.start === window.end))
    return { ok: false };
  const zone = await viewerTimeZone();
  await setQuietHours(db(), user.id, window ? { ...window, zone } : null, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  return { ok: true, zone };
}

const muteInput = z.object({ type: z.enum(["repeater", "edge"]), id: z.uuid(), muted: z.boolean() });

/** Mutes or unmutes one repeater or edge the user can see. */
export async function setMuteAction(type: string, id: string, muted: boolean): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = muteInput.safeParse({ type, id, muted });
  if (!parsed.success) return { ok: false };
  const t = parsed.data;
  // Unmuting is always allowed, so a mute outlives losing access without getting stuck.
  if (t.muted) {
    if (t.type === "edge") {
      const [e] = await db().select({ ownerId: edges.ownerId }).from(edges).where(eq(edges.id, t.id));
      if (e?.ownerId !== user.id) return { ok: false };
    } else {
      const [rep] = await db().select().from(repeaters).where(eq(repeaters.id, t.id));
      if (!rep || !(await repeaterRole(db(), user.id, rep))) return { ok: false };
    }
  }
  await setMute(db(), user.id, { type: t.type, id: t.id }, t.muted, requestOf(await headers()));
  revalidatePath("/settings/notifications");
  revalidatePath(t.type === "edge" ? `/edges/${t.id}` : `/repeaters/${t.id}`);
  return { ok: true };
}
