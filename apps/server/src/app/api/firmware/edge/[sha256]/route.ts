import { getSession } from "@/server/auth/session";
import { ConflictError } from "@/server/dal/errors";
import { limit, TooManyRequestsError } from "@/server/rate-limit";
import { redis } from "@/server/redis";
import { offeredBytes } from "@/server/services/device-setup";

export const dynamic = "force-dynamic";

/** A firmware file that the setup page installs. The browser cannot fetch it from GitHub itself. */
export async function GET(_req: Request, { params }: { params: Promise<{ sha256: string }> }) {
  const session = await getSession();
  if (!session || session.user.mustChangePassword)
    return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    await limit(redis(), "firmware", session.user.id);
    const bytes = await offeredBytes(redis(), (await params).sha256);
    if (!bytes) return Response.json({ error: "not found" }, { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof TooManyRequestsError)
      return Response.json(
        { error: error.message },
        { status: 429, headers: { "retry-after": String(error.retryAfterS) } },
      );
    if (error instanceof ConflictError) return Response.json({ error: error.message }, { status: 502 });
    throw error;
  }
}
