import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Tests are typechecked by `pnpm typecheck`; some import the edge, which the server image does not contain.
  typescript: { tsconfigPath: "tsconfig.build.json" },
  // Workspace packages ship TypeScript sources.
  transpilePackages: [
    "@atalaya/auth-policy",
    "@atalaya/db",
    "@atalaya/driver-core",
    "@atalaya/driver-meshcore",
    "@atalaya/flash",
    "@atalaya/mailer",
    "@atalaya/protocol",
    "@atalaya/push",
  ],
  serverExternalPackages: ["pg", "pino", "ioredis", "@atech/postal", "firebase-admin"],
  poweredByHeader: false,
  typedRoutes: true,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(self), usb=(), serial=(self)",
          },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
