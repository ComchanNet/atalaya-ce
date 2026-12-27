// Tables owned by Better Auth (core + username + admin plugins). Property names must match
// Better Auth's field names, because the Drizzle adapter maps by them.
import { boolean, index, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** The color theme a user picked in their account settings. `system` follows the device. */
export const themePreference = pgEnum("theme_preference", ["light", "dark", "system"]);
export type ThemePreference = (typeof themePreference.enumValues)[number];
/** How a user sees measurements, such as temperature: metric (°C) or imperial (°F). */
export const unitSystem = pgEnum("unit_system", ["metric", "imperial"]);
export type UnitSystem = (typeof unitSystem.enumValues)[number];

const timestamps = {
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const users = pgTable("users", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  // username plugin
  username: text().unique(),
  displayUsername: text(),
  // admin plugin: 'site_admin' manages accounts; everyone else is 'user'
  role: text().notNull().default("user"),
  banned: boolean().default(false),
  banReason: text(),
  banExpires: timestamp({ withTimezone: true }),
  // Atalaya
  mustChangePassword: boolean().notNull().default(false),
  createdBy: text(),
  theme: themePreference().notNull().default("light"),
  units: unitSystem().notNull().default("metric"),
  /** IANA time zone for showing and exporting times, e.g. "America/Chicago"; null follows the browser. */
  timeZone: text(),
  /** BCP 47 locale for writing dates and numbers, e.g. "en-US"; null follows the browser. */
  locale: text(),
  /**
   * What the browser last said, for notifications written while no browser is there to ask. Used
   * where `timeZone` or `locale` is null.
   */
  browserTimeZone: text(),
  browserLocale: text(),
  ...timestamps,
});

export const sessions = pgTable(
  "sessions",
  {
    id: text().primaryKey(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    token: text().notNull().unique(),
    ipAddress: text(),
    userAgent: text(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    impersonatedBy: text(),
    ...timestamps,
  },
  (t) => [index().on(t.userId)],
);

// One row per sign-in strategy a user has ('credential' for passwords; OAuth/OIDC providers later).
export const accounts = pgTable(
  "accounts",
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp({ withTimezone: true }),
    refreshTokenExpiresAt: timestamp({ withTimezone: true }),
    scope: text(),
    password: text(),
    ...timestamps,
  },
  (t) => [index().on(t.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [index().on(t.identifier)],
);
