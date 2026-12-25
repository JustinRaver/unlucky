import { Refusal, type Scheduler } from './scheduler.ts';
import { type Codec, Phase, type State } from './state.ts';
import type { World } from './world.ts';

export interface PreemptionPlan {
  node: number;
  /** Indexes into the pods of the state. */
  victims: number[];
  violations: number;
}

/**
 * The plans that the default preemption can end up with. More than one is left when pods or nodes tie; the
 * scheduler then looks at start times, which the model does not know.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/defaultpreemption/default_preemption.go
 */
export function planPreemption(
  world: World,
  codec: Codec,
  scheduler: Scheduler,
  state: State,
  pod: number,
  disruptionsAllowed: (budget: number) => number,
): PreemptionPlan[] {
  const kind = codec.kind(pod);
  const own = world.workloads[world.kinds[kind]!.workload]!;
  if (!own.preempts) return [];
  const priorityOf = (index: number) =>
    world.workloads[world.kinds[codec.kind(state.pods[index]!)]!.workload]!.priority;

  const nominated = codec.node(pod);
  if (nominated >= 0 && waitsForVictims(codec, state, nominated, priorityOf, own.priority)) return [];

  const isPinned = own.spec.kind === 'DaemonSet';
  const plans: PreemptionPlan[] = [];
  for (let node = 0; node < world.nodes.length; node++) {
    if (isPinned && node !== nominated) continue;
    const candidates: number[] = [];
    for (let i = 0; i < state.count; i++) {
      const other = state.pods[i]!;
      const placed = codec.node(other) === node && codec.phase(other) !== Phase.Unscheduled;
      if (placed && priorityOf(i) < own.priority) candidates.push(i);
    }
    if (candidates.length === 0) continue;
    const removed = new Uint8Array(state.count);
    for (const index of candidates) removed[index] = 1;
    const fits = () => {
      scheduler.prepare(state, kind, removed);
      return scheduler.refusal(state, node) === Refusal.None;
    };
    if (!fits()) continue;
    plans.push(...reprieve(node, candidates, removed, fits));
  }
  return pickBest(plans, priorityOf);

  function reprieve(
    node: number,
    candidates: number[],
    removed: Uint8Array,
    fits: () => boolean,
  ): PreemptionPlan[] {
    const found = new Map<string, PreemptionPlan>();
    const left = world.budgets.map((_, budget) => disruptionsAllowed(budget));
    const violating = new Set<number>();
    const byImportance = [...candidates].sort((a, b) => priorityOf(b) - priorityOf(a));
    for (const index of byImportance) {
      for (const budget of world.budgetsOfKind[codec.kind(state.pods[index]!)]!) {
        if (codec.phase(state.pods[index]!) !== Phase.Terminating && --left[budget]! < 0)
          violating.add(index);
      }
    }
    const visit = (waiting: number[], violations: number) => {
      if (waiting.length === 0) {
        const victims = candidates.filter((index) => removed[index] === 1);
        const key = victims.map((index) => state.pods[index]).join();
        if (victims.length > 0 && !found.has(key)) found.set(key, { node, victims, violations });
        return;
      }
      const first = waiting[0]!;
      const seen = new Set<number>();
      for (const index of waiting) {
        const samePass = violating.has(index) === violating.has(first);
        if (!samePass || priorityOf(index) !== priorityOf(first)) break;
        if (seen.has(state.pods[index]!)) continue;
        seen.add(state.pods[index]!);
        removed[index] = 0;
        const stays = fits();
        if (!stays) removed[index] = 1;
        const lost = !stays && violating.has(index) ? 1 : 0;
        visit(
          waiting.filter((other) => other !== index),
          violations + lost,
        );
        removed[index] = 1;
      }
    };
    visit(
      [
        ...byImportance.filter((index) => violating.has(index)),
        ...byImportance.filter((index) => !violating.has(index)),
      ],
      0,
    );
    return [...found.values()];
  }
}

/** default_preemption.go PodEligibleToPreemptOthers */
function waitsForVictims(
  codec: Codec,
  state: State,
  node: number,
  priorityOf: (index: number) => number,
  priority: number,
): boolean {
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    if (codec.phase(pod) === Phase.Terminating && codec.node(pod) === node && priorityOf(i) < priority) {
      return true;
    }
  }
  return false;
}

/** preemption.go pickOneNodeForPreemption, up to the start time of the victims */
function pickBest(plans: PreemptionPlan[], priorityOf: (index: number) => number): PreemptionPlan[] {
  const costs: ((plan: PreemptionPlan) => number)[] = [
    (plan) => plan.violations,
    (plan) => Math.max(...plan.victims.map(priorityOf)),
    (plan) => plan.victims.reduce((total, index) => total + priorityOf(index) + 2 ** 31, 0),
    (plan) => plan.victims.length,
  ];
  let best = plans;
  for (const cost of costs) {
    const lowest = Math.min(...best.map(cost));
    best = best.filter((plan) => cost(plan) === lowest);
  }
  return best;
}
