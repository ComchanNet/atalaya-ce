// Site admins manage accounts through the Users page only, and setup links come from them only.
// The real Better Auth instance and route, against real Postgres and Redis.
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { users, verifications } from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { eq, like } from "drizzle-orm";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Route from "@/app/api/auth/[...all]/route";
import { roles } from "@/server/auth/access";
import type * as Auth from "@/server/auth/auth";
import type * as Db from "@/server/db";
import type * as Cache from "@/server/redis";

const mails: string[] = [];
vi.mock("@/server/mail", () => ({ deliver: async (kind: string) => void mails.push(kind) }));

const ORIGIN = "http://localhost:3000";
let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
// Imported once their environment is set.
let a: typeof Auth;
let route: typeof Route;
let store: typeof Db;
let cache: typeof Cache;
let cookie: string;
let adminId: string;
let userId: string;

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startTestDatabase(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
  ]);
  await runMigrations(
    pg.getConnectionUri(),
    fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
  );
  vi.stubEnv("DATABASE_URL", pg.getConnectionUri());
  vi.stubEnv("REDIS_URL", `redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
  vi.stubEnv("ATALAYA_PUBLIC_URL", ORIGIN);
  vi.stubEnv("BETTER_AUTH_SECRET", "accounts-test-secret-accounts-test-secret");
  vi.stubEnv("LOG_LEVEL", "silent");
  a = await import("@/server/auth/auth");
  route = await import("@/app/api/auth/[...all]/route");
  store = await import("@/server/db");
  cache = await import("@/server/redis");
  const create = async (name: string, role: "site_admin" | "user") =>
    (
      await a.auth().api.createUser({
        body: {
          email: `${name}@example.com`,
          name,
          password: "password-1234",
          role,
          data: { username: name },
        },
      })
    ).user.id;
  adminId = await create("root", "site_admin");
  userId = await create("someone", "user");
  const signIn = await post("/sign-in/email", { email: "root@example.com", password: "password-1234" });
  expect(signIn.status).toBe(200);
  cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
});

afterAll(async () => {
  await store?.db().$client.end();
  cache?.redis().disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
  vi.unstubAllEnvs();
});

beforeEach(() => void (mails.length = 0));

const post = (path: string, body: unknown, withCookie = "") =>
  route.POST(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: withCookie },
      body: JSON.stringify(body),
    }),
  );
const row = async (id: string) => (await store.db().select().from(users).where(eq(users.id, id)))[0]!;

describe("site admins", () => {
  it("hold only what the Users page needs", () => {
    expect(roles.site_admin.statements).toEqual({
      user: ["create", "set-role", "ban", "set-password"],
      session: ["revoke"],
    });
  });

  it("have no admin endpoints over HTTP, however the path is written", async () => {
    for (const path of [
      "/admin/impersonate-user",
      "/admin/set-role",
      "//admin/set-role",
      "/%61dmin/set-role",
      "/Admin/set-role",
      "/admin%2Fset-role",
    ])
      expect((await post(path, { userId: adminId, role: "user" }, cookie)).status, path).toBe(404);
    const list = await route.GET(new Request(`${ORIGIN}/api/auth/admin/list-users`, { headers: { cookie } }));
    expect(list.status).toBe(404);
    expect((await row(adminId)).role).toBe("site_admin");
    // The rest of the API still answers.
    const session = await route.GET(new Request(`${ORIGIN}/api/auth/get-session`, { headers: { cookie } }));
    expect(((await session.json()) as { user: { id: string } }).user.id).toBe(adminId);
  });

  it("can do everything the Users page asks for, and nothing it does not", async () => {
    const headers = new Headers({ cookie });
    const { api } = a.auth();
    const { user } = await api.createUser({
      body: { email: "new@example.com", name: "New", role: "site_admin", data: { username: "new" } },
      headers,
    });
    await api.setRole({ body: { userId: user.id, role: "user" }, headers });
    await api.banUser({ body: { userId: user.id, banReason: "test" }, headers });
    expect(await row(user.id)).toMatchObject({ role: "user", banned: true });
    await api.unbanUser({ body: { userId: user.id }, headers });
    await api.setUserPassword({ body: { userId: user.id, newPassword: "another-1234" }, headers });
    await api.revokeUserSessions({ body: { userId: user.id }, headers });
    expect((await row(user.id)).banned).toBe(false);

    await expect(api.impersonateUser({ body: { userId }, headers })).rejects.toThrow();
    await expect(api.removeUser({ body: { userId }, headers })).rejects.toThrow();
  });
});

describe("password links", () => {
  /** How long the newest link is good for, in hours. */
  const hours = async () => {
    const rows = await store
      .db()
      .select()
      .from(verifications)
      .where(like(verifications.identifier, "reset-password:%"));
    const newest = Math.max(...rows.map((r) => r.expiresAt.getTime()));
    await store.db().delete(verifications);
    return Math.round((newest - Date.now()) / 3_600_000);
  };

  it("sends anyone who asks a reset link, whatever return address they give", async () => {
    const r = await post("/request-password-reset", {
      email: "someone@example.com",
      redirectTo: "/reset-password?setup=1",
    });
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(mails).toEqual(["password_reset"]));
    expect(await hours()).toBe(1);
  });

  it("sends a setup link for a site admin", async () => {
    await a.sendSetupLink("someone@example.com");
    await vi.waitFor(() => expect(mails).toEqual(["account_setup"]));
    await vi.waitFor(async () => expect(await hours()).toBe(72));
  });
});
