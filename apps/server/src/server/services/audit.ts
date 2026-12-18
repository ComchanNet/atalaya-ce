import { appendAuditEvent, type AuditEventInput } from "@atalaya/db";
import type { Ctx } from "./edges";

/** Records an action by the context's user, with the request's IP and user agent when known. */
export function audit(
  ctx: Ctx,
  event: Omit<AuditEventInput, "actorKind" | "actorUserId" | "ip" | "userAgent">,
): Promise<void> {
  return appendAuditEvent(ctx.db, {
    ...event,
    actorKind: "user",
    actorUserId: ctx.userId,
    ip: ctx.request?.ip ?? null,
    userAgent: ctx.request?.userAgent ?? null,
  }).then(() => undefined);
}
