export interface DaemonNode {
  /** The DaemonSet may create a pod here now. */
  eligible: boolean;
  /** Revisions of the pods that are not terminating, with their availability. */
  pods: { revision: number; available: boolean }[];
  terminating: boolean;
}

export interface DaemonActions {
  create: number[];
  /** Nodes whose old pod goes away now. */
  replaceNow: number[];
  /** Nodes of which the controller picks one; it walks over a Go map, so any of them can be the first. */
  replaceOne: number[];
}

/**
 * One pass of the DaemonSet controller, for the strategy without surge.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/update.go rollingUpdate
 */
export function syncDaemonSet(
  nodes: DaemonNode[],
  target: number,
  maxUnavailable: number,
  onDelete: boolean,
): DaemonActions {
  const create: number[] = [];
  const replaceNow: number[] = [];
  const candidates: number[] = [];
  let unavailable = 0;
  nodes.forEach(({ eligible, pods, terminating }, node) => {
    const [pod] = pods;
    if (!pod) {
      if (eligible && !terminating) create.push(node);
      if (terminating) unavailable++;
    } else if (pod.revision === target) {
      if (!pod.available) unavailable++;
    } else if (pod.available) {
      candidates.push(node);
    } else {
      replaceNow.push(node);
      unavailable++;
    }
  });
  // Old pods stay while a node still needs its first pod: `manage` returns the error of a refused creation, and
  // updateDaemonSet then does not get to its rolling update. A full quota stops the rollout this way.
  if (create.length > 0 || onDelete) return { create, replaceNow: [], replaceOne: [] };
  return { create, replaceNow, replaceOne: unavailable < maxUnavailable ? candidates : [] };
}
