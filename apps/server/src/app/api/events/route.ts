import { auth } from "@/server/auth/auth";
import { channels } from "@/server/gateway/bus";
import { subscribe } from "@/server/events";

export const dynamic = "force-dynamic";

/** Open streams per user on this replica: enough for many tabs, not for a flood. */
const MAX_STREAMS_PER_USER = 12;
const open = new Map<string, number>();

/** Server-sent events for the signed-in user: edge, radio and command changes. */
export async function GET(req: Request) {
  const session = await auth().api.getSession({ headers: req.headers });
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });

  const userId = session.user.id;
  if ((open.get(userId) ?? 0) >= MAX_STREAMS_PER_USER)
    return Response.json(
      { error: "too many open streams" },
      { status: 429, headers: { "retry-after": "30" } },
    );
  open.set(userId, (open.get(userId) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const n = (open.get(userId) ?? 1) - 1;
    if (n > 0) open.set(userId, n);
    else open.delete(userId);
  };

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      send("retry: 5000\n\n");
      const unsubscribe = subscribe(channels.user(session.user.id), (data) => send(`data: ${data}\n\n`));
      const keepAlive = setInterval(() => send(": keep-alive\n\n"), 25_000);
      cleanup = () => {
        clearInterval(keepAlive);
        unsubscribe();
        release();
      };
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
