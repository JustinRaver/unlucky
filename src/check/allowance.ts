/** States and time that one command may use, shared by all its searches. */
export class Allowance {
  readonly #now: () => number;
  readonly #end: number;
  readonly #parent: Allowance | null;
  #states: number;

  /** `now` counts milliseconds. */
  constructor(maxStates: number, maxSeconds: number, now: () => number, parent: Allowance | null = null) {
    this.#now = now;
    this.#end = now() + maxSeconds * 1000;
    this.#states = maxStates;
    this.#parent = parent;
  }

  get states(): number {
    return Math.max(0, this.#states);
  }

  spend(states: number): void {
    this.#states -= states;
    this.#parent?.spend(states);
  }

  readonly hasTime = (): boolean => this.#now() < this.#end;

  /** Half of what is left, for a search that may not end, so that something remains for a simpler one. */
  half(): Allowance {
    return this.part(1 / 2);
  }

  part(share: number): Allowance {
    const seconds = (Math.max(0, this.#end - this.#now()) * share) / 1000;
    return new Allowance(Math.ceil(this.states * share), seconds, this.#now, this);
  }
}
