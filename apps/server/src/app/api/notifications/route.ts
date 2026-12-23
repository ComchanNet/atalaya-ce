import { auth } from "@/server/auth/auth";
import { db } from "@/server/db";
import { inbox } from "@/server/notifications/inbox";

export const dynamic = "force-dynamic";

/** The signed-in user's recent notifications, for the bell. */
export async function GET(req: Request) {
  const session = await auth().api.getSession({ headers: req.headers });
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json(await inbox(db(), session.user.id), { headers: { "cache-control": "no-store" } });
}
