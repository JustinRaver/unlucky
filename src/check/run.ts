import type { Manifests, NodeSpec, Workload } from '../manifest/types.ts';
import { splitGroups } from '../model/groups.ts';
import type { ModelOptions } from '../model/options.ts';
import { Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { Step } from '../model/steps.ts';
import { compileWorld } from '../model/world.ts';
import { isSameProperty, type Property } from '../search/search.ts';
import type { Allowance } from './allowance.ts';
import type { SearchOptions } from './options.ts';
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

interface Searched {
  group: Manifests;
  ways: Way[];
  /** The groups that were joined to this one. */
  members?: Searched[];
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
    const blockers: Searched[] = this.#searched.filter(({ ways }) => ways.some(isStuckDrain));
    blockers.push(...this.#searchDeadlocks(likelyOnly));
    for (const { group: blocker, members } of blockers) {
      for (const other of this.#searched) {
        const { group, ways } = other;
        if (group === blocker || members?.includes(other) || this.#isDone()) continue;
        const { model } = this.#options;
        if (!ways.some(needsDrainDone) && !needsClosedNode(group, this.#nodes, model)) continue;
        const { search, result } = this.#search(join([blocker, group]), likelyOnly, this.#allowance.half());
        if (!result.complete) this.#leaveOpen(group, 'blocked-drains');
        this.#replaceWays(other, [blocker], search, result);
      }
    }
  }

  /**
   * Two drains at the same time can wait for each other: a pod of one group holds up the first and needs the node of
   * the second, and with another group it is the other way round. No group shows that alone. But each of them gets
   * stuck alone when a drained node stays closed, so only groups that do are searched together.
   */
  #searchDeadlocks(likelyOnly: boolean): Searched[] {
    const { model } = this.#options;
    if (model.parallelDrains < 2 || model.drainedNodes === 'stay' || this.#searched.length < 2) return [];
    const closing = { ...model, drainedNodes: 'stay' as const };
    const candidates = this.#searched.filter(({ group }) => {
      if (this.#isDone()) return false;
      const { result } = this.#search(group, likelyOnly, this.#allowance.half(), closing);
      return !result.complete || result.ways.some(isStuckDrain);
    });
    const found: Searched[] = [];
    for (const members of partners(candidates, model.parallelDrains)) {
      if (this.#isDone()) break;
      const group = join(members.map((member) => member.group));
      const { search, result } = this.#search(group, likelyOnly, this.#allowance.half());
      if (!result.complete) this.#leaveOpen(group, 'blocked-drains');
      const known = members.flatMap(({ ways }) => ways.filter(isStuckDrain).map(({ events }) => events));
      const ways = result.ways.filter(
        (way) => isStuckDrain(way) && way.events < Math.min(...known, Infinity),
      );
      if (ways.length === 0) continue;
      this.#outcome.found.push({ search, ways, unlikely: false, blockedDrain: true, deadlock: group });
      members.forEach((member, index) =>
        this.#replaceWays(
          member,
          members.slice(0, index).map((one) => one.group),
          search,
          result,
        ),
      );
      found.push({ group, ways, members });
    }
    return found;
  }

  /** Takes over what a search of several groups says about one of them; `before` are the groups in front of it. */
  #replaceWays(
    { group, ways }: Searched,
    before: Manifests[],
    search: GroupSearch,
    result: GroupResult,
  ): void {
    const own = result.ways.flatMap((way) => {
      const property = propertyOf(way.property, before, group);
      return property ? [{ way, property }] : [];
    });
    const better = own.filter(({ way, property }) => {
      const known = ways.find((other) => isSameProperty(other.property, property));
      const isWrong = known && result.complete && needsDrainDone(known) && known.events < way.events;
      return !known || isWrong || way.events < known.events;
    });
    const isKept = (known: Way) => {
      if (isStuckDrain(known)) return true;
      if (better.some(({ property }) => isSameProperty(property, known.property))) return false;
      const isConfirmed = own.some(({ property }) => isSameProperty(property, known.property));
      return isConfirmed || !result.complete || !needsDrainDone(known);
    };
    ways.splice(0, ways.length, ...ways.filter(isKept));
    if (better.length === 0) return;
    this.#outcome.found.push({
      search,
      ways: better.map(({ way }) => way),
      unlikely: false,
      blockedDrain: true,
    });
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

function join(groups: Manifests[]): Manifests {
  return {
    ...groups[0]!,
    workloads: groups.flatMap(({ workloads }) => workloads),
    services: groups.flatMap(({ services }) => services),
    budgets: groups.flatMap(({ budgets }) => budgets),
    quotas: groups.flatMap(({ quotas }) => quotas),
  };
}

/** Two drains wait for each other because of two groups; more drains can form longer circles. */
function partners(candidates: Searched[], drains: number): Searched[][] {
  if (drains > 2) return candidates.length > 1 ? [candidates] : [];
  return candidates.flatMap((one, index) => candidates.slice(index + 1).map((other) => [one, other]));
}

/** A property of a joint search in the numbers of one of its groups; `null` when it belongs to another one. */
function propertyOf(property: Property, before: Manifests[], own: Manifests): Property | null {
  const shift = (list: 'services' | 'workloads', index: number) => {
    const local = index - before.reduce((sum, group) => sum + group[list].length, 0);
    return local >= 0 && local < own[list].length ? local : null;
  };
  if (property.kind === 'stuck-drain') return null;
  if (property.kind === 'outage') {
    const service = shift('services', property.service);
    return service === null ? null : { kind: 'outage', service };
  }
  const workload = shift('workloads', property.workload);
  return workload === null ? null : { kind: 'stuck-workload', workload };
}

function isStuckDrain({ property }: Way): boolean {
  return property.kind === 'stuck-drain';
}

function needsDrainDone({ trace }: Way): boolean {
  return trace.steps.some(({ step }) => step === Step.DrainDone);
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
