import { fileURLToPath } from "node:url";
import { runMigrations } from "./migrate";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const folder = process.env.ATALAYA_MIGRATIONS_DIR ?? fileURLToPath(new URL("../drizzle", import.meta.url));
await runMigrations(url, folder);
console.log("Migrations applied");
