/** A user-facing message from a Better Auth APIError, or a generic one. */
export function authErrorMessage(error: unknown, fallback = "Something went wrong. Try again."): string {
  if (error && typeof error === "object") {
    const e = error as { body?: { message?: string }; message?: string; status?: string | number };
    if (e.body?.message) return e.body.message;
    if (e.message && e.status !== undefined) return e.message;
  }
  return fallback;
}

export type ActionState = { ok: boolean; message?: string; fieldErrors?: Record<string, string> } | null;
