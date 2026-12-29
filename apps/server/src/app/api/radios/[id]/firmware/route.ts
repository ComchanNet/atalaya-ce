import { MAX_FIRMWARE_FILE_BYTES } from "@atalaya/protocol";
import { actionCtx } from "@/server/action-context";
import { getSession } from "@/server/auth/session";
import { isUserError } from "@/server/dal";
import { readUpTo } from "@/server/firmware/releases";
import { TooManyRequestsError } from "@/server/rate-limit";
import { prepareUpload } from "@/server/services/firmware";

export const dynamic = "force-dynamic";

const failed = (message: string, status: number) => Response.json({ ok: false, message }, { status });

/**
 * Takes a firmware file for a radio: the bytes as the body, the name in `?name=`. A page elsewhere
 * cannot send this for the user: browsers ask first for this content type, and get no permission.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session || session.user.mustChangePassword) return failed("Sign in again.", 401);
  if (req.headers.get("content-type") !== "application/octet-stream") return failed("Not a file.", 415);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return failed("Radio not found", 404);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_FIRMWARE_FILE_BYTES)
    return failed(`The file is larger than ${MAX_FIRMWARE_FILE_BYTES / 1024 / 1024} MB.`, 413);
  const bytes = await readUpTo(req.body, MAX_FIRMWARE_FILE_BYTES);
  if (!bytes)
    return failed(`The file is empty or larger than ${MAX_FIRMWARE_FILE_BYTES / 1024 / 1024} MB.`, 413);
  try {
    const name = new URL(req.url).searchParams.get("name") ?? "";
    return Response.json({ ok: true, file: await prepareUpload(await actionCtx(), id, name, bytes) });
  } catch (error) {
    if (!isUserError(error)) throw error;
    return failed(error.message, error instanceof TooManyRequestsError ? 429 : 400);
  }
}
