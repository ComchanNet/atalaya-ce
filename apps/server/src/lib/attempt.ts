import { unstable_rethrow } from "next/navigation";

export const NOT_REACHED = "That did not go through: Atalaya could not be reached, or it failed. Try again.";

/**
 * Runs a server action from the browser. One that throws (a lost connection, an error on the
 * server) becomes a failure with a message, as if the action had returned it, instead of taking the
 * page down. Redirects still redirect.
 */
export async function attempt<T>(run: () => Promise<T>): Promise<T | { ok: false; message: string }> {
  try {
    return await run();
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, message: NOT_REACHED };
  }
}
