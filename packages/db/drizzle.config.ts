import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://atalaya:atalaya@localhost:5432/atalaya",
  },
  casing: "snake_case",
  strict: true,
  verbose: true,
});
