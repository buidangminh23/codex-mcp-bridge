export class LineBuffer {
  #storage;
  #length = 0;

  get byteLength() { return this.#length; }

  read(chunk, start = 0, limit = Infinity) {
    const newline = chunk.indexOf(10, start);
    const end = newline < 0 ? chunk.length : newline;
    const size = this.#length + end - start;
    if (size + (newline < 0 ? 0 : 1) > limit) return { overflow: true };
    if (newline >= 0 && !this.#length) {
      return { line: chunk.toString("utf8", start, newline), next: newline + 1 };
    }
    if (!this.#storage || size > this.#storage.length) {
      const capacity = newline < 0 ? Math.min(limit, Math.max(256, size, this.#length * 2)) : size;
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

export class LengthPrefixedBuffer {
  #header = Buffer.allocUnsafe(4);
  #length = 0;
  #received = 0;
  #partial;

  constructor(limit) {
    this.limit = limit;
  }

  read(chunk, offset = 0) {
    if (!this.#length) {
      const copied = chunk.copy(this.#header, this.#received, offset);
      this.#received += copied;
      if (this.#received < this.#header.length) return null;
      this.#received = 0;
      offset += copied;
      const length = this.#header.readUInt32LE();
      if (!length || length > this.limit) {
        throw Object.assign(new RangeError("Invalid IPC frame length"), { frameBytes: length });
      }
      this.#length = length;
      if (offset === chunk.length) return null;
    }
    if (!this.#partial && chunk.length - offset >= this.#length) {
      const next = offset + this.#length;
      this.#length = 0;
      return { body: chunk.subarray(offset, next), next };
    }
    this.#partial ??= Buffer.allocUnsafe(this.#length);
    const copied = chunk.copy(this.#partial, this.#received, offset);
    this.#received += copied;
    if (this.#received < this.#length) return null;
    const body = this.#partial;
    this.#partial = undefined;
    this.#received = 0;
    this.#length = 0;
    return { body, next: offset + copied };
  }
}
