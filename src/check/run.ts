import type { Manifests, NodeSpec, Workload } from '../manifest/types.ts';
import { splitGroups } from '../model/groups.ts';
import { Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import type { Allowance } from './allowance.ts';
import type { SearchOptions } from './options.ts';
import { without } from './scope.ts';
import { GroupSearch, type GroupResult, type Way } from './ways.ts';

export interface Found {
  search: GroupSearch;
  ways: Way[];
  /** The ways need a placement that the scheduler would not choose by its default scores. */
  unlikely: boolean;
}

/** Workloads that cannot run at all, so that the search goes on without them. */
export interface Blocked {
  workload: Workload;
  stepper: Stepper;
  state: State;
}

export interface Unfinished {
  workloads: string[];
  /** What is not covered: all of it, how workloads take each other's room, or the unlikely placements. */
  part: 'search' | 'shared-room' | 'unlikely-placements';
}

export interface Outcome {
  found: Found[];
  blocked: Blocked[];
  unfinished: Unfinished[];
  groups: number;
  states: number;
  transitions: number;
}

export interface RunHooks {
  stopAtFirst?: boolean;
  /** Runs before the search of each group. */
  onGroup?: (workloads: string[], states: number) => void;
}

/** Searches all groups: first with the likely placements, then, where these hold, with all others. */
export class Runner {
  readonly #nodes: NodeSpec[];
  readonly #options: SearchOptions;
  readonly #allowance: Allowance;
  readonly #hooks: RunHooks;
  readonly #outcome: Outcome = {
    found: [],
    blocked: [],
    unfinished: [],
    groups: 0,
    states: 0,
    transitions: 0,
  };
  /** Groups for which the likely placements hold. */
  readonly #holding: Manifests[] = [];

  constructor(nodes: NodeSpec[], options: SearchOptions, allowance: Allowance, hooks: RunHooks = {}) {
    this.#nodes = nodes;
    this.#options = options;
    this.#allowance = allowance;
    this.#hooks = hooks;
  }

  run(manifests: Manifests): Outcome {
    const { placement } = this.#options;
    // Small groups first, so that a large one cannot use up what they need.
    const waiting = this.#split(manifests).sort((a, b) => a.workloads.length - b.workloads.length);
    for (let group = waiting.shift(); group && !this.#isDone(); group = waiting.shift()) {
      const rest = this.#searchGroup(group, placement !== 'any');
      if (rest) waiting.unshift(...this.#split(rest));
      else this.#outcome.groups++;
    }
    if (placement !== 'likely-first') return this.#outcome;
    for (const group of this.#holding) {
      if (this.#isDone()) break;
      const { search, result } = this.#search(group, false, this.#allowance);
      this.#outcome.found.push({ search, ways: result.ways, unlikely: true });
      if (!result.complete) this.#leaveOpen(group, 'unlikely-placements');
    }
    return this.#outcome;
  }

  /** Returns the rest of a group when one of its workloads cannot start. */
  #searchGroup(group: Manifests, likelyOnly: boolean): Manifests | null {
    const parts = splitGroups(group, this.#nodes, this.#options.model, true);
    const allowance = parts.length > 1 ? this.#allowance.half() : this.#allowance;
    const { search, result } = this.#search(group, likelyOnly, allowance);
    if (result.cannotStart) {
      const { stepper, state } = result.cannotStart;
      const workload = waitingWorkload(stepper, state);
      this.#outcome.blocked.push({ workload, stepper, state });
      return without(group, workload);
    }
    this.#outcome.found.push({ search, ways: result.ways, unlikely: false });
    if (result.complete) {
      if (result.ways.length === 0) this.#holding.push(group);
      return null;
    }
    if (parts.length === 1) {
      this.#leaveOpen(group, 'search');
      return null;
    }
    this.#leaveOpen(group, 'shared-room');
    for (const part of parts) {
      let left: Manifests | null = part;
      while (left && !this.#isDone()) left = this.#searchGroup(left, likelyOnly);
    }
    return null;
  }

  #search(
    group: Manifests,
    likelyOnly: boolean,
    allowance: Allowance,
  ): { search: GroupSearch; result: GroupResult } {
    const { model } = this.#options;
    this.#hooks.onGroup?.(namesOf(group), this.#outcome.states);
    const search = new GroupSearch(group, this.#nodes, { model, likelyOnly, allowance });
    const result = search.run(this.#hooks.stopAtFirst);
    this.#outcome.states += search.states;
    this.#outcome.transitions += search.transitions;
    return { search, result };
  }

  #split(manifests: Manifests): Manifests[] {
    return manifests.workloads.length === 0 ? [] : splitGroups(manifests, this.#nodes, this.#options.model);
  }

  #leaveOpen(group: Manifests, part: Unfinished['part']): void {
    this.#outcome.unfinished.push({ workloads: namesOf(group), part });
  }

  #isDone(): boolean {
    if (!this.#hooks.stopAtFirst) return false;
    const { found, blocked, unfinished } = this.#outcome;
    return blocked.length > 0 || unfinished.length > 0 || found.some(({ ways }) => ways.length > 0);
  }
}

export function namesOf({ workloads }: Manifests): string[] {
  return workloads.map(({ kind, name }) => `${kind}/${name}`);
}

/** The first workload with a pod that has no node, or with a pod that a quota refused. */
function waitingWorkload(stepper: Stepper, state: State): Workload {
  const { world, codec } = stepper;
  const waiting = world.workloads.find((workload) => {
    let placed = 0;
    let unplaced = 0;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      if (stepper.workloadOf(pod) !== workload) continue;
      if (codec.phase(pod) === Phase.Unscheduled) unplaced++;
      else placed++;
    }
    const wanted =
      workload.spec.kind === 'DaemonSet' ? 0 : state.head[codec.offset(workload) + Word.Replicas]!;
    return unplaced > 0 || placed < wanted;
  });
  return waiting!.spec;
}
