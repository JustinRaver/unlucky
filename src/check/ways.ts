import type { Manifests, NodeSpec } from '../manifest/types.ts';
import { initialStates } from '../model/initial.ts';
import type { ModelOptions } from '../model/options.ts';
import { reduceCluster } from '../model/reduce.ts';
import type { State } from '../model/state.ts';
import { Stepper } from '../model/stepper.ts';
import { isEvent } from '../model/steps.ts';
import { compileWorld } from '../model/world.ts';
import {
  isSameProperty,
  Search,
  type Property,
  type SearchLimits,
  type SearchResult,
} from '../search/search.ts';
import { rebuildTrace, type Trace } from '../search/trace.ts';

export interface SearchOptions {
  model: ModelOptions;
  /** Limit for each search; there is one search per independent group of workloads. */
  maxStates: number;
  /** Let the scheduler take only nodes that its default scoring likes best. */
  likelyOnly: boolean;
}

/** A shortest way to break one property, with the stepper that explains its states. */
export interface Way {
  property: Property;
  events: number;
  trace: Trace;
  stepper: Stepper;
  /** False when the trace could not be repeated on the full cluster within the limit of states. */
  confirmed: boolean;
}

export interface GroupResult {
  ways: Way[];
  /** The scheduler cannot even start the workloads: a state from which it gets no further. */
  cannotStart: { stepper: Stepper; state: State } | null;
  states: number;
  transitions: number;
  complete: boolean;
}

/** Enough to find the likely version of a trace, which has few events; not enough to prove anything. */
const LIKELY_STATES = 200_000;

export class GroupSearch {
  readonly #manifests: Manifests;
  readonly #nodes: NodeSpec[];
  readonly #options: SearchOptions;
  states = 0;
  transitions = 0;

  constructor(manifests: Manifests, nodes: NodeSpec[], options: SearchOptions) {
    this.#manifests = manifests;
    this.#nodes = nodes;
    this.#options = options;
  }

  /** `stopAtFirst` answers only whether there is a way at all. */
  run(stopAtFirst = false): GroupResult {
    const full = this.#fullStepper(this.#options.likelyOnly);
    const start = initialStates(full);
    if (start.states.length === 0) {
      const cannotStart = start.stuck ? { stepper: full, state: start.stuck } : null;
      return { ways: [], cannotStart, ...this.#totals(true) };
    }
    const reduced = this.#options.likelyOnly ? null : this.#reducedStepper(full);
    const limits = this.#limits({ stopAtFirst });
    if (!reduced) {
      const result = this.#search(full, limits, start.states);
      return { ways: waysOf(full, result), cannotStart: null, ...this.#totals(result.complete) };
    }

    const result = this.#search(reduced, limits);
    const ways: Way[] = [];
    let { complete } = result;
    let exact: { stepper: Stepper; result: SearchResult } | null = null;
    for (const way of waysOf(reduced, result)) {
      const repeated = this.repeat(way);
      if (repeated.way || !repeated.complete) {
        ways.push(repeated.way ?? { ...way, confirmed: false });
        continue;
      }
      // The full cluster does not allow this way, so only a search of the full cluster can tell.
      if (!exact) {
        const stepper = this.#fullStepper(false);
        exact = { stepper, result: this.#search(stepper, this.#limits({ stopAtFirst: false })) };
      }
      complete &&= exact.result.complete;
      ways.push(...waysOf(exact.stepper, exact.result, way.property));
    }
    return { ways, cannotStart: null, ...this.#totals(complete) };
  }

  /** Looks for the same failure on the full cluster, with the same events in the same order. */
  repeat(way: Way): { way: Way | null; complete: boolean } {
    const script = way.trace.steps.map(({ step }) => step).filter(isEvent);
    const stepper = this.#fullStepper(this.#options.likelyOnly);
    const traps = way.property.kind !== 'outage';
    const result = this.#search(
      stepper,
      this.#limits({ script, maxEvents: script.length, traps, target: way.property }),
    );
    return { way: waysOf(stepper, result, way.property)[0] ?? null, complete: result.complete };
  }

  /** The shortest way on which the scheduler always takes a node that it likes best, if it is easy to find. */
  findLikely(property: Property): Way | null {
    const stepper = this.#fullStepper(true);
    const traps = property.kind !== 'outage';
    const maxStates = Math.min(LIKELY_STATES, this.#options.maxStates);
    const result = this.#search(stepper, this.#limits({ traps, maxStates, target: property }));
    return waysOf(stepper, result, property)[0] ?? null;
  }

  #limits(changes: Partial<SearchLimits>): SearchLimits {
    return {
      maxStates: this.#options.maxStates,
      maxEvents: this.#options.model.budget,
      traps: true,
      stopAtFirst: false,
      ...changes,
    };
  }

  #search(stepper: Stepper, limits: SearchLimits, initial = initialStates(stepper).states): SearchResult {
    const result = new Search(stepper, limits).run(initial);
    this.states += result.states;
    this.transitions += result.transitions;
    return result;
  }

  #fullStepper(preferredNodes: boolean): Stepper {
    return this.#withFilter(
      new Stepper(compileWorld(this.#manifests, this.#nodes, this.#options.model)),
      preferredNodes,
    );
  }

  #reducedStepper(full: Stepper): Stepper | null {
    const cluster = reduceCluster(full.world);
    if (!cluster) return null;
    const world = compileWorld(this.#manifests, cluster.nodes, this.#options.model, cluster.pools);
    return this.#withFilter(new Stepper(world), false);
  }

  #withFilter(stepper: Stepper, preferredNodes: boolean): Stepper {
    stepper.filter = { events: true, controllersFirst: !this.#options.model.races, preferredNodes };
    return stepper;
  }

  #totals(complete: boolean) {
    return { states: this.states, transitions: this.transitions, complete };
  }
}

function waysOf(stepper: Stepper, result: SearchResult, only?: Property): Way[] {
  return result.violations
    .filter(({ property }) => !only || isSameProperty(property, only))
    .map(({ property, state, events }) => ({
      property,
      events,
      trace: rebuildTrace(stepper, result, state),
      stepper,
      confirmed: true,
    }));
}
