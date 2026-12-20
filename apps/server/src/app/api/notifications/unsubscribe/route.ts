// The List-Unsubscribe address in notification emails. Mail apps POST to it for one-click
// unsubscribe (RFC 8058); the token is the only credential. A GET, from a link opened in a browser
// or fetched by a link scanner, changes nothing: it goes to a page that asks first.
import { db } from "@/server/db";
import { requestOf, unsubscribe } from "@/server/notifications/service";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  return new Response(null, {
    status: 303,
    headers: { location: `/unsubscribe?token=${encodeURIComponent(token)}`, "cache-control": "no-store" },
  });
}

export async function POST(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const ok = await unsubscribe(db(), token, requestOf(request.headers), "one-click");
  return new Response(ok ? "Unsubscribed\n" : "This unsubscribe link is not valid.\n", {
    status: ok ? 200 : 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
