export class LineBuffer {
  #storage;
  #length = 0;

  get byteLength() { return this.#length; }

  read(chunk, start = 0) {
    const newline = chunk.indexOf(10, start);
    if (newline >= 0 && !this.#length) {
      return { line: chunk.toString("utf8", start, newline), next: newline + 1 };
    }
    const end = newline < 0 ? chunk.length : newline;
    const size = this.#length + end - start;
    if (!this.#storage || size > this.#storage.length) {
      const capacity = newline < 0 ? Math.max(256, size, this.#length * 2) : size;
      const storage = Buffer.allocUnsafe(capacity);
      this.#storage?.copy(storage, 0, 0, this.#length);
      this.#storage = storage;
    }
    chunk.copy(this.#storage, this.#length, start, end);
    this.#length = size;
    if (newline < 0) return null;
    const line = this.#storage.toString("utf8", 0, size);
    this.#storage = undefined;
    this.#length = 0;
    return { line, next: newline + 1 };
  }
}
