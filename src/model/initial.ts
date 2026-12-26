import { applyChange, type AppliedChange } from './change.ts';
import { NodeFlag, Phase, type State, Word } from './state.ts';
import type { Stepper } from './stepper.ts';
import { Step } from './steps.ts';
import { kindOf } from './world.ts';

export interface InitialStates {
  /** States in which every pod runs and is ready; canonical, unless a change leads to them. */
  states: State[];
  /**
   * When no state is ready: one from which the scheduler gets no further, in which as many workloads as possible, in
   * the order of the manifests, have all their pods. So the next one is to blame: with these it cannot start.
   */
  stuck: State | null;
  /** False when `mayContinue` ended the enumeration. */
  complete: boolean;
  /** Set when a change leads to these states; then not every pod runs in them. */
  change?: AppliedChange;
}

/**
 * Starts from an empty cluster and lets the scheduler place all pods in every order, because the day may
 * begin with any placement that the scheduler could have made. An autoscaled workload may have any size.
 */
export function initialStates(
  stepper: Stepper,
  mayContinue: (states: number) => boolean = () => true,
): InitialStates {
  const { before } = stepper.world;
  if (!before) {
    const { states, waiting, complete } = placeAll(stepper, mayContinue);
    return { states, stuck: states.length === 0 ? furthest(stepper, waiting) : null, complete };
  }
  const change = applyChange(stepper, before, mayContinue);
  const states = new Map(change.changes.map(({ after }) => [keyOf(after), after]));
  return { states: [...states.values()], stuck: null, complete: change.complete, change };
}

/** Like a cluster that runs already: when no placement has room for all pods, some of them wait. */
export function settledStates(
  stepper: Stepper,
  mayContinue: (states: number) => boolean,
): Pick<InitialStates, 'states' | 'complete'> {
  const { states, waiting, complete } = placeAll(stepper, mayContinue);
  if (states.length > 0) return { states, complete };
  const settled = waiting
    .filter((state) => isInOrder(stepper, state))
    .map((state) => withoutLaterPods(stepper, state));
  return { states: [...new Map(settled.map((state) => [keyOf(state), state])).values()], complete };
}

/** Whether no pod of an ordered StatefulSet has a node while an earlier one waits: it would not exist yet. */
function isInOrder(stepper: Stepper, state: State): boolean {
  const { codec, world } = stepper;
  const pods = Array.from(state.pods.subarray(0, state.count)).filter((pod) => {
    const { spec } = stepper.workloadOf(pod);
    return spec.kind === 'StatefulSet' && !spec.parallel;
  });
  const isWaiting = (pod: number) => codec.phase(pod) === Phase.Unscheduled;
  const ordinalOf = (pod: number) => world.kinds[codec.kind(pod)]!.ordinal;
  return pods.every(
    (pod) =>
      isWaiting(pod) ||
      pods.every(
        (other) =>
          !isWaiting(other) ||
          stepper.workloadOf(other) !== stepper.workloadOf(pod) ||
          ordinalOf(other) > ordinalOf(pod),
      ),
  );
}

/** An ordered StatefulSet creates no pod as long as an earlier one waits for a node. */
function withoutLaterPods(stepper: Stepper, state: State): State {
  const { codec, world } = stepper;
  const left = stepper.newState();
  left.copyFrom(state);
  const waits = (pod: number) => codec.phase(pod) === Phase.Unscheduled;
  const pods = Array.from(state.pods.subarray(0, state.count));
  const ordinalOf = (pod: number) => world.kinds[codec.kind(pod)]!.ordinal;
  for (const pod of pods) {
    const { spec } = stepper.workloadOf(pod);
    if (spec.kind !== 'StatefulSet' || spec.parallel || !waits(pod)) continue;
    const isLater = pods.some(
      (other) =>
        waits(other) &&
        stepper.workloadOf(other) === stepper.workloadOf(pod) &&
        ordinalOf(other) < ordinalOf(pod),
    );
    if (isLater) left.removeAt(left.indexOf(pod));
  }
  stepper.settle(left);
  codec.canonicalize(left);
  return left;
}

