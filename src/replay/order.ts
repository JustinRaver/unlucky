import { Refusal } from '../model/scheduler.ts';
import { NodeFlag, Phase, type State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';

/** With `nodeName` a pod has its node from the first moment on; only the model shows it waiting before. */
export function isBoundAtBirth(stepper: Stepper, pod: number): boolean {
  return stepper.classOf(pod).template.nodeName !== null;
}

/**
 * The pods of a first state in an order in which the scheduler can place them: a spread rule, for example, may
 * allow the second pod of a node only when the other nodes have one.
 */
export function placementOrder(stepper: Stepper, target: State): number[] {
  const order = findOrder(stepper, target, true) ?? findOrder(stepper, target, false);
  if (!order) throw new Error('the scheduler cannot place the pods of the first state one after the other');
  return order;
}

/** Whether each StatefulSet gets its pods in the order of their ordinals, and none before one that `waiting` names. */
export function isByOrdinal(stepper: Stepper, order: number[], waiting: number[] = []): boolean {
  const ordinalOf = (pod: number) => stepper.world.kinds[stepper.codec.kind(pod)]!.ordinal;
  const isBefore = (first: number, second: number) =>
    stepper.workloadOf(first) !== stepper.workloadOf(second) || ordinalOf(first) <= ordinalOf(second);
  return order.every(
    (pod, index) =>
      order.slice(0, index).every((other) => isBefore(other, pod)) &&
      waiting.every((other) => isBefore(pod, other)),
  );
}

/**
 * An ordered StatefulSet creates a pod only when the ones before it are ready. But some first states need a past in
 * which one of its pods moved, so an order without this rule counts, too.
 */
function findOrder(stepper: Stepper, target: State, byOrdinal: boolean): number[] | null {
  const { world, codec, scheduler } = stepper;
  const state = stepper.newState();
  world.nodes.forEach((node, index) => {
    if (node.unschedulable) state.head[codec.layout.node + index] = NodeFlag.Cordoned;
  });
  const all = Array.from(target.pods.subarray(0, target.count)).sort((a, b) => a - b);
  const order: number[] = [];
  const ordinalOf = (pod: number) => world.kinds[codec.kind(pod)]!.ordinal;
  const isNext = (pod: number, rest: number[]) => {
    const workload = stepper.workloadOf(pod);
    const before = order.at(-1);
    // They all come to their node together, with their workload.
    if (before !== undefined && isBoundAtBirth(stepper, before) && stepper.workloadOf(before) !== workload) {
      const others = stepper.workloadOf(before);
      if (rest.some((other) => stepper.workloadOf(other) === others)) return false;
    }
    const isOrdered = byOrdinal && workload.spec.kind === 'StatefulSet' && !workload.spec.parallel;
    return (
      !isOrdered ||
      !rest.some((other) => stepper.workloadOf(other) === workload && ordinalOf(other) < ordinalOf(pod))
    );
  };
  const fits = (pod: number) => {
    if (isBoundAtBirth(stepper, pod)) return true;
    scheduler.prepare(state, codec.kind(pod));
    return scheduler.refusal(state, codec.node(pod)) === Refusal.None;
  };
  const failed = new Set<string>();
  const placeRest = (rest: number[]): boolean => {
    if (rest.length === 0) return true;
    if (failed.has(rest.join())) return false;
    for (const pod of new Set(rest)) {
      if (!isNext(pod, rest) || !fits(pod)) continue;
      const count = state.count;
      state.add(codec.withPhase(pod, Phase.Available));
      order.push(pod);
      const index = rest.indexOf(pod);
      if (placeRest([...rest.slice(0, index), ...rest.slice(index + 1)])) return true;
      order.pop();
      state.count = count;
    }
    failed.add(rest.join());
    return false;
  };
  const atBirth = all.filter((pod) => isBoundAtBirth(stepper, pod));
  return placeRest([...atBirth, ...all.filter((pod) => !atBirth.includes(pod))]) ? order : null;
}
