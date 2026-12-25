import type { State } from '../model/state.ts';
import type { StepFilter, Stepper } from '../model/stepper.ts';
import { isExternal } from '../model/steps.ts';
import { grow, IntList } from './arrays.ts';
import { StateStore } from './store.ts';

/** Every free step in every order; only people and new events do nothing. */
const FREE: StepFilter = { events: false, controllersFirst: false, preferredNodes: false };

/**
 * A search with a filter leaves out steps that change nothing about how a service breaks. But one of them can be the
 * way out of a state: another node than the best one, or a node on which a pod has to stop first. So a state counts
 * as stuck for ever only when no order of all free steps leads to the goal.
 */
export class Recovery {
  readonly #stepper: Stepper;
  readonly #isGoal: (state: State) => boolean;
  readonly #maxStates: number;
  readonly #store: StateStore;
  #parents = new Int32Array(1024);
  /** The round in which a state was seen last; from those of a round with a way out, only its path is known to recover. */
  #seen = new Int32Array(1024);
  #recovers = new Uint8Array(1024);
  #round = 0;

  constructor(stepper: Stepper, isGoal: (state: State) => boolean, maxStates: number) {
    this.#stepper = stepper;
    this.#isGoal = isGoal;
    this.#maxStates = maxStates;
    this.#store = new StateStore(stepper.codec.layout.length, stepper.codec.maxWord);
  }

  /** `null` when there are too many states to tell. */
  isPossible(start: State): boolean | null {
    const stepper = this.#stepper;
    const { filter } = stepper;
    stepper.filter = FREE;
    try {
      return this.#search(start);
    } finally {
      stepper.filter = filter;
    }
  }

  #search(start: State): boolean | null {
    const stepper = this.#stepper;
    this.#round++;
    const waiting = new IntList();
    const arrive = (state: State, from: number) => {
      const id = this.#store.intern(state);
      this.#reserve(id);
      if (this.#recovers[id]) return id;
      if (this.#seen[id] === this.#round) return -1;
      this.#seen[id] = this.#round;
      this.#parents[id] = from;
      waiting.push(id);
      return -1;
    };
    if (arrive(start, -1) >= 0) return true;
    while (waiting.length > 0) {
      if (this.#store.size > this.#maxStates) return null;
      const id = waiting.at(--waiting.length);
      this.#store.load(id, stepper.current);
      let isFound = this.#isGoal(stepper.current);
      if (!isFound) {
        stepper.expand((step) => {
          if (isFound || isExternal(step)) return;
          stepper.codec.canonicalize(stepper.next);
          isFound = arrive(stepper.next, id) >= 0;
        });
      }
      if (!isFound) continue;
      for (let at = id; at >= 0; at = this.#parents[at]!) this.#recovers[at] = 1;
      return true;
    }
    return false;
  }

  #reserve(id: number): void {
    if (id < this.#parents.length) return;
    this.#parents = grow(this.#parents);
    this.#seen = grow(this.#seen);
    this.#recovers = grow(this.#recovers);
  }
}
