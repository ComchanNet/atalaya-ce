// Results that could not be delivered wait here and are sent after the next welcome. With a
// writable data directory they are kept in a file, so they also survive a restart of the edge;
// without one they are kept in memory.
import { appendFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 1024 * 1024;

/** Keeps the newest half of `lines`: what is left when the outbox is full. */
const newerHalf = (lines: string[]) => lines.slice(Math.floor(lines.length / 2));

export class Outbox {
  /** Null: memory only. */
  readonly #file: string | null;
  #memory: string[] = [];
  #chain: Promise<unknown> = Promise.resolve();

  /** `dataDir` null keeps the outbox in memory. */
  constructor(dataDir: string | null) {
    this.#file = dataDir === null ? null : join(dataDir, "outbox.jsonl");
  }

  get persistent(): boolean {
    return this.#file !== null;
  }

  /** Appends one encoded frame. When the outbox is full the oldest half is dropped. */
  append(frame: string): Promise<void> {
    return this.#run(async () => {
      if (this.#file === null) {
        const size = this.#memory.reduce((n, l) => n + l.length + 1, 0);
        if (size + frame.length > MAX_BYTES) this.#memory = newerHalf(this.#memory);
        this.#memory.push(frame);
        return;
      }
      const size = await stat(this.#file)
        .then((s) => s.size)
        .catch(() => 0);
      if (size + frame.length > MAX_BYTES) {
        const lines = (await readFile(this.#file, "utf8")).split("\n").filter(Boolean);
        await writeFile(
          this.#file,
          newerHalf(lines)
            .map((l) => `${l}\n`)
            .join(""),
        );
      }
      await appendFile(this.#file, `${frame}\n`);
    });
  }

  /** Sends every stored frame with `send`; frames that fail to send stay in the outbox. */
  flush(send: (frame: string) => boolean): Promise<number> {
    return this.#run(async () => {
      if (this.#file === null) {
        const lines = this.#memory;
        this.#memory = lines.filter((line) => !send(line));
        return lines.length - this.#memory.length;
      }
      const text = await readFile(this.#file, "utf8").catch(() => "");
      const lines = text.split("\n").filter(Boolean);
      if (lines.length === 0) return 0;
      const failed = lines.filter((line) => !send(line));
      const tmp = `${this.#file}.tmp`;
      await writeFile(tmp, failed.map((l) => `${l}\n`).join(""));
      await rename(tmp, this.#file);
      return lines.length - failed.length;
    });
  }

  #run<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(work);
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
