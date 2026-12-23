import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/server/auth/auth";

export const dynamic = "force-dynamic";

/**
 * Accounts are managed only through the Users page, whose actions call Better Auth directly, keep
 * the last site admin and write the audit log. Its admin endpoints would skip all of that.
 */
function closed(req: Request): boolean {
  let path = new URL(req.url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  return path.split("/").some((part) => part.toLowerCase() === "admin");
}
const notFound = () => new Response(null, { status: 404 });

export const GET = (req: Request) => (closed(req) ? notFound() : toNextJsHandler(auth()).GET(req));
export const POST = (req: Request) => (closed(req) ? notFound() : toNextJsHandler(auth()).POST(req));
