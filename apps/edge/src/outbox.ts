// Results that could not be delivered are appended here and sent after the next welcome.
import { appendFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 1024 * 1024;

export class Outbox {
  readonly #file: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.#file = join(dataDir, "outbox.jsonl");
  }

  /** Appends one encoded frame. When the file is full the oldest half is dropped. */
  append(frame: string): Promise<void> {
    const run = this.#chain.then(async () => {
      const size = await stat(this.#file)
        .then((s) => s.size)
        .catch(() => 0);
      if (size + frame.length > MAX_BYTES) {
        const lines = (await readFile(this.#file, "utf8")).split("\n").filter(Boolean);
        await writeFile(
          this.#file,
          lines
            .slice(Math.floor(lines.length / 2))
            .map((l) => `${l}\n`)
            .join(""),
        );
      }
      await appendFile(this.#file, `${frame}\n`);
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  /** Sends every stored frame with `send`; frames that fail to send stay in the outbox. */
  flush(send: (frame: string) => boolean): Promise<number> {
    const run = this.#chain.then(async () => {
      const text = await readFile(this.#file, "utf8").catch(() => "");
      const lines = text.split("\n").filter(Boolean);
      if (lines.length === 0) return 0;
      const failed = lines.filter((line) => !send(line));
      const tmp = `${this.#file}.tmp`;
      await writeFile(tmp, failed.map((l) => `${l}\n`).join(""));
      await rename(tmp, this.#file);
      return lines.length - failed.length;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
