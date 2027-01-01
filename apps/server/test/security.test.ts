import { clientIpOf, undeclaredProxy } from "@/server/client-ip";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, newNonce } from "@/lib/security-headers";
import nextConfig from "../next.config";

it("lets its own pages use serial ports, and no other part of the computer", async () => {
  const [all] = await nextConfig.headers!();
  const policy = all!.headers.find((h) => h.key === "Permissions-Policy")!.value.split(", ");
  expect(policy).toContain("serial=(self)");
  for (const other of ["usb=()", "camera=()", "microphone=()"]) expect(policy).toContain(other);
});

describe("content security policy", () => {
  it("allows only this request's scripts, no framing, no plugins", () => {
    const csp = contentSecurityPolicy("abc123", { dev: false, https: true });
    const d = Object.fromEntries(csp.split("; ").map((x) => [x.split(" ")[0], x.split(" ").slice(1)]));
    expect(d["script-src"]).toEqual(["'self'", "'nonce-abc123'", "'strict-dynamic'"]);
    expect(d["script-src"]).not.toContain("'unsafe-inline'");
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["connect-src"]).toEqual(["'self'"]);
    expect(csp).toContain("upgrade-insecure-requests");
  });

  it("relaxes only what the dev server needs, and only in development", () => {
    const dev = contentSecurityPolicy("n", { dev: true, https: false });
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).not.toContain("upgrade-insecure-requests");
    expect(contentSecurityPolicy("n", { dev: false, https: false })).not.toContain("unsafe-eval");
  });

  it("lets the browser reach Firebase's token services only when push is set up", () => {
    const connect = (push: boolean) =>
      contentSecurityPolicy("n", { dev: false, https: true, push })
        .split("; ")
        .find((x) => x.startsWith("connect-src "))!;
    expect(connect(false)).toBe("connect-src 'self'");
    expect(connect(true)).toBe(
      "connect-src 'self' https://fcmregistrations.googleapis.com https://firebaseinstallations.googleapis.com",
    );
  });

  it("lets map images come only from the tile provider", () => {
    const img = (tiles: string | null) =>
      contentSecurityPolicy("n", { dev: false, https: true, tiles })
        .split("; ")
        .find((x) => x.startsWith("img-src "))!;
    expect(img(null)).toBe("img-src 'self' data: blob:");
    expect(img("https://tile.example.org")).toBe("img-src 'self' data: blob: https://tile.example.org");
  });

  it("makes a fresh 128-bit nonce each time", () => {
    const a = newNonce();
    expect(atob(a)).toHaveLength(16);
    expect(newNonce()).not.toBe(a);
  });
});

describe("client address", () => {
  it("ignores X-Forwarded-For unless proxies are trusted", () => {
    expect(clientIpOf("6.6.6.6", "10.0.0.5", 0)).toBe("10.0.0.5");
  });
  it("takes the address our own proxy appended, not one the client wrote", () => {
    // The client sent "X-Forwarded-For: 6.6.6.6"; the load balancer (10.0.0.2) appended 203.0.113.9.
    expect(clientIpOf("6.6.6.6, 203.0.113.9", "10.0.0.2", 1)).toBe("203.0.113.9");
    expect(clientIpOf("6.6.6.6, 203.0.113.9, 10.0.0.2", "10.0.0.3", 2)).toBe("203.0.113.9");
  });
  it("falls back to the socket when the header is missing or short", () => {
    expect(clientIpOf(undefined, "10.0.0.5", 1)).toBe("10.0.0.5");
    expect(clientIpOf("203.0.113.9", "10.0.0.2", 3)).toBe("203.0.113.9");
  });

  it("notices a proxy that was not declared", () => {
    const from = (remoteAddress: string, forwarded?: string) =>
      ({ headers: { "x-forwarded-for": forwarded }, socket: { remoteAddress } }) as unknown as Parameters<
        typeof undeclaredProxy
      >[0];
    for (const proxy of ["127.0.0.1", "::1", "172.18.0.3", "::ffff:172.18.0.3", "10.1.2.3", "fd00::3"])
      expect(undeclaredProxy(from(proxy, "203.0.113.9"), 0), proxy).toBe(true);
    expect(undeclaredProxy(from("172.18.0.3", "203.0.113.9"), 1)).toBe(false);
    expect(undeclaredProxy(from("172.18.0.3"), 0)).toBe(false);
    // Anyone on the internet can send the header.
    for (const client of ["203.0.113.7", "172.32.0.1", "2001:db8::1"])
      expect(undeclaredProxy(from(client, "1.2.3.4"), 0), client).toBe(false);
  });
});

describe("forms", () => {
  // A form submitted before its scripts load (a slow or failed chunk) falls back to the browser's
  // default, GET, which puts every field, passwords included, in the URL and in proxy logs.
  it("never submit their fields in the URL", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const root = join(import.meta.dirname, "../src");
    const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith(".tsx"));
    const unsafe: string[] = [];
    for (const f of files) {
      const src = await readFile(join(root, f), "utf8");
      for (const m of src.matchAll(/<form\b([^>]|=>)*?>/gs)) {
        // A server action posts by itself; anything else must choose its method (GET only for
        // navigation, such as a tab switch).
        if (!/method="(post|get)"/.test(m[0]) && !/\baction=\{/.test(m[0]))
          unsafe.push(`${f}: ${m[0].slice(0, 60)}`);
      }
    }
    expect(files.length).toBeGreaterThan(20);
    expect(unsafe).toEqual([]);
  });
});
