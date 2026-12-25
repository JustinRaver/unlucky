import { NodeFlag, Phase, type State, Word } from './state.ts';
import type { Stepper } from './stepper.ts';
import { Step } from './steps.ts';
import { kindOf, type ModelWorkload } from './world.ts';

export interface InitialStates {
  /** Canonical states in which every pod runs and is ready. */
  states: State[];
  /** A state from which the scheduler cannot place the rest of the pods, when there is no other. */
  stuck: State | null;
  /** False when `mayContinue` ended the enumeration. */
  complete: boolean;
}

/**
 * Starts from an empty cluster and lets the scheduler place all pods in every order, because the day may
 * begin with any placement that the scheduler could have made. An autoscaled workload may have any size.
 */
export function initialStates(
  stepper: Stepper,
  mayContinue: (states: number) => boolean = () => true,
): InitialStates {
  const ready = new Map<string, State>();
  let stuck: State | null = null;
  let visited = 0;
  const goOn = () => mayContinue(++visited);
  for (const replicas of combinations(stepper.world.workloads.map((workload) => workload.replicaChoices))) {
    const outcome = place(stepper, emptyCluster(stepper, replicas), goOn);
    if (!outcome.complete) return { states: [...ready.values()], stuck: null, complete: false };
    for (const state of outcome.placed) {
      finishStart(stepper, state);
      ready.set(keyOf(state), state);
    }
    if (outcome.placed.length === 0) stuck ??= outcome.stuck;
  }
  return { states: [...ready.values()], stuck: ready.size === 0 ? stuck : null, complete: true };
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
): { placed: State[]; stuck: State | null; complete: boolean } {
  const { codec, current } = stepper;
  const { filter } = stepper;
  const seen = new Set<string>();
  const queue = [start];
  const placed: State[] = [];
  let stuck: State | null = null;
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
    if (isComplete(stepper, state)) placed.push(state);
    else stuck ??= state;
  }
  stepper.filter = filter;
  return { placed, stuck, complete };
}

function isComplete({ codec, world }: Stepper, state: State): boolean {
  for (let i = 0; i < state.count; i++) if (codec.phase(state.pods[i]!) === Phase.Unscheduled) return false;
  return world.workloads.every((workload: ModelWorkload) => {
    if (workload.spec.kind === 'DaemonSet') return true;
    let pods = 0;
    for (let i = 0; i < state.count; i++) {
      if (world.kinds[codec.kind(state.pods[i]!)]!.workload === workload.index) pods++;
    }
    return pods === state.head[codec.offset(workload) + Word.Replicas];
  });
}

function finishStart(stepper: Stepper, state: State): void {
  const { codec } = stepper;
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    state.pods[i] = codec.withPhase(pod, Phase.Available);
  }
  stepper.settle(state);
  codec.canonicalize(state);
}

function keyOf(state: State): string {
  return `${state.head.join()}|${state.pods.subarray(0, state.count).join()}`;
}
