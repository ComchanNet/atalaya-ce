// Results the server must not miss. Each stays here until the server confirms it handled it, since
// a frame handed to the socket of a dead link is simply gone. What is unconfirmed when the link
// drops, or could not be sent at all, is stored and sent after the next welcome. With a writable
// data directory it is kept in a file, so it also survives a restart of the edge; without one it is
// kept in memory.
import { appendFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 1024 * 1024;
/** Deliveries of one frame without a confirmation before it is dropped: the server cannot take it. */
const MAX_TRIES = 5;

export interface OutboxPace {
  /** Frames sent before waiting for their confirmations. */
  batch: number;
  /** The least time one batch takes. The server closes a link that sends over 100 frames a second. */
  batchMs: number;
  /** How long the server may take to confirm a batch. */
  confirmMs: number;
}
const PACE: OutboxPace = { batch: 50, batchMs: 1000, confirmMs: 30_000 };

type Transmit = (frame: string) => boolean;

/** Keeps the newest half of `lines`: what is left when the outbox is full. */
const newerHalf = (lines: string[]) => lines.slice(Math.floor(lines.length / 2));

/** A frame's message id. Undefined for a line cut short by a crash or a power loss. */
function idOf(frame: string): string | undefined {
  try {
    const { id } = JSON.parse(frame) as { id?: unknown };
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

export class Outbox {
  /** Null: memory only. */
  readonly #file: string | null;
  readonly #pace: OutboxPace;
  #memory: string[] = [];
  #chain: Promise<unknown> = Promise.resolve();
  /** Sent on this link and not confirmed yet. Not stored: a healthy link confirms within moments. */
  readonly #unconfirmed = new Map<string, string>();
  /** Deliveries of stored frames so far, by id. */
  readonly #tries = new Map<string, number>();
  /** The batch being delivered from the store. */
  #waiting: { ids: Set<string>; done: () => void } | undefined;
  /** Counts links: work begun on an older one stops. */
  #link = 0;

  /** `dataDir` null keeps the outbox in memory. */
  constructor(dataDir: string | null, pace: Partial<OutboxPace> = {}) {
    this.#file = dataDir === null ? null : join(dataDir, "outbox.jsonl");
    this.#pace = { ...PACE, ...pace };
  }

  get persistent(): boolean {
    return this.#file !== null;
  }

  /** Sends a frame, and keeps it until it is confirmed. */
  async send(frame: string, transmit: Transmit): Promise<void> {
    if (!transmit(frame)) return this.append(frame);
    const id = idOf(frame);
    if (id) this.#unconfirmed.set(id, frame);
  }

  /** The server handled the message with this id. */
  received(id: string): void {
    this.#unconfirmed.delete(id);
    const w = this.#waiting;
    if (w?.ids.delete(id) && w.ids.size === 0) w.done();
  }

  /** The link is gone: what it did not confirm waits for the next one. */
  async disconnected(): Promise<void> {
    this.#link++;
    this.#waiting?.done();
    const frames = [...this.#unconfirmed.values()];
    this.#unconfirmed.clear();
    await Promise.all(frames.map((f) => this.append(f)));
  }

  /** Stores one encoded frame. When the outbox is full the oldest half is dropped. */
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
      if (size + frame.length > MAX_BYTES) await this.#write(newerHalf(await this.#read()));
      await appendFile(this.#file, `${frame}\n`);
    });
  }

  /**
   * Delivers what is stored, a batch at a time. Each frame leaves the outbox once it is confirmed.
   * Returns how many were; the rest stay for the next link.
   */
  async flush(transmit: Transmit): Promise<number> {
    const link = this.#link;
    const lines = await this.#run(() => this.#read());
    let delivered = 0;
    for (let i = 0; i < lines.length && link === this.#link;) {
      const started = Date.now();
      // One that failed before goes alone: should it be what makes the server hang up, the frames
      // around it are not counted out with it.
      let batch = lines.slice(i, i + this.#pace.batch);
      const suspect = batch.findIndex((l) => this.#tries.has(idOf(l) ?? ""));
      if (suspect >= 0) batch = batch.slice(0, Math.max(1, suspect));
      i += batch.length;

      const ids = batch.map(idOf);
      const waiting = await this.#deliver(batch, ids, transmit);
      const gone = new Set<string>();
      for (const id of ids) {
        if (id === undefined) continue;
        if (!waiting.has(id)) delivered++;
        else if ((this.#tries.get(id) ?? 0) < MAX_TRIES) continue;
        gone.add(id);
        this.#tries.delete(id);
      }
      await this.#run(async () =>
        this.#write(
          (await this.#read()).filter((l) => {
            const id = idOf(l);
            return id !== undefined && !gone.has(id);
          }),
        ),
      );
      const rest = this.#pace.batchMs - (Date.now() - started);
      if (i < lines.length && rest > 0) await new Promise((r) => setTimeout(r, rest));
    }
    return delivered;
  }

  /** Resolves when everything stored so far is written. */
  async settled(): Promise<void> {
    await this.#chain;
  }

  /** Sends a batch and waits for its confirmations. Returns the ids left without one. */
  async #deliver(batch: string[], ids: (string | undefined)[], transmit: Transmit): Promise<Set<string>> {
    const left = new Set(ids.filter((id) => id !== undefined));
    if (!left.size) return left;
    let timer: NodeJS.Timeout | undefined;
    const confirmed = new Promise<void>((resolve) => {
      this.#waiting = { ids: left, done: resolve };
      timer = setTimeout(resolve, this.#pace.confirmMs);
    });
    for (const [n, id] of ids.entries()) {
      if (id === undefined) continue;
      if (!transmit(batch[n]!)) {
        this.#waiting?.done();
        break;
      }
      this.#tries.set(id, (this.#tries.get(id) ?? 0) + 1);
    }
    await confirmed;
    clearTimeout(timer);
    this.#waiting = undefined;
    return left;
  }

  async #read(): Promise<string[]> {
    if (this.#file === null) return [...this.#memory];
    const text = await readFile(this.#file, "utf8").catch(() => "");
    return text.split("\n").filter(Boolean);
  }

  /** Replaces what is stored. A crash leaves either the old file or the new one. */
  async #write(lines: string[]): Promise<void> {
    if (this.#file === null) {
      this.#memory = lines;
      return;
    }
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, lines.map((l) => `${l}\n`).join(""));
    await rename(tmp, this.#file);
  }

  #run<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(work);
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
