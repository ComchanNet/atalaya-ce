import { radios } from "@atalaya/db";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { firmwareBytes } from "@/server/firmware/store";
import { edgeOfKey } from "@/server/gateway/keys";
import { redis } from "@/server/redis";

export const dynamic = "force-dynamic";

/** A firmware file for one of an edge's radios, which the edge was told to install. Its key signs it in. */
export async function GET(req: Request, { params }: { params: Promise<{ sha256: string }> }) {
  const edge = await edgeOfKey(db(), req.headers.get("authorization"));
  if (!edge) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { sha256 } = await params;
  const mine = await db().select({ id: radios.id }).from(radios).where(eq(radios.edgeId, edge.id));
  const bytes = /^[0-9a-f]{64}$/.test(sha256)
    ? await firmwareBytes(
        redis(),
        mine.map((r) => r.id),
        sha256,
      )
    : null;
  if (!bytes) return Response.json({ error: "not found" }, { status: 404 });
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(bytes.length),
      "cache-control": "no-store",
    },
  });
}
