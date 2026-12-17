import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";

/**
 * A way to sign in. Each strategy contributes Better Auth plugins and options, and describes how
 * the sign-in page presents it. Add OAuth/OIDC strategies here (e.g. Better Auth's genericOAuth
 * plugin) and enable them with ATALAYA_AUTH_STRATEGIES.
 */
export interface AuthStrategy {
  id: string;
  label: string;
  /** `credentials` renders a form; `redirect` renders a button that starts a provider flow. */
  kind: "credentials" | "redirect";
  plugins(): BetterAuthPlugin[];
  options?(): Partial<BetterAuthOptions>;
}

/**
 * Username (or email) and password. Sign-up is always disabled: accounts come from a site admin.
 * The username plugin itself is always loaded (see auth.ts) because usernames identify users
 * whichever strategy they sign in with.
 */
export const passwordStrategy: AuthStrategy = {
  id: "password",
  label: "Username and password",
  kind: "credentials",
  plugins: () => [],
  options: () => ({
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
    },
  }),
};

const registry = new Map<string, AuthStrategy>([[passwordStrategy.id, passwordStrategy]]);

export function registerStrategy(strategy: AuthStrategy): void {
  registry.set(strategy.id, strategy);
}

/** Resolves ATALAYA_AUTH_STRATEGIES (comma-separated ids). Unknown ids fail at startup. */
export function enabledStrategies(setting: string): AuthStrategy[] {
  const ids = [
    ...new Set(
      setting
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) throw new Error("ATALAYA_AUTH_STRATEGIES must name at least one strategy");
  return ids.map((id) => {
    const strategy = registry.get(id);
    if (!strategy)
      throw new Error(`Unknown auth strategy "${id}". Known: ${[...registry.keys()].join(", ")}`);
    return strategy;
  });
}

/** What the sign-in page needs to know, safe to send to the browser. */
export function publicStrategies(setting: string) {
  return enabledStrategies(setting).map(({ id, label, kind }) => ({ id, label, kind }));
}
