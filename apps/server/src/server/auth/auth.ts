import { AsyncLocalStorage } from "node:async_hooks";
import { accountSetupEmail, passwordResetEmail } from "@atalaya/mailer";
import { schema, verifications } from "@atalaya/db";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { admin } from "better-auth/plugins/admin";
import { username } from "better-auth/plugins/username";
import { eq } from "drizzle-orm";
import { env } from "@/env";
import { db } from "../db";
import { logger } from "../logger";
import { deliver } from "../mail";
import { redis } from "../redis";
import { ac, roles } from "./access";
import { enabledStrategies } from "./strategies";

const SETUP_LINK_TTL_S = 72 * 3600;

const globalForAuth = globalThis as unknown as {
  atalayaAuth?: Auth;
  atalayaSetupLink?: AsyncLocalStorage<true>;
};
/**
 * Set while a site admin sends a setup link. Not read from the request: anyone can ask for a reset
 * link, with any return address. Global, like the instance that reads it.
 */
const setupLink = (globalForAuth.atalayaSetupLink ??= new AsyncLocalStorage<true>());

/** Emails a link to choose a password, worded for a new account and valid for 72 hours. */
export async function sendSetupLink(email: string): Promise<void> {
  await setupLink.run(true, () =>
    auth().api.requestPasswordReset({ body: { email, redirectTo: "/reset-password?setup=1" } }),
  );
}

function buildAuth() {
  const e = env();
  const strategies = enabledStrategies(e.ATALAYA_AUTH_STRATEGIES);
  const strategyOptions = Object.assign(
    {},
    ...strategies.map((s) => s.options?.() ?? {}),
  ) as Partial<BetterAuthOptions>;

  return betterAuth({
    appName: "Atalaya",
    baseURL: e.ATALAYA_PUBLIC_URL,
    basePath: "/api/auth",
    secret: e.BETTER_AUTH_SECRET,
    trustedOrigins: [e.ATALAYA_PUBLIC_URL],
    database: drizzleAdapter(db(), { provider: "pg", schema, usePlural: true }),
    secondaryStorage: {
      get: (key) => redis().get(key),
      getAndDelete: (key) => redis().getdel(key),
      increment: async (key, ttl) => {
        const [[, n]] = (await redis().multi().incr(key).expire(key, ttl, "NX").exec()) as [
          [Error | null, number],
        ];
        return n;
      },
      set: async (key, value, ttl) => {
        if (ttl) await redis().set(key, value, "EX", ttl);
        else await redis().set(key, value);
      },
      delete: async (key) => {
        await redis().del(key);
      },
    },
    ...strategyOptions,
    emailAndPassword: {
      enabled: false,
      ...strategyOptions.emailAndPassword,
      resetPasswordTokenExpiresIn: 3600,
      async sendResetPassword({ user, url, token }) {
        if (setupLink.getStore()) {
          // Setup links last longer than reset links.
          await db()
            .update(verifications)
            .set({ expiresAt: new Date(Date.now() + SETUP_LINK_TTL_S * 1000) })
            .where(eq(verifications.identifier, `reset-password:${token}`));
          const u = user as typeof user & { username?: string | null };
          await deliver(
            "account_setup",
            accountSetupEmail({
              to: user.email,
              name: user.name,
              username: u.username ?? user.email,
              url,
              invitedBy: "A site admin",
            }),
          );
        } else {
          await deliver("password_reset", passwordResetEmail({ to: user.email, name: user.name, url }));
        }
      },
      async onPasswordReset({ user }) {
        await updateUserFlags(user.id, { mustChangePassword: false });
        logger.info({ userId: user.id }, "password set from emailed link");
      },
    },
    disabledPaths: ["/sign-up/email", "/delete-user", "/change-email"],
    user: {
      additionalFields: {
        mustChangePassword: { type: "boolean", required: false, defaultValue: false, input: false },
        createdBy: { type: "string", required: false, input: false },
      },
    },
    session: {
      storeSessionInDatabase: true,
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    verification: { storeInDatabase: true },
    rateLimit: {
      enabled: e.NODE_ENV === "production",
      storage: "secondary-storage",
      customRules: {
        "/sign-in/username": { window: 60, max: 10 },
        "/sign-in/email": { window: 60, max: 10 },
        "/request-password-reset": { window: 300, max: 5 },
      },
    },
    advanced: {
      database: { generateId: () => crypto.randomUUID() },
      ipAddress: { ipAddressHeaders: ["x-forwarded-for", "x-real-ip"] },
    },
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: 32,
        usernameValidator: (value) => /^[a-zA-Z0-9_.-]+$/.test(value),
      }),
      admin({ ac, roles, adminRoles: ["site_admin"], defaultRole: "user" }),
      // Strategy plugins (OAuth etc.) are typed as an empty tuple so they don't widen the API types.
      ...(strategies.flatMap((s) => s.plugins()) as []),
      nextCookies(),
    ],
    logger: {
      log: (level, message, ...args) => logger[level]({ args }, message),
    },
  });
}

export type Auth = ReturnType<typeof buildAuth>;

/**
 * Updates Atalaya's user fields through Better Auth, so sessions cached in Redis see the change.
 * A direct SQL update would leave cached sessions stale.
 */
export async function updateUserFlags(
  userId: string,
  fields: Partial<{ mustChangePassword: boolean; createdBy: string }>,
): Promise<void> {
  const ctx = await auth().$context;
  await ctx.internalAdapter.updateUser(userId, fields);
}

export function auth(): Auth {
  return (globalForAuth.atalayaAuth ??= buildAuth());
}
