import { scaledValue } from '../manifest/quantity.ts';
import { type Codec, Phase, type State, Word } from './state.ts';
import { type ModelBudget, realKind, type World } from './world.ts';

/** The status that the disruption controller writes. */
export interface BudgetStatus {
  currentHealthy: number;
  desiredHealthy: number;
  disruptionsAllowed: number;
}

/**
 * The API server also keeps a map of evicted pods in the status. In the model an eviction and the deletion
 * that follows it are one step, so a pod in this map is always terminating and does not count anyway.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go trySync
 */
export function budgetStatus(world: World, codec: Codec, state: State, budget: ModelBudget): BudgetStatus {
  let currentHealthy = 0;
  let pods = 0;
  const owners = new Uint8Array(world.workloads.length);
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const kind = codec.kind(pod);
    if (budget.kinds[kind] === 0) continue;
    pods++;
    owners[world.kinds[kind]!.workload] = 1;
    const phase = codec.phase(pod);
    if (phase === Phase.Ready || phase === Phase.Available) currentHealthy++;
  }
  const { minAvailable, maxUnavailable } = budget.spec;
  let expected = pods;
  let desiredHealthy = 0;
  if (maxUnavailable !== null || minAvailable?.percent) {
    expected = 0;
    for (const workload of world.workloads) {
      if (owners[workload.index] === 0 || realKind(workload.spec) === 'Pod') continue;
      // A DaemonSet has no scale and a deleted controller is not found, so the controller of budgets gives up and
      // allows nothing.
      if (workload.spec.kind === 'DaemonSet' || workload.spec.deletedKind) {
        return { currentHealthy, desiredHealthy: pods, disruptionsAllowed: 0 };
      }
      expected += state.head[codec.offset(workload) + Word.Replicas]!;
    }
  }
  if (maxUnavailable !== null) {
    desiredHealthy = Math.max(0, expected - scaledValue(maxUnavailable, expected, 'up'));
  } else if (minAvailable !== null) {
    desiredHealthy = scaledValue(minAvailable, expected, 'up');
  }
  return {
    currentHealthy,
    desiredHealthy,
    disruptionsAllowed: expected <= 0 ? 0 : Math.max(0, currentHealthy - desiredHealthy),
  };
}

/** Why the eviction API lets a pod go or keeps it. */
export const Eviction = {
  NoBudget: 0,
  /** The pod does not run yet or is on its way out, so budgets do not matter. */
  NotRunning: 1,
  Unhealthy: 2,
  WithinBudget: 3,
  /** 429 Too Many Requests */
  Refused: 4,
  /** 500: more than one budget selects the pod. */
  TwoBudgets: 5,
} as const;
export type Eviction = (typeof Eviction)[keyof typeof Eviction];

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/registry/core/pod/storage/eviction.go */
export function judgeEviction(
  phase: number,
  budgets: ModelBudget[],
  statusOf: (budget: ModelBudget) => { disruptionsAllowed: number; healthy: boolean },
): Eviction {
  if (phase === Phase.Bound || phase === Phase.Terminating || phase === Phase.Unscheduled) {
    return Eviction.NotRunning;
  }
  if (budgets.length === 0) return Eviction.NoBudget;
  if (budgets.length > 1) return Eviction.TwoBudgets;
  const status = statusOf(budgets[0]!);
  if (phase === Phase.Unready && (budgets[0]!.spec.alwaysAllowUnhealthy || status.healthy)) {
    return Eviction.Unhealthy;
  }
  return status.disruptionsAllowed > 0 ? Eviction.WithinBudget : Eviction.Refused;
}

/** The part of the status that lets unhealthy pods go under the policy `IfHealthyBudget`. */
export function isHealthy({ currentHealthy, desiredHealthy }: BudgetStatus): boolean {
  return currentHealthy >= desiredHealthy && desiredHealthy > 0;
}
