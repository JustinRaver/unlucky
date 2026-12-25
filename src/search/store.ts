import type { State } from '../model/state.ts';
import { grow } from './arrays.ts';

type Words = Uint16Array | Uint32Array;

const EMPTY = -1;

/** A set of encoded states in one block of memory, numbered in the order in which they came. */
export class StateStore {
  size = 0;
  /** Whether the last call of `intern` met the state for the first time. */
  isNew = false;
  readonly #headLength: number;
  #words: Words;
  #offsets = new Float64Array(1024);
  #hashes = new Int32Array(1024);
  #table = new Int32Array(4096).fill(EMPTY);

  constructor(headLength: number, maxWord: number) {
    this.#headLength = headLength;
    this.#words = maxWord < 2 ** 16 ? new Uint16Array(1 << 16) : new Uint32Array(1 << 16);
  }

  get bytes(): number {
    return (
      this.#words.byteLength + this.#offsets.byteLength + this.#table.byteLength + this.#hashes.byteLength
    );
  }

  /** The number of the state; the pods must be sorted. */
  intern(state: State): number {
    const { head, pods, count } = state;
    let hash = count;
    for (let i = 0; i < head.length; i++) hash = Math.imul(hash ^ head[i]!, 0x9e3779b1) ^ (hash >>> 15);
    for (let i = 0; i < count; i++) hash = Math.imul(hash ^ pods[i]!, 0x85ebca6b) ^ (hash >>> 13);
    hash = Math.imul(hash ^ (hash >>> 16), 0xc2b2ae35);
    hash ^= hash >>> 13;

    const mask = this.#table.length - 1;
    let slot = hash & mask;
    for (let id = this.#table[slot]!; id !== EMPTY; id = this.#table[slot]!) {
      if (this.#hashes[id] === hash && this.#equals(id, state)) {
        this.isNew = false;
        return id;
      }
      slot = (slot + 1) & mask;
    }
    this.isNew = true;
    this.#table[slot] = this.size;
    if (this.size === this.#hashes.length) this.#hashes = grow(this.#hashes);
    this.#hashes[this.size] = hash;
    this.#append(state);
    if (this.size * 2 > this.#table.length) this.#rehash();
    return this.size - 1;
  }

  load(id: number, state: State): void {
    const start = this.#offsets[id]!;
    const end = this.#offsets[id + 1]!;
    for (let i = 0; i < this.#headLength; i++) state.head[i] = this.#words[start + i]!;
    state.count = end - start - this.#headLength;
    state.reserve(state.count);
    for (let i = 0; i < state.count; i++) state.pods[i] = this.#words[start + this.#headLength + i]!;
  }

  #equals(id: number, { head, pods, count }: State): boolean {
    const start = this.#offsets[id]!;
    if (this.#offsets[id + 1]! - start !== head.length + count) return false;
    const words = this.#words;
    for (let i = 0; i < head.length; i++) if (words[start + i] !== head[i]) return false;
    const first = start + head.length;
    for (let i = 0; i < count; i++) if (words[first + i] !== pods[i]) return false;
    return true;
  }

  #append({ head, pods, count }: State): void {
    const start = this.#offsets[this.size]!;
    const end = start + head.length + count;
    while (end > this.#words.length) this.#words = grow(this.#words);
    if (this.size + 2 > this.#offsets.length) this.#offsets = grow(this.#offsets);
    this.#words.set(head, start);
    for (let i = 0; i < count; i++) this.#words[start + head.length + i] = pods[i]!;
    this.#offsets[++this.size] = end;
  }

  #rehash(): void {
    const table = new Int32Array(this.#table.length * 2).fill(EMPTY);
    const mask = table.length - 1;
    for (let id = 0; id < this.size; id++) {
      let slot = this.#hashes[id]! & mask;
      while (table[slot] !== EMPTY) slot = (slot + 1) & mask;
      table[slot] = id;
    }
    this.#table = table;
  }
}