/** `waiting` has the states in which the scheduler gets no further. */
function placeAll(stepper: Stepper, mayContinue: (states: number) => boolean) {
  const ready = new Map<string, State>();
  const waiting = new Map<string, State>();
  let visited = 0;
  const goOn = () => mayContinue(++visited);
  for (const replicas of combinations(stepper.world.workloads.map((workload) => workload.replicaChoices))) {
    const outcome = place(stepper, emptyCluster(stepper, replicas), goOn);
    if (!outcome.complete) return { states: [...ready.values()], waiting: [], complete: false };
    for (const [states, known] of [
      [outcome.placed, ready],
      [outcome.waiting, waiting],
    ] as const) {
      for (const state of states) {
        finishStart(stepper, state);
        known.set(keyOf(state), state);
      }
    }
  }
  return { states: [...ready.values()], waiting: [...waiting.values()], complete: true };
}

/** One after the other, because a few autoscalers with wide limits already have millions. */
function* combinations(choices: number[][]): Generator<number[]> {
  const [first, ...rest] = choices;
  if (!first) {
    yield [];
    return;
  }
  for (const option of first) for (const tail of combinations(rest)) yield [option, ...tail];
}

function emptyCluster(stepper: Stepper, replicas: number[]): State {
  const { world, codec } = stepper;
  const state = stepper.newState();
  world.nodes.forEach((node, index) => {
    if (node.unschedulable) state.head[codec.layout.node + index] = NodeFlag.Cordoned;
  });
  for (const workload of world.workloads) {
    const at = stepper.offset(workload);
    const count = replicas[workload.index]!;
    state.head[at + Word.Replicas] = count;
    if (workload.spec.kind === 'DaemonSet') continue;
    state.head[at + Word.Spec] = count;
    state.head[at + Word.Spec + world.revisions] = count;
    // The order in which a quota lets pods in matters only later, so here they all come at once.
    const accepted = Math.min(count, stepper.quotaRoom(state, workload));
    for (let pod = 0; pod < accepted; pod++) {
      const ordinal = workload.spec.kind === 'StatefulSet' ? pod : 0;
      state.add(codec.pack(kindOf(workload, 0, ordinal), -1, Phase.Unscheduled));
    }
  }
  return state;
}

function place(
  stepper: Stepper,
  start: State,
  mayContinue: () => boolean,
): { placed: State[]; waiting: State[]; complete: boolean } {
  const { codec, current } = stepper;
  const { filter } = stepper;
  const seen = new Set<string>();
  const queue = [start];
  const placed: State[] = [];
  const waiting: State[] = [];
  let complete = true;
  for (let state = queue.pop(); state; state = queue.pop()) {
    if (!mayContinue()) {
      complete = false;
      break;
    }
    current.copyFrom(state);
    current.sortPods();
    let moves = 0;
    stepper.filter = { events: false, controllersFirst: true, preferredNodes: filter.preferredNodes };
    stepper.expand((step) => {
      if (step !== Step.Schedule && step !== Step.SyncDaemonSet) return;
      moves++;
      const next = stepper.newState();
      next.copyFrom(stepper.next);
      codec.canonicalize(next);
      const key = keyOf(next);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push(next);
    });
    if (moves > 0) continue;
    (isComplete(stepper, state) ? placed : waiting).push(state);
  }
  stepper.filter = filter;
  return { placed, waiting, complete };
}

function isComplete(stepper: Stepper, state: State): boolean {
  return firstWaiting(stepper, state) < 0;
}

/** Index of the first workload with a pod that has no node or that a quota refused; -1 when all pods run. */
export function firstWaiting({ codec, world }: Stepper, state: State): number {
  return world.workloads.findIndex((workload) => {
    let placed = 0;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      if (world.kinds[codec.kind(pod)]!.workload !== workload.index) continue;
      if (codec.phase(pod) === Phase.Unscheduled) return true;
      placed++;
    }
    const isDaemonSet = workload.spec.kind === 'DaemonSet';
    return !isDaemonSet && placed < state.head[codec.offset(workload) + Word.Replicas]!;
  });
}

function furthest(stepper: Stepper, states: State[]): State | null {
  const progress = states.map((state) => firstWaiting(stepper, state));
  return states[progress.indexOf(Math.max(...progress))] ?? null;
}

function finishStart(stepper: Stepper, state: State): void {
  const { codec } = stepper;
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    if (codec.phase(pod) !== Phase.Unscheduled) state.pods[i] = codec.withPhase(pod, Phase.Available);
  }
  stepper.settle(state);
  codec.canonicalize(state);
}

function keyOf(state: State): string {
  return `${state.head.join()}|${state.pods.subarray(0, state.count).join()}`;
}
