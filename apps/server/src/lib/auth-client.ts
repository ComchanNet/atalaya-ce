"use client";
import { inferAdditionalFields, usernameClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import type { Auth } from "@/server/auth/auth";

export const authClient = createAuthClient({
  basePath: "/api/auth",
  plugins: [usernameClient(), inferAdditionalFields<Auth>()],
});
