import type { FieldNote, Manifests, NodeSpec } from '../manifest/types.ts';
import type { ModelOptions } from '../model/options.ts';
import { compileWorld, type ModelWorkload, type World } from '../model/world.ts';

/**
 * Budgets that can keep the status of an old size. Their controller watches pods, not sizes, so a size that changes no
 * pod, because a quota refuses the new ones, stays unnoticed; the model counts again at once.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go
 */
export function noteOldStatuses(manifests: Manifests, nodes: NodeSpec[], options: ModelOptions): FieldNote[] {
  const world = compileWorld(manifests, nodes, options);
  return world.budgets.flatMap(({ spec, kinds }) => {
    const path = spec.maxUnavailable !== null ? 'spec.maxUnavailable' : 'spec.minAvailable';
    // A fixed number of pods does not depend on the size.
    if (spec.maxUnavailable === null && !spec.minAvailable?.percent) return [];
    const quota = world.workloads
      .filter(
        ({ firstKind, spec: { kind } }) => kinds[firstKind] === 1 && kind !== 'DaemonSet' && kind !== 'Pod',
      )
      .map((workload) => findShortQuota(world, workload))
      .find((name) => name !== null);
    if (!quota) return [];
    const reason =
      `when ResourceQuota/${quota} refuses the pods of a new size, the budget keeps its old status until one of its ` +
      'pods changes; until then a drain can wait although it may go on, or go on although the new size forbids it';
    const { name, namespace, source } = spec;
    return [{ object: `PodDisruptionBudget/${name}`, namespace, path, reason, source }];
  });
}

/** A quota without room for all pods when every workload has its largest size. */
function findShortQuota(
  { workloads, kinds: podKinds, quotas, resourceNames, rules }: World,
  workload: ModelWorkload,
): string | null {
  const mostPods = ({ spec, firstKind, mostReplicas }: ModelWorkload) =>
    spec.kind === 'DaemonSet'
      ? rules[firstKind]!.allowedNodes.reduce((sum, allowed) => sum + allowed, 0)
      : mostReplicas;
  const short = quotas.find(
    ({ kinds, spec: { hard } }) =>
      kinds[workload.firstKind] === 1 &&
      resourceNames.some((name, resource) => {
        const requestOf = ({ firstKind }: ModelWorkload) => podKinds[firstKind]!.pod.requests[resource]!;
        if (hard[name] === undefined || requestOf(workload) === 0) return false;
        const counted = workloads.filter(({ firstKind }) => kinds[firstKind] === 1);
        return counted.reduce((sum, own) => sum + requestOf(own) * mostPods(own), 0) > hard[name];
      }),
  );
  return short?.spec.name ?? null;
}
