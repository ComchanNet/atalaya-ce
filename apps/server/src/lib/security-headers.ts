// Content Security Policy and transport headers, set per request by the proxy. Pure, so the policy
// is testable.

/** The Firebase services a browser talks to for push notifications: tokens and installations. */
export const FIREBASE_PUSH_HOSTS = [
  "https://fcmregistrations.googleapis.com",
  "https://firebaseinstallations.googleapis.com",
];

export function contentSecurityPolicy(
  nonce: string,
  opts: { dev: boolean; https: boolean; push?: boolean; tiles?: string | null },
): string {
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    // Next's scripts carry the nonce; 'strict-dynamic' lets them load their own chunks.
    ["script-src", "'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(opts.dev ? ["'unsafe-eval'"] : [])],
    // Style attributes (chart colors) need inline styles; no script can run from them.
    ["style-src", "'self'", "'unsafe-inline'"],
    // The map's images come from the tile provider, when there is one.
    ["img-src", "'self'", "data:", "blob:", ...(opts.tiles ? [opts.tiles] : [])],
    ["font-src", "'self'"],
    // Same-origin fetches and the event stream; the dev server's hot reload uses a WebSocket.
    // With push set up, Firebase's token services too.
    ["connect-src", "'self'", ...(opts.push ? FIREBASE_PUSH_HOSTS : []), ...(opts.dev ? ["ws:"] : [])],
    ["frame-ancestors", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["object-src", "'none'"],
    ["manifest-src", "'self'"],
    ["worker-src", "'self'", "blob:"],
  ];
  const policy = directives.map((d) => d.join(" "));
  if (opts.https) policy.push("upgrade-insecure-requests");
  return policy.join("; ");
}

/** A fresh nonce: 128 random bits, base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export const HSTS = "max-age=63072000; includeSubDomains";
