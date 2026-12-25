import { NodeFlag, Phase, type State, Word } from '../src/model/state.ts';
import type { Stepper } from '../src/model/stepper.ts';
import { isExternal, Step } from '../src/model/steps.ts';
import { readyEndpoints } from '../src/model/goals.ts';
import { type Snapshot, snapshotOfModel } from '../src/replay/snapshot.ts';
import type { ClusterEvent } from './generate.ts';

export function endpointLine(service: string, ready: number): string {
  return `Service/${service} has ${ready} ready endpoints`;
}

/** Whether the state still has all these pods, in the same phases. */
function holds(state: State, pods: number[]): boolean {
  const rest = [...pods];
  for (let i = 0; i < state.count; i++) {
    const index = rest.indexOf(state.pods[i]!);
    if (index >= 0) rest.splice(index, 1);
  }
  return rest.length === 0;
}

/** Follows all the states that the model allows for a cluster of which only the settled states are seen. */
export class Reference {
  readonly stepper: Stepper;
  /** The states that fit to everything seen so far. */
  possible: State[];
  readonly #maxStates: number;

  constructor(stepper: Stepper, maxStates: number) {
    this.stepper = stepper;
    this.#maxStates = maxStates;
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
        // A machine comes back only when the scenario says so.
        if (isExternal(step) || step === Step.NodeBack) return;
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
        if (isExternal(step) || step === Step.NodeBack) return;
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

  /**
   * The settled states after an event when the pods that one step of a controller deletes go one after the other, with
   * new pods and placements in between, or `null` when there are too many. For the scheduler a stopping pod does not
   * count in a topology spread, so the place that a new pod may take depends on how many are stopping already.
   */
  settleOneByOne(before: State[], event: ClusterEvent): Snapshot[] | null {
    const { stepper } = this;
    const { possible } = this;
    this.possible = before;
    this.apply(event);
    const starts = this.possible;
    this.possible = possible;

    const seen = new Set<string>();
    const queue: { state: State; leaving: number[] }[] = [];
    const arrive = (state: State, leaving: number[]) => {
      state.sortPods();
      const key = `${state.head.join()}|${state.pods.subarray(0, state.count).join()}|${leaving.join()}`;
      if (seen.has(key)) return;
      seen.add(key);
      queue.push({ state, leaving });
    };
    for (const state of starts) arrive(state, []);
    stepper.filter = { events: false, controllersFirst: false, preferredNodes: false };
    const settled: Snapshot[] = [];
    for (let entry = queue.pop(); entry; entry = queue.pop()) {
      if (seen.size > this.#maxStates) return null;
      const { state, leaving } = entry;
      for (const pod of new Set(leaving)) {
        const next = this.#copy(state);
        stepper.terminate(next, pod);
        stepper.settle(next);
        arrive(next, leaving.toSpliced(leaving.indexOf(pod), 1));
      }
      stepper.current.copyFrom(state);
      let moves = 0;
      stepper.expand((step, subject, detail) => {
        if (isExternal(step) || step === Step.NodeBack) return;
        moves++;
        const victims = [...stepper.victims].sort((a, b) => a - b);
        if (leaving.length > 0) {
          const isOtherNode =
            step === Step.TaintEviction && leaving.every((pod) => stepper.codec.node(pod) !== subject);
          if (victims.length === 0 && holds(stepper.next, leaving)) arrive(this.#copy(stepper.next), leaving);
          else if (victims.length > 0 && isOtherNode)
            arrive(
              this.#copy(state),
              [...leaving, ...victims].sort((a, b) => a - b),
            );
          return;
        }
        arrive(this.#copy(stepper.next), []);
        if (victims.length > 1) arrive(this.#withoutDeletions(state, step, subject, detail), victims);
      });
      if (moves === 0 && leaving.length === 0) settled.push(this.snapshot(state));
    }
    return settled;
  }

  /** What a step does before its first pod goes: a preemption reserves the node for its pod. */
  #withoutDeletions(state: State, step: Step, pod: number, node: number): State {
    const { codec } = this.stepper;
    const next = this.#copy(state);
    if (step === Step.Preempt)
      next.pods[next.indexOf(pod)] = codec.pack(codec.kind(pod), node, Phase.Unscheduled);
    return next;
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
    return [...snapshotOfModel(this.stepper, state), ...endpoints].sort();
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

  apply(event: ClusterEvent): void {
    if (event.kind === 'node-back') this.#completeDeletions(event.nodes);
    this.possible = this.possible.flatMap((state) => this.#after(state, event));
  }

  /**
   * In the model a node comes back and completes its deletions at one moment. The driver cannot do both at once: first
   * the old pods go, the cluster settles, and then the node is ready.
   */
  #completeDeletions(nodes: number[]): void {
    const { codec } = this.stepper;
    this.possible = this.possible.map((state) => {
      const next = this.#copy(state);
      for (let i = next.count - 1; i >= 0; i--) {
        const pod = next.pods[i]!;
        if (codec.phase(pod) === Phase.Terminating && nodes.includes(codec.node(pod))) next.removeAt(i);
      }
      return next;
    });
    this.settle();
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
