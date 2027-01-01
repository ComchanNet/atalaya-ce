// One serial queue per radio: interactive CLI > config apply > config read > telemetry.
import type { CommandPriority } from "@atalaya/protocol";

const RANK: Record<CommandPriority, number> = { interactive: 0, apply: 1, read: 2, telemetry: 3 };

export interface Job {
  id: string;
  priority: CommandPriority;
  run(signal: AbortSignal): Promise<void>;
  controller: AbortController;
  /** Runs without the link too, such as installing firmware on a radio that no longer starts. */
  offline?: boolean;
}

export class RadioQueue {
  readonly #pending: (Job & { seq: number })[] = [];
  #running: Job | undefined;
  #seq = 0;
  #paused = true;

  /** Adds a job; returns its position (0 = runs next). */
  push(job: Job): number {
    this.#pending.push({ ...job, seq: this.#seq++ });
    // A job aborted while waiting (timeout, cancel) still runs, to report its outcome.
    job.controller.signal.addEventListener("abort", () => void this.#drain(), { once: true });
    this.#pending.sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.seq - b.seq);
    const position = this.#pending.findIndex((j) => j.id === job.id) + (this.#running ? 1 : 0);
    void this.#drain();
    return position;
  }

  has(id: string): boolean {
    return this.#running?.id === id || this.#pending.some((j) => j.id === id);
  }

  position(id: string): number {
    if (this.#running?.id === id) return 0;
    const i = this.#pending.findIndex((j) => j.id === id);
    return i < 0 ? -1 : i + (this.#running ? 1 : 0);
  }

  /** Aborts a queued or running job. */
  cancel(id: string, reason: unknown): boolean {
    if (this.#running?.id === id) {
      this.#running.controller.abort(reason);
      return true;
    }
    const job = this.#pending.find((j) => j.id === id);
    if (!job) return false;
    job.controller.abort(reason);
    return true;
  }

  /** Jobs wait while the radio is disconnected. */
  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
    void this.#drain();
  }

  /** Aborts everything (the radio was removed). */
  clear(reason: unknown): void {
    for (const j of this.#pending) j.controller.abort(reason);
    this.#running?.controller.abort(reason);
  }

  get size(): number {
    return this.#pending.length + (this.#running ? 1 : 0);
  }

  async #drain(): Promise<void> {
    if (this.#running) return;
    while (this.#pending.length) {
      // Aborted jobs still run, so they can report their cancellation; others wait for the link.
      const nextIndex = this.#paused
        ? this.#pending.findIndex((j) => j.offline || j.controller.signal.aborted)
        : 0;
      if (nextIndex < 0) return;
      const [job] = this.#pending.splice(nextIndex, 1);
      this.#running = job;
      try {
        await job!.run(job!.controller.signal);
      } catch {
        // run() reports its own failures
      } finally {
        this.#running = undefined;
      }
    }
  }
}
