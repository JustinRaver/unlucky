import { hasBrokenTarget, hasWantedState, isDraining, readyEndpoints } from '../model/goals.ts';
import type { State } from '../model/state.ts';
import type { StepFilter, Stepper } from '../model/stepper.ts';
import { isEvent, isExternal, type Step } from '../model/steps.ts';
import { grow, IntList } from './arrays.ts';
import { findTraps, type Graph } from './recover.ts';
import { Recovery } from './recovery.ts';
import { StateStore } from './store.ts';

export type Property =
  | { kind: 'outage'; service: number }
  | { kind: 'stuck-drain' }
  | { kind: 'stuck-workload'; workload: number };

export interface Violation {
  property: Property;
  state: number;
  /** Number of events on the way. */
  events: number;
  /** Number of all steps on the way. */
  depth: number;
  /** False when there were too many states to be sure that nothing leads out of the last one. */
  certain: boolean;
}

export interface SearchLimits {
  maxStates: number;
  /** Asked now and then; the search ends early when the answer is no. */
  mayContinue?: () => boolean;
  /** Highest number of events; at most the budget of the model. */
  maxEvents: number;
  /** Also look for states from which nothing recovers. */
  traps: boolean;
  /** Give up when the first violation is certain. */
  stopAtFirst: boolean;
  /** Allow only these events, in this order. */
  script?: Step[];
  /** Services that are down already, so that nothing can take them down. */
  downServices?: ReadonlySet<number>;
  /** Look for this property only, and stop after the layer that violates it. */
  target?: Property;
}

/** For the proof that nothing leads out of a state; no event happens there, so few states follow. */
const RECOVERY_STATES = 200_000;

export function isSameProperty(a: Property, b: Property): boolean {
  if (a.kind === 'outage' && b.kind === 'outage') return a.service === b.service;
  if (a.kind === 'stuck-workload' && b.kind === 'stuck-workload') return a.workload === b.workload;
  return a.kind === b.kind;
}

export interface SearchResult {
  violations: Violation[];
  states: number;
  transitions: number;
  /** False when `maxStates` or `mayContinue` ended the search early. A search that stops because it has its answer is complete. */
  complete: boolean;
  bytes: number;
  filter: StepFilter;
  store: StateStore;
  parents: Int32Array;
}

const NO_PARENT = -1;
const UNKNOWN_DEPTH = 0xffff;
/** A look at the clock costs more than a state, so only every so many states get one. */
const CLOCK_INTERVAL = 256;

/**
 * Breadth first, in layers by the number of events: the first violation has the fewest events and, among
 * those, the fewest steps. A state that an earlier layer reached is not visited again, because a budget that
 * is larger allows everything that a smaller one allows.
 */
export class Search {
  readonly #stepper: Stepper;
  readonly #limits: SearchLimits;
  readonly #store: StateStore;
  #parents = new Int32Array(1024);
  #depths = new Uint16Array(1024);
  #layers = new Uint8Array(1024);
  #expanded = new Uint8Array(1024);
  #goals: Uint8Array;
  #edgeStart = new Float64Array(1024);
  readonly #edges = new IntList();
  readonly #goalCount: number;
  #queue = new IntList();
  #nextLayer = new IntList();
  #transitions = 0;
  #visited = 0;
  #layer = 0;
  readonly #violations: Violation[] = [];
  readonly #openServices: Set<number>;

  constructor(stepper: Stepper, limits: SearchLimits) {
    this.#stepper = stepper;
    this.#limits = limits;
    this.#store = new StateStore(stepper.codec.layout.length, stepper.codec.maxWord);
    this.#goalCount = 1 + stepper.world.workloads.length;
    this.#goals = new Uint8Array(1024 * this.#goalCount);
    const { target, downServices } = limits;
    const wanted = target
      ? target.kind === 'outage'
        ? [target.service]
        : []
      : [...stepper.world.services.keys()];
    this.#openServices = new Set(wanted.filter((service) => !downServices?.has(service)));
  }

