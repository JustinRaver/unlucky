import { Phase, State } from '../src/model/state.ts';
import { Stepper } from '../src/model/stepper.ts';
import { isExternal, Step } from '../src/model/steps.ts';
import { kindOf, type ModelWorkload, type World } from '../src/model/world.ts';

/**
 * Races between controllers that the model leaves out. Each function lists the settled states after an event with one
 * of them, or returns `null` when there are too many states. See "Known differences" in docs/MODEL.md.
 */

type Arrive = (state: State, memory: number[]) => void;

/** Visits all states, each with what the race has to remember; `follow` says whether nothing is left to do. */
function explore(
  starts: [state: State, memory: number[]][],
  maxStates: number,
  follow: (state: State, memory: number[], arrive: Arrive) => boolean,
): State[] | null {
  const seen = new Set<string>();
  const queue: [State, number[]][] = [];
  const arrive: Arrive = (state, memory) => {
    state.sortPods();
    const key = `${state.head.join()}|${state.pods.subarray(0, state.count).join()}|${memory.join()}`;
    if (seen.has(key)) return;
    seen.add(key);
    queue.push([copyOf(state), memory]);
  };
  for (const [state, memory] of starts) arrive(state, memory);
  const settled: State[] = [];
  for (let entry = queue.pop(); entry; entry = queue.pop()) {
    if (seen.size > maxStates) return null;
    if (follow(...entry, arrive)) settled.push(entry[0]);
  }
  return settled;
}

function copyOf(state: State): State {
  const copy = new State(state.head.length);
  copy.copyFrom(state);
  return copy;
}

/** Everything that happens by itself; returns the number of steps. A machine comes back only after such an event. */
function expand(
  stepper: Stepper,
  state: State,
  isReturning: boolean,
  visit: (step: Step, subject: number, detail: number) => void,
) {
  let steps = 0;
  stepper.filter = { events: false, controllersFirst: false, preferredNodes: false };
  stepper.current.copyFrom(state);
  stepper.expand((step, subject, detail) => {
    if (isExternal(step) || (step === Step.NodeBack && !isReturning)) return;
    steps++;
    visit(step, subject, detail);
  });
  return steps;
}

/**
 * The pods that one step of a controller deletes go one after the other, with all other steps in between. For the
 * scheduler a stopping pod does not count in a topology spread, so the place that a new pod may take depends on how
 * many are stopping already. The memory holds the pods that still have to go.
 */
export function oneByOne(
  world: World,
  starts: State[],
  maxStates: number,
  isReturning = false,
): State[] | null {
  const stepper = new Stepper(world);
  const { codec } = stepper;
  const sorted = (pods: number[]) => pods.toSorted((a, b) => a - b);
  return explore(
    starts.map((state) => [state, []]),
    maxStates,
    (state, leaving, arrive) => {
      for (const pod of new Set(leaving)) {
        const next = copyOf(state);
        stepper.terminate(next, pod);
        stepper.settle(next);
        arrive(next, leaving.toSpliced(leaving.indexOf(pod), 1));
      }
      const steps = expand(stepper, state, isReturning, (step, subject, detail) => {
        const victims = sorted(stepper.victims);
        if (leaving.length === 0) {
          arrive(stepper.next, []);
          if (victims.length < 2) return;
          const next = copyOf(state);
          // A preemption reserves the node before the first victim goes.
          if (step === Step.Preempt)
            next.pods[next.indexOf(subject)] = codec.pack(codec.kind(subject), detail, Phase.Unscheduled);
          arrive(next, victims);
        } else if (victims.length === 0) {
          if (holds(stepper.next, leaving)) arrive(stepper.next, leaving);
        } else if (step === Step.TaintEviction && leaving.every((pod) => codec.node(pod) !== subject)) {
          arrive(state, sorted([...leaving, ...victims]));
        }
      });
      return steps + leaving.length === 0;
    },
  );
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

/**
 * The quota controller has a cache of its own, so a quota can have room again before the controller of a stopped pod
 * notices that this pod is gone. A parallel StatefulSet then creates a pod with another ordinal.
 */
export function withEarlyQuota(
  world: World,
  starts: State[],
  maxStates: number,
  isReturning = false,
): State[] | null {
  const stepper = new EarlyQuota(world);
  return explore(
    starts.map((state) => [state, []]),
    maxStates,
    (state, _, arrive) => expand(stepper, state, isReturning, () => arrive(stepper.next, [])) === 0,
  );
}

class EarlyQuota extends Stepper {
  override quotaRoom(state: State, workload: ModelWorkload, revision?: number): number {
    const left = copyOf(state);
    for (let i = left.count - 1; i >= 0; i--) {
      if (this.codec.phase(left.pods[i]!) === Phase.Terminating) left.removeAt(i);
    }
    return super.quotaRoom(left, workload, revision);
  }
}

/**
 * A Deployment takes the number of available pods from the status of its ReplicaSets, which can still count a pod that
 * is not available any more. The memory holds what such a status says too much, for each kind of pod.
 */
export function withOldAvailability(
  world: World,
  starts: [before: State, after: State][],
  maxStates: number,
  isReturning = false,
): State[] | null {
  const stepper = new OldAvailability(world);
  const deployments = world.workloads.filter(({ spec }) => spec.kind === 'Deployment');
  const available = (state: State) => {
    const amounts = new Array<number>(world.kinds.length).fill(0);
    for (const workload of deployments) {
      stepper.countAvailable(state, workload).forEach((amount, revision) => {
        amounts[kindOf(workload, revision)] = amount;
      });
    }
    return amounts;
  };
  /** The status changes at once, or stays as it was when a pod was lost. */
  const follow = (before: State, excess: number[], next: State, arrive: Arrive) => {
    const [old, now] = [available(before), available(next)];
    const kept = now.map((amount, kind) => Math.max(0, old[kind]! + excess[kind]! - amount));
    const lost = now.some((amount, kind) => amount < old[kind]!);
    arrive(next, lost || excess.some((amount) => amount > 0) ? kept : excess);
  };
  const none = new Array<number>(world.kinds.length).fill(0);
  const first: [State, number[]][] = [];
  for (const [before, after] of starts) {
    first.push([after, none]);
    follow(before, none, after, (state, excess) => first.push([state, excess]));
  }
  return explore(first, maxStates, (state, excess, arrive) => {
    excess.forEach((amount, kind) => {
      if (amount > 0) arrive(state, excess.with(kind, 0));
    });
    stepper.excess = excess;
    const steps = expand(stepper, state, isReturning, () => follow(state, excess, stepper.next, arrive));
    return steps === 0 && excess.every((amount) => amount === 0);
  });
}

class OldAvailability extends Stepper {
  excess: number[] = [];

  override availablePods(state: State, workload: ModelWorkload): number[] {
    return this.countAvailable(state, workload).map(
      (amount, revision) => amount + this.excess[kindOf(workload, revision)]!,
    );
  }

  countAvailable(state: State, workload: ModelWorkload): number[] {
    return super.availablePods(state, workload);
  }
}
