import { capabilitiesOf } from "@atalaya/auth-policy";
import { CSV_HEADER, csvRow } from "@/lib/audit-format";
import { getSession } from "@/server/auth/session";
import { isUserError, requireRepeater } from "@/server/dal";
import { db } from "@/server/db";
import { limit, TooManyRequestsError } from "@/server/rate-limit";
import { redis } from "@/server/redis";
import { ACTIVITY_KINDS, repeaterActivity, type ActivityKind } from "@/server/services/audit";
import { isoInZone } from "@/lib/time-zone";
import { viewerTimeZone } from "@/server/time-zone";

export const dynamic = "force-dynamic";

/** At most this many rows per export, newest first. */
const MAX_ROWS = 10_000;

/** The repeater's activity as CSV, with the same scope as the Activity tab. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session || session.user.mustChangePassword)
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return Response.json({ error: "not found" }, { status: 404 });
  const userId = session.user.id;
  let role;
  try {
    ({ role } = await requireRepeater({ db: db(), userId }, id, "history:read:limited"));
  } catch (error) {
    if (!isUserError(error)) throw error;
    return Response.json({ error: error.message }, { status: error.name === "ForbiddenError" ? 403 : 404 });
  }
  try {
    await limit(redis(), "export", userId);
  } catch (error) {
    if (error instanceof TooManyRequestsError)
      return Response.json(
        { error: error.message },
        { status: 429, headers: { "retry-after": String(error.retryAfterS) } },
      );
    throw error;
  }
  const full = capabilitiesOf(role).has("history:read");
  const k = new URL(req.url).searchParams.get("kind") ?? "all";
  const kind: ActivityKind = k in ACTIVITY_KINDS ? (k as ActivityKind) : "all";

  // Times on the clock the user picked (or their browser's), each with its offset from UTC.
  const timeZone = await viewerTimeZone();
  const lines = [CSV_HEADER.join(",")];
  let before: number | undefined;
  for (let n = 0; n < MAX_ROWS;) {
    const page = await repeaterActivity(db(), {
      repeaterId: id,
      userId,
      full,
      kind,
      limit: 1000,
      ...(before ? { before } : {}),
    });
    for (const e of page.events) lines.push(csvRow(e, page.names, timeZone));
    n += page.events.length;
    if (!page.more || !page.events.length) break;
    before = page.events.at(-1)!.id;
  }
  const day = isoInZone(new Date(), timeZone).slice(0, 10);
  return new Response(lines.join("\r\n") + "\r\n", {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="repeater-activity-${day}.csv"`,
      "cache-control": "no-store",
    },
  });
}
