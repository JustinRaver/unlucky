import { setTarget } from './events.ts';
import { readyEndpoints } from './goals.ts';
import { settledStates } from './initial.ts';
import { Phase, type State, Word } from './state.ts';
import { Stepper } from './stepper.ts';
import { kindOf, type ModelWorkload, type WorldBefore } from './world.ts';

/** One moment: the new manifests replace the old ones. */
export interface Change {
  before: State;
  after: State;
  /** Pods that go with their workload, as they were before. */
  victims: number[];
}

export interface AppliedChange {
  /** One for each state in which the old cluster can be. */
  changes: Change[];
  /** Services without enough ready pods both before and after that moment, so nothing can take them down. */
  downServices: ReadonlySet<number>;
  complete: boolean;
}

/** Starts from every state in which the cluster of the old manifests can come to rest, and applies the new ones. */
export function applyChange(
  stepper: Stepper,
  old: WorldBefore,
  mayContinue: (states: number) => boolean,
): AppliedChange {
  const oldStepper = new Stepper(old.world);
  oldStepper.filter = { ...stepper.filter };
  const { states, complete } = settledStates(oldStepper, mayContinue);
  const downServices = new Set<number>();
  const changes = states.map((state) => {
    const before = translate(stepper, oldStepper, old, state);
    const after = apply(stepper, old, before);
    stepper.world.services.forEach((service, index) => {
      const known = old.world.services[old.services[index]!];
      const wasUp = known && readyEndpoints(oldStepper, state, known) >= service.minReady;
      if (!wasUp && readyEndpoints(stepper, after, service) < service.minReady) downServices.add(index);
    });
    return { before, after, victims: [...stepper.victims] };
  });
  return { changes, downServices, complete };
}

/** A state of the old world in the numbers of the new one. */
export function translate(stepper: Stepper, oldStepper: Stepper, old: WorldBefore, state: State): State {
  const { world, codec } = stepper;
  const { layout } = codec;
  const from = oldStepper.codec;
  const before = stepper.newState();
  world.nodes.forEach((_, node) => {
    before.head[layout.node + node] = state.head[from.layout.node + node]!;
  });
  for (const workload of old.world.workloads) {
    const at = stepper.offset(world.workloads[old.workloads[workload.index]!]!);
    const source = oldStepper.offset(workload);
    before.head[at + Word.Replicas] = state.head[source + Word.Replicas]!;
    before.head[at + Word.Spec] = state.head[source + Word.Spec]!;
    before.head[at + Word.Spec + world.revisions] = state.head[source + Word.Spec + old.world.revisions]!;
  }
  // The eviction API takes no status that belongs to older rules, so a budget with new ones allows nothing yet.
  old.budgets.forEach((budget, index) => {
    if (budget < 0) return;
    for (let word = 0; word < layout.budgetSize; word++) {
      before.head[layout.budget + index * layout.budgetSize + word] =
        state.head[from.layout.budget + budget * layout.budgetSize + word]!;
    }
  });
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const { workload, ordinal } = old.world.kinds[from.kind(pod)]!;
    const owner = world.workloads[old.workloads[workload]!]!;
    const kind = kindOf(owner, 0, owner.spec.deletedKind ? 0 : ordinal);
    before.add(codec.pack(kind, from.node(pod), from.phase(pod)));
  }
  before.sortPods();
  return before;
}

/** The victims of the stepper are the pods that go with their workload. */
export function apply(stepper: Stepper, old: WorldBefore, before: State): State {
  const { world, codec, current } = stepper;
  current.copyFrom(before);
  const next = stepper.begin();
  for (const workload of world.workloads) {
    const at = stepper.offset(workload);
    const { spec } = workload;
    const known = old.world.workloads[old.workloads.indexOf(workload.index)]?.spec;
    if (spec.deletedKind) {
      next.head.fill(0, at, at + codec.layout.workloadSize);
      for (const pod of before.pods.slice(0, before.count)) {
        if (stepper.workloadOf(pod) === workload) stepper.terminate(next, pod);
      }
      continue;
    }
    if (!known && spec.kind === 'Pod') next.add(codec.pack(workload.firstKind, -1, Phase.Unscheduled));
    next.head[at + Word.Replicas] = sizeAfter(workload, known, next.head[at + Word.Replicas]!);
    if (spec.kind === 'ReplicaSet') next.head[at + Word.Spec] = next.head[at + Word.Replicas]!;
    // The controller starts no rollout as long as the Deployment is paused.
    if (spec.oldTemplate && !spec.paused) setTarget(next, at, workload, 1);
  }
  stepper.settle(next);
  const after = stepper.newState();
  after.copyFrom(next);
  after.sortPods();
  return after;
}

/**
 * `kubectl apply` writes the number of the manifest. Without one it leaves the number alone, unless the old manifest
 * had one: then it takes the field away, and the default of the API server is 1.
 */
function sizeAfter({ spec }: ModelWorkload, old: ModelWorkload['spec'] | undefined, now: number): number {
  if (spec.replicasInManifest || !old) return spec.replicas;
  return old.replicasInManifest ? 1 : now;
}
