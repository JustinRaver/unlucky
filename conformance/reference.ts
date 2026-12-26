import { NodeFlag, Phase, type State, Word } from '../src/model/state.ts';
import { apply as applyChange, translate } from '../src/model/change.ts';
import type { Stepper } from '../src/model/stepper.ts';
import { isExternal, Step } from '../src/model/steps.ts';
import { readyEndpoints } from '../src/model/goals.ts';
import { type Snapshot, snapshotOfModel } from '../src/replay/snapshot.ts';
import type { ClusterEvent } from './generate.ts';
import { oneByOne, withEarlyQuota, withOldAvailability } from './repeat.ts';

const isReturn = ({ kind }: ClusterEvent) => kind === 'node-back';

export function endpointLine(service: string, ready: number): string {
  return `Service/${service} has ${ready} ready endpoints`;
}

/** What a ReplicaSet of a Deployment has to have: how a rollout goes on depends on it, but no pod may show it. */
export function sizeLine(deployment: string, revision: number, size: number): string {
  return `Deployment/${deployment} version ${revision} wants ${size}`;
}

/** Follows all the states that the model allows for a cluster of which only the settled states are seen. */
export class Reference {
  readonly stepper: Stepper;
  /** The states that fit to everything seen so far. */
  possible: State[];
  /**
   * A machine comes back only when the scenario says so. Then all that are down do, but maybe one after the other, and
   * the controllers go on in between.
   */
  #isReturning = false;
  readonly #maxStates: number;
  readonly #showsSizes: boolean;

