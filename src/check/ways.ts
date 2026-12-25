import type { Manifests, NodeSpec, Service, Workload } from '../manifest/types.ts';
import { initialStates, type InitialStates } from '../model/initial.ts';
import type { ModelOptions } from '../model/options.ts';
import { reduceCluster } from '../model/reduce.ts';
import type { Change } from '../model/change.ts';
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
import type { Allowance } from './allowance.ts';
import { rebuildTrace, type Trace, withChange } from '../search/trace.ts';

export interface GroupOptions {
  model: ModelOptions;
  /** Let the scheduler take only nodes that its default scoring likes best. */
  likelyOnly: boolean;
  allowance: Allowance;
}

/** A shortest way to break one property, with the stepper that explains its states. */
export interface Way {
  property: Property;
  events: number;
  trace: Trace;
  stepper: Stepper;
  /** False when a shortcut of the search found this, and the limits did not allow to check it without. */
  confirmed: boolean;
}

export interface GroupResult {
  ways: Way[];
  /** The scheduler cannot even start the workloads: a state from which it gets no further. */
  cannotStart: { stepper: Stepper; state: State } | null;
  states: number;
  transitions: number;
  complete: boolean;
  /** Services that are down before a change and right after it; the search says nothing about them. */
  downServices: Service[];
}

/** Enough to find the likely version of a trace, which has few events; not enough to prove anything. */
const LIKELY_STATES = 200_000;

export class GroupSearch {
  readonly #manifests: Manifests;
  readonly #nodes: NodeSpec[];
  readonly #options: GroupOptions;
  states = 0;
  transitions = 0;

  constructor(manifests: Manifests, nodes: NodeSpec[], options: GroupOptions) {
    this.#manifests = manifests;
    this.#nodes = nodes;
    this.#options = options;
  }

  get workloads(): Workload[] {
    return this.#manifests.workloads;
  }

  /** `stopAtFirst` answers only whether there is a way at all. */
  run(stopAtFirst = false): GroupResult {
    const full = this.#fullStepper(this.#options.likelyOnly);
    const start = this.#start(full);
    if (!start.complete || start.states.length === 0) {
      const { stuck, complete } = start;
      return {
        ways: [],
        cannotStart: stuck && { stepper: full, state: stuck },
        downServices: [],
        ...this.#totals(complete),
      };
    }
    const downServices = [...(start.change?.downServices ?? [])].map(
      (index) => full.world.services[index]!.spec,
    );
    const reduced = this.#options.likelyOnly ? null : this.#reducedStepper(full);
    const limits = this.#limits({ stopAtFirst });
    if (!reduced) {
      const result = this.#search(full, limits, start);
      return {
        ways: waysOf(full, result),
        cannotStart: null,
        downServices,
        ...this.#totals(result.complete),
      };
    }

    const result = this.#search(reduced, limits);
    const ways: Way[] = [];
    let { complete } = result;
    let exact: { stepper: Stepper; result: FoundWays } | null = null;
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
    return { ways, cannotStart: null, downServices, ...this.#totals(complete) };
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
    const maxStates = Math.min(LIKELY_STATES, this.#options.allowance.states);
    const result = this.#search(stepper, this.#limits({ traps, maxStates, target: property }));
    return waysOf(stepper, result, property)[0] ?? null;
  }

  #limits(changes: Partial<SearchLimits>): SearchLimits {
    return {
      maxStates: this.#options.allowance.states,
      mayContinue: this.#options.allowance.hasTime,
      maxEvents: this.#options.model.budget,
      traps: true,
      stopAtFirst: false,
      ...changes,
    };
  }

  /** Only the beginning of `run`: whether the scheduler can start the workloads together. */
  start(): Pick<GroupResult, 'cannotStart' | 'complete'> {
    const stepper = this.#fullStepper(false);
    const { stuck, complete } = this.#start(stepper);
    return { cannotStart: stuck && { stepper, state: stuck }, complete };
  }

  /** The number of placements can be far too large already, so the limits hold here, too. */
  #start(stepper: Stepper): InitialStates {
    const { allowance } = this.#options;
    const start = initialStates(stepper, (visited) => visited <= allowance.states && allowance.hasTime());
    if (!start.complete || start.states.length > 0 || !stepper.filter.preferredNodes) return start;
    // Taking the best node each time can lead to a dead end that another choice avoids.
    return this.#start(this.#fullStepper(false));
  }

  #search(stepper: Stepper, limits: SearchLimits, start = this.#start(stepper)): FoundWays {
    const { change } = start;
    const result = new Search(stepper, {
      ...limits,
      ...(change ? { downServices: change.downServices } : {}),
    }).run(start.states);
    this.states += result.states;
    this.transitions += result.transitions;
    this.#options.allowance.spend(result.states);
    return { ...result, complete: result.complete && start.complete, changes: change?.changes ?? null };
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

interface FoundWays extends SearchResult {
  /** The first steps of all ways, where the search began with a change. */
  changes: Change[] | null;
}

function waysOf(stepper: Stepper, result: FoundWays, only?: Property): Way[] {
  return result.violations
    .filter(({ property }) => !only || isSameProperty(property, only))
    .map(({ property, state, events, certain }) => {
      const trace = rebuildTrace(stepper, result, state);
      return {
        property,
        events,
        trace: result.changes ? withChange(trace, result.changes) : trace,
        stepper,
        confirmed: certain,
      };
    });
}
