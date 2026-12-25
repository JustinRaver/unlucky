import type { Snapshot } from '../src/replay/snapshot.ts';

/** Things that Kubernetes can do and the model leaves out. Each one excuses only what it can cause. */
export type Known =
  | 'old-budget'
  | 'exceeded-quota'
  | 'replaced-twice'
  | 'late-taint'
  | 'one-by-one'
  | 'early-quota'
  | 'old-availability';

export interface Facts {
  /**
   * Budgets whose status belongs to another size of their workloads: the controller of budgets watches the pods,
   * not the size of a workload, so a new size that changes no pod at once leaves the status as it was.
   */
  oldBudgets: ReadonlySet<string>;
  /** The states of the model when these budgets keep their old status, so that a drain waits or goes on by it. */
  withOldBudgets?: Snapshot[];
  /**
   * The pods need more than a quota allows. The quota controller adds up the pods of its cache. When it misses a
   * pod that has just been created, it writes a usage that is too low, and the API server lets in too many.
   */
  exceedsQuota: boolean;
  /**
   * Pods of StatefulSets that were replaced twice. The controller deletes pods by name, without their UID: when
   * its cache still shows the old pod, it deletes the new one that has just taken the name.
   * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_pod_control.go
   */
  replacedTwice: ReadonlySet<string>;
  /**
   * Pods on a dead node that are younger than its taint. The eviction controller and the scheduler have caches of their
   * own: a pod that tolerates the taint for 0 seconds is replaced at once, and the scheduler may not know the taint yet.
   */
  placedAfterTaint?: Snapshot;
  /** The states of the model when pods that go together are deleted one after the other. Slow, so only on demand. */
  oneByOne?: () => Snapshot[];
  /** The same when a quota has room before the controller notices that its pod is gone. */
  withEarlyQuota?: () => Snapshot[];
  /** The same when a Deployment counts pods as available that are not any more. */
  withOldAvailability?: () => Snapshot[];
}

/** The known reason why the cluster is in none of the states that the model allows, or `null`. */
export function explainDifference(seen: Snapshot, allowed: Snapshot[], facts: Facts): Known | null {
  const isOldBudget = (line: string) =>
    facts.oldBudgets.has(/^PodDisruptionBudget\/(\S+)/.exec(line)?.[1] ?? '');
  const isSame = (ignored: (line: string) => boolean) => {
    const own = keep(seen, ignored);
    return allowed.some((model) => keep(model, ignored).join('\n') === own.join('\n'));
  };
  if (facts.oldBudgets.size > 0 && isSame(isOldBudget)) return 'old-budget';
  if (facts.withOldBudgets?.some((model) => model.join('\n') === seen.join('\n'))) return 'old-budget';
  const late = facts.placedAfterTaint ?? [];
  const { more: before, less: unseen } = compareLines(seen, late);
  if (
    late.length > 0 &&
    unseen.length === 0 &&
    allowed.some((model) => model.join('\n') === before.join('\n'))
  )
    return 'late-taint';
  const isOneOf = (states?: () => Snapshot[]) =>
    states?.().some((model) => model.join('\n') === seen.join('\n')) ?? false;
  if (isOneOf(facts.oneByOne)) return 'one-by-one';
  if (isOneOf(facts.withEarlyQuota)) return 'early-quota';
  if (isOneOf(facts.withOldAvailability)) return 'old-availability';
  // What follows from the number of pods is different as well.
  const isTotal = (line: string) => /^(PodDisruptionBudget|Service)\/|^Deployment\/\S+ version /.test(line);
  const isTwice = (line: string) => facts.replacedTwice.has(/^pod StatefulSet\/(\S+)/.exec(line)?.[1] ?? '');
  if (facts.replacedTwice.size > 0 && isSame((line) => isTotal(line) || isTwice(line)))
    return 'replaced-twice';
  const hasOnlyMorePods = (model: Snapshot) => {
    const { more, less } = compareLines(keep(seen, isTotal), keep(model, isTotal));
    return less.length === 0 && more.length > 0 && more.every((line) => line.startsWith('pod '));
  };
  return facts.exceedsQuota && allowed.some(hasOnlyMorePods) ? 'exceeded-quota' : null;
}

function keep(lines: Snapshot, ignored: (line: string) => boolean): Snapshot {
  return lines.filter((line) => !ignored(line));
}

function compareLines(seen: Snapshot, model: Snapshot): { more: string[]; less: string[] } {
  const less = [...model];
  const more = seen.filter((line) => {
    const index = less.indexOf(line);
    if (index >= 0) less.splice(index, 1);
    return index < 0;
  });
  return { more, less };
}