  run(initial: State[]): SearchResult {
    for (const state of initial) {
      const id = this.#store.intern(state);
      if (!this.#store.isNew) continue;
      this.#reserve(id);
      this.#parents[id] = NO_PARENT;
      this.#depths[id] = 0;
      this.#queue.push(id);
    }
    let complete = true;
    for (let events = 0; events <= this.#limits.maxEvents && complete; events++) {
      complete = this.#searchLayer(events);
      if (this.#mayStop()) break;
      this.#queue = new IntList();
    }
    if (this.#limits.traps) this.#addTraps();
    this.#violations.sort((a, b) => a.events - b.events || a.depth - b.depth);
    return {
      violations: this.#violations,
      states: this.#store.size,
      transitions: this.#transitions,
      complete,
      bytes: this.#store.bytes + this.#edges.bytes + this.#parents.byteLength * 4,
      filter: this.#stepper.filter,
      store: this.#store,
      parents: this.#parents,
    };
  }

  /** Returns false when the limit of states ended the layer. */
  #searchLayer(events: number): boolean {
    this.#layer = events;
    const seeds = this.#nextLayer;
    this.#nextLayer = new IntList();
    const queue = this.#queue;
    let fromQueue = 0;
    let fromSeeds = 0;
    while (fromQueue < queue.length || fromSeeds < seeds.length) {
      const inner = fromQueue < queue.length ? this.#depths[queue.at(fromQueue)]! : Infinity;
      const outer = fromSeeds < seeds.length ? this.#depths[seeds.at(fromSeeds)]! : Infinity;
      const id = inner <= outer ? queue.at(fromQueue++) : seeds.at(fromSeeds++);
      if (this.#expanded[id]) continue;
      if (this.#store.size >= this.#limits.maxStates || this.#isOutOfTime()) return false;
      this.#expand(id, events);
      if (this.#mayStop()) return true;
    }
    return true;
  }

  #isOutOfTime(): boolean {
    const { mayContinue } = this.#limits;
    return mayContinue !== undefined && ++this.#visited % CLOCK_INTERVAL === 0 && !mayContinue();
  }

  #mayStop(): boolean {
    const { stopAtFirst, target } = this.#limits;
    return this.#violations.length > 0 && (stopAtFirst || target?.kind === 'outage');
  }

  #expand(id: number, events: number): void {
    const stepper = this.#stepper;
    this.#expanded[id] = 1;
    this.#store.load(id, stepper.current);
    this.#checkServices(id, events);
    const { traps, maxEvents, script } = this.#limits;
    if (traps) {
      this.#edgeStart[id] = this.#edges.length;
      this.#rememberGoals(id, stepper.current);
    }
    const depth = this.#depths[id]! + 1;
    stepper.filter.events = events < maxEvents;
    stepper.expand((step) => {
      if (script && isEvent(step) && step !== script[events]) return;
      const layer = isEvent(step) ? events + 1 : events;
      stepper.codec.canonicalize(stepper.next);
      this.#arrive(stepper.next, id, layer, depth, traps && !isExternal(step));
    });
    // -1 ends the list of this state.
    if (traps) this.#edges.push(-1);
  }

  #arrive(state: State, from: number, layer: number, depth: number, isEdge: boolean): void {
    this.#transitions++;
    const id = this.#store.intern(state);
    const isNew = this.#store.isNew;
    if (isNew) this.#reserve(id);
    if (isEdge) this.#edges.push(id);
    const isCloser =
      isNew ||
      (!this.#expanded[id] &&
        (layer < this.#layers[id]! || (layer === this.#layers[id] && depth < this.#depths[id]!)));
    if (!isCloser) return;
    this.#parents[id] = from;
    this.#depths[id] = depth;
    this.#layers[id] = layer;
    (layer === this.#layer ? this.#queue : this.#nextLayer).push(id);
  }

  #checkServices(id: number, events: number): void {
    const { services } = this.#stepper.world;
    for (const index of this.#openServices) {
      const service = services[index]!;
      if (readyEndpoints(this.#stepper, this.#stepper.current, service) >= service.minReady) continue;
      this.#openServices.delete(index);
      this.#violations.push({
        property: { kind: 'outage', service: index },
        state: id,
        events,
        depth: this.#depths[id]!,
        certain: true,
      });
    }
  }

  /** Per property: 0 the state is on its way, 1 the goal holds, 2 nobody asks for the goal here. */
  #rememberGoals(id: number, state: State): void {
    const at = id * this.#goalCount;
    for (let goal = 0; goal < this.#goalCount; goal++) this.#goals[at + goal] = this.#goalIn(state, goal);
  }

  #goalIn(state: State, goal: number): number {
    const stepper = this.#stepper;
    if (goal === 0) return isDraining(stepper, state) ? 0 : 1;
    const workload = stepper.world.workloads[goal - 1]!;
    if (hasWantedState(stepper, state, workload)) return 1;
    return hasBrokenTarget(stepper, state, workload) ? 2 : 0;
  }

  #addTraps(): void {
    const graph: Graph = {
      size: this.#store.size,
      expanded: this.#expanded,
      edges: this.#edges,
      edgeStart: this.#edgeStart,
      goals: this.#goals,
      goalCount: this.#goalCount,
    };
    findTraps(graph).forEach((traps, goal) => {
      const property: Property =
        goal === 0 ? { kind: 'stuck-drain' } : { kind: 'stuck-workload', workload: goal - 1 };
      if (this.#limits.target && !isSameProperty(property, this.#limits.target)) return;
      const first = this.#firstTrap(traps, goal);
      if (!first) return;
      this.#violations.push({
        property,
        state: first.id,
        events: this.#layers[first.id]!,
        depth: this.#depths[first.id]!,
        certain: first.certain,
      });
    });
  }

  /** The nearest state out of which really nothing leads; the filter of the search can hide a way. */
  #firstTrap(traps: number[], goal: number): { id: number; certain: boolean } | null {
    const stepper = this.#stepper;
    const recovery = new Recovery(stepper, (state) => this.#goalIn(state, goal) === 1, RECOVERY_STATES);
    const state = stepper.newState();
    traps.sort((a, b) => this.#layers[a]! - this.#layers[b]! || this.#depths[a]! - this.#depths[b]!);
    for (const id of traps) {
      this.#store.load(id, state);
      const isPossible = recovery.isPossible(state);
      if (!isPossible) return { id, certain: isPossible === false };
    }
    return null;
  }

  #reserve(id: number): void {
    if (id >= this.#parents.length) {
      this.#parents = grow(this.#parents);
      this.#depths = grow(this.#depths);
      this.#layers = grow(this.#layers);
      this.#expanded = grow(this.#expanded);
      this.#edgeStart = grow(this.#edgeStart);
      this.#goals = grow(this.#goals);
    }
    this.#depths[id] = UNKNOWN_DEPTH;
  }
}
