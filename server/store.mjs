import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const clone = (value) => structuredClone(value);

export class JsonStore {
  constructor(filePath, createSeed) {
    this.filePath = filePath;
    this.createSeed = createSeed;
    this.state = null;
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await mkdir(dirname(this.filePath), { recursive: true });

    try {
      this.state = JSON.parse(await readFile(this.filePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = this.createSeed();
      await this.#persist(this.state);
    }

    return this;
  }

  snapshot() {
    if (!this.state) throw new Error("Store has not been initialized");
    return clone(this.state);
  }

  async transaction(mutator) {
    const operation = this.writeQueue.then(async () => {
      const draft = clone(this.state);
      const result = await mutator(draft);
      draft.version = Number(draft.version || 0) + 1;
      await this.#persist(draft);
      this.state = draft;
      return clone(result);
    });

    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async #persist(state) {
    const temporaryPath = `${this.filePath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temporaryPath, this.filePath);
  }
}

