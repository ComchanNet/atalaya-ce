import type { TechnologyId } from "@atalaya/protocol";

/** Maps a technology to its implementation, on the server (definitions) or the edge (runtimes). */
export class DriverRegistry<T> {
  readonly #drivers = new Map<TechnologyId, T>();

  constructor(entries: Iterable<readonly [TechnologyId, T]> = []) {
    for (const [id, driver] of entries) this.#drivers.set(id, driver);
  }

  register(id: TechnologyId, driver: T): this {
    this.#drivers.set(id, driver);
    return this;
  }

  get(id: TechnologyId): T {
    const driver = this.#drivers.get(id);
    if (!driver) throw new Error(`No driver for technology "${id}"`);
    return driver;
  }

  has(id: TechnologyId): boolean {
    return this.#drivers.has(id);
  }

  ids(): TechnologyId[] {
    return [...this.#drivers.keys()];
  }
}
