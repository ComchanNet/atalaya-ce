import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";
import { mapTiles, tileSource } from "@/lib/map-tiles";
import { contentSecurityPolicy, HSTS, newNonce } from "@/lib/security-headers";

const PUBLIC_PREFIXES = [
  "/sign-in",
  "/forgot-password",
  "/reset-password",
  "/unsubscribe",
  "/api/auth",
  "/api/health",
  // Edges fetch firmware with their key.
  "/api/edge/v1/firmware",
  "/api/notifications/unsubscribe",
  // Served to browsers before sign-in: the app manifest, its icons and the push service worker.
  "/manifest.webmanifest",
  "/apple-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/push-sw.js",
];

/**
 * Sets a per-request Content Security Policy (Next reads the nonce from the request's header and
 * puts it on its scripts), and sends signed-out visitors to /sign-in. Only the presence of a
 * session cookie is checked here: real authorization happens in pages, actions and route handlers.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const nonce = newNonce();
  const https = (process.env.ATALAYA_PUBLIC_URL ?? "").startsWith("https:");
  const tiles = mapTiles(process.env.MAP_TILE_URL, undefined);
  const csp = contentSecurityPolicy(nonce, {
    dev: process.env.NODE_ENV === "development",
    https,
    push: !!process.env.FIREBASE_PROJECT_ID,
    tiles: tiles && tileSource(tiles.url),
  });
  const secure = (res: NextResponse) => {
    res.headers.set("Content-Security-Policy", csp);
    if (https) res.headers.set("Strict-Transport-Security", HSTS);
    return res;
  };

  const isPublic = PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  if (!isPublic && !getSessionCookie(request)) {
    if (pathname.startsWith("/api/"))
      return secure(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    const url = new URL("/sign-in", request.url);
    if (pathname !== "/") url.searchParams.set("next", `${pathname}${search}`);
    return secure(NextResponse.redirect(url));
  }
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  return secure(NextResponse.next({ request: { headers } }));
}

export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico|icon.svg|robots.txt).*)",
      // Prefetches render nothing that runs scripts; skipping them saves a nonce each.
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
