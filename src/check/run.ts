import type { Manifests, NodeSpec, Service, Workload } from '../manifest/types.ts';
import { splitGroups } from '../model/groups.ts';
import type { ModelOptions } from '../model/options.ts';
import { firstWaiting } from '../model/initial.ts';
import type { State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { compileWorld } from '../model/world.ts';
import type { Allowance } from './allowance.ts';
import type { SearchOptions } from './options.ts';
import { isStuckDrain, join, JointVerdict, needsDrainDone, type Searched, subsets } from './joint.ts';
import { without } from './scope.ts';
import { GroupSearch, type GroupResult, type Way } from './ways.ts';

export interface Found {
  search: GroupSearch;
  ways: Way[];
  /** The ways need a placement that the scheduler would not choose by its default scores. */
  unlikely: boolean;
  /** The ways need a drain that a workload of another group blocks. */
  blockedDrain?: boolean;
  /** Groups of which each blocks a drain that another one waits for. */
  deadlock?: Manifests;
}

/** Workloads that cannot run at all, so that the search goes on without them. */
export interface Blocked {
  workload: Workload;
  stepper: Stepper;
  state: State;
}

export interface Unfinished {
  workloads: string[];
  /**
   * What is not covered: all of it, how workloads take each other's room, the unlikely placements, or what
   * a drain that waits for ever does to the other workloads.
   */
  part: 'search' | 'shared-room' | 'unlikely-placements' | 'blocked-drains';
}

export interface Outcome {
  found: Found[];
  blocked: Blocked[];
  unfinished: Unfinished[];
  /** Services that were down before the change and right after it, so nothing was said about them. */
  downServices: Service[];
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
    downServices: [],
    groups: 0,
    states: 0,
    transitions: 0,
  };
  /** Groups for which the likely placements hold. */
  readonly #holding: Manifests[] = [];
  readonly #searched: Searched[] = [];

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
    this.#searchBlockedDrains(placement !== 'any');
    if (placement !== 'likely-first') return this.#outcome;
    for (const group of this.#holding) {
      if (this.#isDone()) break;
      const { search, result } = this.#search(group, false, this.#allowance);
      this.#outcome.found.push({ search, ways: result.ways, unlikely: true });
      if (!result.complete) this.#leaveOpen(group, 'unlikely-placements');
    }
    return this.#outcome;
  }

  /**
   * Groups influence each other in one way that `splitGroups` leaves out: a drain that a pod of one group blocks
   * for ever never ends for the others either, and keeps its node closed for them. So a search of both groups
   * decides about ways that depend on this.
   */
  #searchBlockedDrains(likelyOnly: boolean): void {
    const { model } = this.#options;
    const single = this.#searched.filter(({ ways }) => ways.some(isStuckDrain));
    const latent = this.#latentBlockers(likelyOnly);
    const circles = this.#searchDeadlocks(latent, likelyOnly);
    for (const own of this.#searched) {
      const alone = single.filter((blocker) => blocker !== own);
      // Next to a node that stays closed these block a second drain.
      const others = alone.length > 0 ? [...new Set([...alone, ...latent])].filter((one) => one !== own) : [];
      const foreign = circles.filter((members) => !members.includes(own));
      if (others.length + foreign.length === 0 || this.#isDone()) continue;
      if (!own.ways.some(needsDrainDone) && !needsClosedNode(own.group, this.#nodes, model)) continue;
      // Each open drain needs only one group that blocks it.
      const size = Math.min(model.parallelDrains, others.length);
      const mixed = size > 0 ? subsets(others, size) : [];
      const sets = [...mixed.filter((set) => set.some((one) => alone.includes(one))), ...foreign];
      const verdict = new JointVerdict(own);
      for (const blockers of sets) this.#searchWith(verdict, blockers, likelyOnly);
      // Any of the other groups can stop a drain that has to end in such a way.
      if (sets.length > 1 && verdict.needsDrainDone) {
        const isComplete = this.#searchWith(
          verdict,
          [...new Set([...others, ...foreign.flat()])],
          likelyOnly,
        );
        if (!isComplete) verdict.doubt();
      }
      this.#accept(verdict);
    }
  }

  #searchWith(verdict: JointVerdict, blockers: Searched[], likelyOnly: boolean): boolean {
    const { group } = verdict.own;
    const groups = [...blockers.map((blocker) => blocker.group), group];
    const { search, result } = this.#search(join(groups), likelyOnly, this.#allowance.half());
    if (!result.complete) this.#leaveOpen(group, 'blocked-drains');
    verdict.add(search, result, groups);
    return result.complete;
  }

  #accept(verdict: JointVerdict): void {
    const { ways } = verdict.own;
    ways.splice(0, ways.length, ...verdict.ownWays);
    this.#outcome.found.push(...verdict.jointWays);
  }

  /**
   * Two drains at the same time can wait for each other: a pod of one group holds up the first and needs the node of
   * the second, and with another group it is the other way round. No group shows that alone.
   */
  #searchDeadlocks(candidates: Searched[], likelyOnly: boolean): Searched[][] {
    const { model } = this.#options;
    const found: Searched[][] = [];
    // More than two drains can form longer circles.
    const all = candidates.length < 2 ? [] : [candidates];
    for (const members of model.parallelDrains > 2 ? all : subsets(candidates, 2)) {
      if (this.#isDone()) break;
      const groups = members.map(({ group }) => group);
      const deadlock = join(groups);
      const { search, result } = this.#search(deadlock, likelyOnly, this.#allowance.half());
      if (!result.complete) this.#leaveOpen(deadlock, 'blocked-drains');
      const known = members.flatMap(({ ways }) => ways.filter(isStuckDrain).map(({ events }) => events));
      const ways = result.ways.filter(
        (way) => isStuckDrain(way) && way.events < Math.min(...known, Infinity),
      );
      if (ways.length === 0) continue;
      this.#outcome.found.push({ search, ways, unlikely: false, blockedDrain: true, deadlock });
      for (const member of members) {
        const verdict = new JointVerdict(member);
        verdict.add(search, result, groups);
        this.#accept(verdict);
      }
      found.push(members);
    }
    return found;
  }

  /** Groups that hold up a drain as soon as another drained node stays closed. */
  #latentBlockers(likelyOnly: boolean): Searched[] {
    const closing = closingModel(this.#options.model);
    if (!closing || this.#searched.length < 2) return [];
    return this.#searched.filter(({ group }) => {
      if (this.#isDone()) return false;
      const { result } = this.#search(group, likelyOnly, this.#allowance.half(), closing);
      return !result.complete || result.ways.some(isStuckDrain);
    });
  }

  /** Returns the rest of a group when one of its workloads cannot start. */
  #searchGroup(group: Manifests, likelyOnly: boolean): Manifests | null {
    const parts = splitGroups(group, this.#nodes, this.#options.model, true);
    const allowance = parts.length > 1 ? this.#allowance.half() : this.#allowance;
    const { search, result } = this.#search(group, likelyOnly, allowance);
    if (result.cannotStart) {
      const { stepper, state } = result.cannotStart;
      const workload = blamed(result.cannotStart);
      this.#outcome.blocked.push({ workload, stepper, state });
      return without(group, workload);
    }
    this.#outcome.found.push({ search, ways: result.ways, unlikely: false });
    this.#searched.push({ group, ways: result.ways });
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
    model = this.#options.model,
  ): { search: GroupSearch; result: GroupResult } {
    this.#hooks.onGroup?.(namesOf(group), this.#outcome.states);
    const search = new GroupSearch(group, this.#nodes, { model, likelyOnly, allowance });
    const result = search.run(this.#hooks.stopAtFirst);
    this.#outcome.states += search.states;
    this.#outcome.transitions += search.transitions;
    for (const service of result.downServices) {
      if (!this.#outcome.downServices.includes(service)) this.#outcome.downServices.push(service);
    }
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

/** For groups that hold up a drain only next to a drained node that stays closed; `null` when there is none. */
function closingModel(model: ModelOptions): ModelOptions | null {
  if (model.parallelDrains < 2 || model.drainedNodes === 'stay') return null;
  return { ...model, drainedNodes: 'stay' };
}

/** The groups that a run would search in pairs, because two drains at the same time can wait for each other. */
export function listLatentBlockers(
  groups: Manifests[],
  nodes: NodeSpec[],
  { model, placement }: SearchOptions,
  allowance: Allowance,
): Manifests[] {
  const closing = closingModel(model);
  if (!closing) return [];
  return groups.filter((group) => {
    const search = new GroupSearch(group, nodes, {
      model: closing,
      likelyOnly: placement !== 'any',
      allowance: allowance.half(),
    });
    const { complete, ways } = search.run();
    return !complete || ways.some(isStuckDrain);
  });
}

function blamed({ stepper, state }: { stepper: Stepper; state: State }): Workload {
  return stepper.world.workloads[firstWaiting(stepper, state)]!.spec;
}

/** The workloads that a run would leave out, without the searches. */
export function listBlocked(
  manifests: Manifests,
  nodes: NodeSpec[],
  { model }: SearchOptions,
  allowance: Allowance,
): Workload[] {
  const split = (rest: Manifests, ignoreRoom = false) =>
    rest.workloads.length === 0 ? [] : splitGroups(rest, nodes, model, ignoreRoom);
  const blocked: Workload[] = [];
  const waiting = split(manifests);
  for (let group = waiting.shift(); group; group = waiting.shift()) {
    const { cannotStart, complete } = new GroupSearch(group, nodes, {
      model,
      likelyOnly: false,
      allowance,
    }).start();
    if (cannotStart) {
      const workload = blamed(cannotStart);
      blocked.push(workload);
      waiting.push(...split(without(group, workload)));
    } else if (!complete) {
      const parts = split(group, true);
      if (parts.length > 1) waiting.push(...parts);
    }
  }
  return blocked;
}

/** Whether a pod can stay without a node although some nodes are open. */
function needsClosedNode(group: Manifests, nodes: NodeSpec[], options: ModelOptions): boolean {
  const { constrainedPlacement, rules } = compileWorld(group, nodes, options);
  const closed = options.nodesReturn && options.drainedNodes === 'return' ? options.parallelDrains : Infinity;
  return (
    constrainedPlacement ||
    rules.some(({ allowedNodes }) => allowedNodes.reduce((sum, own) => sum + own, 0) <= closed)
  );
}

export function namesOf({ workloads }: Manifests): string[] {
  return workloads.map(({ kind, title }) => `${kind}/${title}`);
}
