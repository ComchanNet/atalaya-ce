/** Exponential backoff with full jitter: 1s, 2s, 4s … capped at 60s. */
export function backoffDelay(
  attempt: number,
  random: () => number = Math.random,
  baseMs = 1000,
  capMs = 60_000,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * Retry delays for a link that may drop as soon as it opens (a radio that takes another client,
 * or a step after connecting that fails): the delay grows until a link has stayed up a while.
 */
export class LinkBackoff {
  #attempt = 0;
  #upSince: number | undefined;

  constructor(
    private readonly stableMs = 30_000,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /** The link is up. */
  up(): void {
    this.#upSince = this.now();
  }

  /** Starts over: the link went down on purpose. */
  reset(): void {
    this.#attempt = 0;
    this.#upSince = undefined;
  }

  /** The delay before the next try; starts over only after a link that lasted `stableMs`. */
  next(): number {
    if (this.#upSince !== undefined && this.now() - this.#upSince >= this.stableMs) this.#attempt = 0;
    this.#upSince = undefined;
    return backoffDelay(this.#attempt++, this.random);
  }
}
