// A user's unit system (metric or imperial): stored on the user, applied wherever a measurement is
// shown. The conversions are in @/lib/units.
import { unitSystem, users, type Database } from "@atalaya/db";
import { eq } from "drizzle-orm";
import { DEFAULT_UNITS, UNIT_SYSTEMS, type UnitSystem } from "@/lib/units";

// The database enum and the client-safe list must stay the same.
unitSystem.enumValues satisfies readonly UnitSystem[];
UNIT_SYSTEMS satisfies readonly (typeof unitSystem.enumValues)[number][];

export async function unitsOf(db: Database, userId: string): Promise<UnitSystem> {
  const [row] = await db.select({ units: users.units }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.units ?? DEFAULT_UNITS;
}

export async function setUnits(db: Database, userId: string, units: UnitSystem): Promise<void> {
  await db.update(users).set({ units }).where(eq(users.id, userId));
}