  /** With `showsSizes` a snapshot has the sizes of the ReplicaSets, too. */
  constructor(stepper: Stepper, maxStates: number, showsSizes = false) {
    this.stepper = stepper;
    this.#maxStates = maxStates;
    this.#showsSizes = showsSizes;
    this.possible = [this.#beforeStart()];
  }

  /** Returns the settled states, or `null` when there are too many states to list them all. */
  settle(): State[] | null {
    const { stepper } = this;
    stepper.filter = { events: false, controllersFirst: !stepper.world.options.races, preferredNodes: false };
    const seen = new Set<string>();
    const queue: State[] = [];
    const arrive = (state: State) => {
      state.sortPods();
      const key = `${state.head.join()}|${state.pods.subarray(0, state.count).join()}`;
      if (seen.has(key)) return;
      seen.add(key);
      queue.push(state);
    };
    this.possible.forEach(arrive);
    const settled: State[] = [];
    for (let state = queue.pop(); state; state = queue.pop()) {
      if (seen.size > this.#maxStates) return null;
      stepper.current.copyFrom(state);
      let moves = 0;
      stepper.expand((step) => {
        if (isExternal(step) || (step === Step.NodeBack && !this.#isReturning)) return;
        moves++;
        arrive(this.#copy(stepper.next));
      });
      if (moves === 0) settled.push(state);
    }
    this.possible = settled;
    return settled;
  }

  /**
   * The settled states after an event when the controller of these budgets sleeps until one of their pods changes, or
   * `null` when there are too many. A new size alone does not wake it up: disruption.go watches pods and budgets.
   */
  settleWithOldBudgets(before: State[], event: ClusterEvent, budgets: number[]): Snapshot[] | null {
    const { stepper } = this;
    const { budget: at, budgetSize } = stepper.codec.layout;
    const podsOf = (state: State, budget: number) =>
      Array.from(state.pods.subarray(0, state.count))
        .filter((pod) => stepper.world.budgets[budget]!.kinds[stepper.codec.kind(pod)] === 1)
        .sort((a, b) => a - b)
        .join();
    const seen = new Set<string>();
    const queue: { state: State; asleep: number[] }[] = [];
    const arrive = (from: State, state: State, sleeping: number[]) => {
      const asleep = sleeping.filter((budget) => podsOf(from, budget) === podsOf(state, budget));
      for (const budget of asleep) {
        const status = at + budget * budgetSize;
        for (let word = status; word < status + budgetSize; word++) state.head[word] = from.head[word]!;
      }
      state.sortPods();
      const key = `${state.head.join()}|${state.pods.subarray(0, state.count).join()}|${asleep.join()}`;
      if (seen.has(key)) return;
      seen.add(key);
      queue.push({ state, asleep });
    };
    for (const state of before) for (const next of this.#after(state, event)) arrive(state, next, budgets);
    stepper.filter = { events: false, controllersFirst: false, preferredNodes: false };
    const settled: Snapshot[] = [];
    for (let entry = queue.pop(); entry; entry = queue.pop()) {
      if (seen.size > this.#maxStates) return null;
      const { state, asleep } = entry;
      stepper.current.copyFrom(state);
      let moves = 0;
      stepper.expand((step, subject) => {
        if (isExternal(step) || (step === Step.NodeBack && !isReturn(event))) return;
        if (step === Step.SyncBudget && asleep.includes(subject)) return;
        moves++;
        arrive(state, this.#copy(stepper.next), asleep);
      });
      if (moves === 0) settled.push(this.#snapshotWithOldBudgets(state, asleep));
    }
    return settled;
  }

  #snapshotWithOldBudgets(state: State, asleep: number[]): Snapshot {
    const { world, codec } = this.stepper;
    const { budget: at, budgetSize } = codec.layout;
    const old = asleep.map((budget) => [
      `PodDisruptionBudget/${world.budgets[budget]!.spec.title} allows `,
      state.head[at + budget * budgetSize]!,
    ]);
    return this.snapshot(state)
      .map((line) => {
        const own = old.find(([start]) => line.startsWith(String(start)));
        return own ? own.join('') : line;
      })
      .sort();
  }

  /** The settled states after an event when the pods that one step of a controller deletes go one after the other. */
  settleOneByOne(before: State[], event: ClusterEvent): Snapshot[] | null {
    const starts = this.#startsAfter(before, event).map(([, state]) => state);
    return this.#snapshots(oneByOne(this.stepper.world, starts, this.#maxStates, isReturn(event)));
  }

  /** The same when a quota has room for new pods before their controller notices that the old ones are gone. */
  settleWithEarlyQuota(before: State[], event: ClusterEvent): Snapshot[] | null {
    const starts = this.#startsAfter(before, event).map(([, state]) => state);
    return this.#snapshots(withEarlyQuota(this.stepper.world, starts, this.#maxStates, isReturn(event)));
  }

  /** The same when a Deployment still counts pods as available that are not any more. */
  settleWithOldAvailability(before: State[], event: ClusterEvent): Snapshot[] | null {
    const starts = this.#startsAfter(before, event);
    return this.#snapshots(withOldAvailability(this.stepper.world, starts, this.#maxStates, isReturn(event)));
  }

  #startsAfter(before: State[], event: ClusterEvent): [before: State, after: State][] {
    const states =
      event.kind === 'node-back' ? before.map((state) => this.#withoutStopping(state, event.nodes)) : before;
    return states.flatMap((state) => this.#after(state, event).map((next): [State, State] => [state, next]));
  }

  #snapshots(states: State[] | null): Snapshot[] | null {
    return states && states.map((state) => this.snapshot(state));
  }

  /** Keeps the states that look like the cluster. */
  keep(seen: Snapshot): number {
    const text = seen.join('\n');
    this.possible = this.possible.filter((state) => this.snapshot(state).join('\n') === text);
    return this.possible.length;
  }

  /** What a settled cluster shows of a state, with the ready endpoints of its services. */
  snapshot(state: State): Snapshot {
    const endpoints = this.stepper.world.services.map((service) =>
      endpointLine(service.spec.name, readyEndpoints(this.stepper, state, service)),
    );
    return [...snapshotOfModel(this.stepper, state), ...endpoints, ...this.#sizes(state)].sort();
  }

  #sizes(state: State): Snapshot {
    if (!this.#showsSizes) return [];
    const { world, codec } = this.stepper;
    return world.workloads.flatMap((workload) => {
      if (workload.spec.kind !== 'Deployment') return [];
      const at = codec.offset(workload) + Word.Spec;
      const sizes = Array.from(state.head.subarray(at, at + world.revisions));
      return sizes.flatMap((size, revision) =>
        size > 0 ? [sizeLine(workload.spec.title, revision, size)] : [],
      );
    });
  }

  /** The API server did not accept a Pod without a controller, because of a quota or a LimitRange. */
  refuse(name: string): void {
    const isRefused = (pod: number) => {
      const { spec } = this.stepper.workloadOf(pod);
      return spec.kind === 'Pod' && spec.name === name;
    };
    for (const state of this.possible) {
      for (let i = state.count - 1; i >= 0; i--) if (isRefused(state.pods[i]!)) state.removeAt(i);
    }
  }

  /** Goes on where the reference of the old manifests stands; the event `apply` comes next. */
  follow({ stepper, possible }: Reference): void {
    const { before } = this.stepper.world;
    this.possible = possible.map((state) => translate(this.stepper, stepper, before!, state));
  }

  apply(event: ClusterEvent): void {
    this.#isReturning = false;
    if (event.kind === 'node-back') this.#completeDeletions(event.nodes);
    this.possible = this.possible.flatMap((state) => this.#after(state, event));
    this.#isReturning = isReturn(event);
  }

  /**
   * In the model a node comes back and completes its deletions at one moment. The driver cannot do both at once: first
   * the old pods go, the cluster settles, and then the node is ready.
   */
  #completeDeletions(nodes: number[]): void {
    this.possible = this.possible.map((state) => this.#withoutStopping(state, nodes));
    this.settle();
  }

  #withoutStopping(state: State, nodes: number[]): State {
    const { codec } = this.stepper;
    const next = this.#copy(state);
    for (let i = next.count - 1; i >= 0; i--) {
      const pod = next.pods[i]!;
      if (codec.phase(pod) === Phase.Terminating && nodes.includes(codec.node(pod))) next.removeAt(i);
    }
    return next;
  }

  #after(state: State, event: ClusterEvent): State[] {
    const { stepper } = this;
    const { codec, world } = stepper;
    const flag = codec.layout.node;
    const workload = 'workload' in event ? world.workloads[event.workload]! : null;
    const change = (edit: (next: State) => void) => {
      const next = this.#copy(state);
      edit(next);
      stepper.settle(next);
      return [next];
    };
    switch (event.kind) {
      case 'apply':
        return [applyChange(stepper, world.before!, state)];
      case 'drain':
        return change((next) => (next.head[flag + event.node]! |= NodeFlag.Cordoned | NodeFlag.Draining));
      case 'uncordon':
        return change((next) => {
          next.head[flag + event.node]! &= ~(NodeFlag.Cordoned | NodeFlag.Draining);
          for (let i = 0; i < next.count; i++) {
            if (codec.node(next.pods[i]!) === event.node) next.pods[i] = codec.asListed(next.pods[i]!);
          }
        });
      case 'node-failure':
        return change((next) => {
          for (const node of event.nodes) next.head[flag + node]! |= NodeFlag.Down;
        });
      case 'node-back':
        return this.#steps(
          state,
          (step, zone) => step === Step.NodeBack && zone === world.zoneOfNode[event.nodes[0]!],
        );
      case 'rollout':
      case 'bad-rollout': {
        const wanted = event.kind === 'rollout' ? Step.Rollout : Step.BadRollout;
        return this.#steps(state, (step, subject) => step === wanted && subject === workload!.index);
      }
      case 'revert':
        return this.#steps(state, (step, subject) => step === Step.Revert && subject === workload!.index);
      case 'scale':
        return change((next) => {
          const at = codec.offset(workload!);
          next.head[at + Word.Replicas] = event.replicas;
          if (workload!.spec.kind === 'ReplicaSet') next.head[at + Word.Spec] = event.replicas;
        });
      case 'crash': {
        const crashed = this.#steps(
          state,
          (step, pod) => step === Step.Crash && stepper.workloadOf(pod) === workload,
        );
        return crashed.length > 0 ? crashed : [state];
      }
    }
  }

  #steps(state: State, isWanted: (step: Step, subject: number) => boolean): State[] {
    const { stepper } = this;
    stepper.filter = { events: true, controllersFirst: false, preferredNodes: false };
    stepper.current.copyFrom(state);
    const found: State[] = [];
    stepper.expand((step, subject) => {
      if (isWanted(step, subject)) found.push(this.#copy(stepper.next));
    });
    return found;
  }

  /** The number that the next version of a workload gets, or the version that a revert goes back to. */
  nextRevision(event: ClusterEvent & { workload: number }): number | null {
    const { codec, world } = this.stepper;
    const [state] = this.#after(this.possible[0]!, event);
    return state ? state.head[codec.offset(world.workloads[event.workload]!) + Word.Target]! : null;
  }

  /** The objects exist, but no controller has looked at them. */
  #beforeStart(): State {
    const { stepper } = this;
    const { world, codec } = stepper;
    const state = stepper.newState();
    world.nodes.forEach((node, index) => {
      if (node.unschedulable) state.head[codec.layout.node + index] = NodeFlag.Cordoned;
    });
    for (const { spec, index, firstKind } of world.workloads) {
      const at = codec.offset(world.workloads[index]!);
      state.head[at + Word.Replicas] = spec.replicas;
      if (spec.kind === 'Pod') state.add(codec.pack(firstKind, -1, Phase.Unscheduled));
      if (spec.kind === 'ReplicaSet') state.head[at + Word.Spec] = spec.replicas;
    }
    stepper.settle(state);
    return state;
  }

  #copy(state: State): State {
    const copy = this.stepper.newState();
    copy.copyFrom(state);
    return copy;
  }
}
