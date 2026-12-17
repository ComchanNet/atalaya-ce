import { appendAuditEvent, type AuditEventInput } from "@atalaya/db";
import { headers } from "next/headers";
import { db } from "./db";

/** Records a user action with the request's IP and user agent. */
export async function auditUserAction(
  actorUserId: string,
  event: Omit<AuditEventInput, "actorKind" | "actorUserId" | "ip" | "userAgent">,
): Promise<void> {
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || null;
  await appendAuditEvent(db(), {
    ...event,
    actorKind: "user",
    actorUserId,
    ip: ip && /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null,
    userAgent: h.get("user-agent"),
  });
}
