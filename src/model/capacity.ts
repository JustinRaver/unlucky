import { resolveFenceposts } from './deployment.ts';
import type { ModelOptions } from './options.ts';
import type { SchedulingRules } from './scheduling.ts';
import type { ModelWorkload } from './world.ts';

/** What the bounds below need to know about a cluster and its workloads. */
export interface Cluster {
  workloads: ModelWorkload[];
  /** Rules of the first pod kind of each workload; the kinds of a workload differ only in their labels. */
  rules: SchedulingRules[];
  nodes: number;
  /** Size of the largest zone, which one event can take away. */
  largestZone: number;
  /** Per node and resource. */
  room: Float64Array;
  resources: number;
  options: ModelOptions;
}

/**
 * Whether the pods can ever fill a node, so that room has a part in the search at all.
 *
 * Bound for the pods of one workload that are on a node at one time. Take the pods that are not stopping, and the
 * ones that a controller deleted and that still stop. A pod that a drain or a taint evicts leaves this sum on
 * every node that accepts pods: its node is cordoned until the drain has emptied it, or tainted until its return
 * removes what stopped there; its replacement goes to another node. When a controller deletes a pod, the pod only
 * changes from the first kind to the second. So the sum grows only when the wanted size of a ReplicaSet grows, and
 * that takes an event: see {@link growth}. A StatefulSet and a DaemonSet wait until the old pod is gone.
 */
export function canFillNode(cluster: Cluster): boolean {
  if (!isLimited(cluster)) return false;
  if (hasUnboundedPods(cluster)) return true;
  const { nodes, room, resources, options } = cluster;
  for (let r = 0; r < resources; r++) {
    const most = demand(cluster, r, options.budget, 1);
    for (let node = 0; node < nodes; node++) if (most > room[node * resources + r]!) return true;
  }
  return false;
}

/**
 * Whether a pod can ever find that other pods took the room on *every* node where it may go. If not, no workload
 * notices the load of the others: they can only take away some of its nodes, and a search without them already
 * tries every choice of nodes. Preemption for room cannot happen either, because it needs a pod without a node.
 *
 * A pod with rules about other pods, or with one node only, may have a single node left, so everything must fit
 * there. Any other pod can use all nodes that allow it, except those that the remaining events took away. Room of
 * kind r refuses it on a node only if the others have more than c = room - request there, which is possible on
 * less than demand / c nodes.
 */
export function canStarve(cluster: Cluster): boolean {
  if (!isLimited(cluster)) return false;
  if (hasUnboundedPods(cluster)) return true;
  return cluster.workloads.some((workload, index) => {
    for (let changes = 0; changes <= cluster.options.budget; changes++) {
      if (isStarved(cluster, workload, cluster.rules[index]!, changes)) return true;
    }
    return false;
  });
}

function isStarved(cluster: Cluster, workload: ModelWorkload, rules: SchedulingRules, changes: number) {
  const { nodes, room, resources, options } = cluster;
  const allowed = Array.from({ length: nodes }, (_, node) => node).filter((node) => rules.allowedNodes[node]);
  if (allowed.length === 0) return false;
  const needsOneNode = workload.spec.kind === 'DaemonSet' || hasPodRules(rules);
  const choices = needsOneNode
    ? 1
    : Math.max(1, allowed.length - nodesAway(cluster, options.budget - changes));
  let blocked = 0;
  for (let r = 0; r < resources; r++) {
    const own = workload.requests[r]!;
    if (own === 0) continue;
    const others = demand(cluster, r, changes, needsOneNode ? 1 : nodes) - own;
    const spare = Math.min(...allowed.map((node) => room[node * resources + r]!)) - own;
    if (others <= 0 && spare >= 0) continue;
    if (spare <= 0) return true;
    blocked += Math.ceil(others / spare) - 1;
  }
  return blocked >= choices;
}

/** Most of a resource that all pods can ask for at one time, on `nodes` nodes together, after some changes. */
function demand({ workloads, options }: Cluster, resource: number, changes: number, nodes: number): number {
  let total = 0;
  let largestGrowth = 0;
  for (const workload of workloads) {
    const request = workload.requests[resource]!;
    total += request * (workload.spec.kind === 'DaemonSet' ? nodes : mostReplicas(workload));
    largestGrowth = Math.max(largestGrowth, request * growth(workload, options));
  }
  return total + changes * largestGrowth;
}

function mostReplicas({ replicaChoices, spec }: ModelWorkload): number {
  return Math.max(...replicaChoices, spec.replicas);
}

/** By how much one event can raise the wanted sizes of the ReplicaSets of a workload, all steps after it included. */
function growth(workload: ModelWorkload, { events }: ModelOptions): number {
  const { spec, autoscaler } = workload;
  if (spec.kind !== 'Deployment' && spec.kind !== 'ReplicaSet') return 0;
  const most = mostReplicas(workload);
  const scaled = autoscaler ? most + (spec.kind === 'Deployment' ? resolveFenceposts(spec, most)[0] : 0) : 0;
  // A new version may start all its pods, and the old one after a revert, too. The size from the manifest can make
  // the autoscaler raise all sizes again.
  const rollout = spec.kind === 'Deployment' && (events.has('rollout') || events.has('bad-rollout'));
  const versions = rollout ? most * (events.has('bad-rollout') ? 2 : 1) + scaled : 0;
  return Math.max(versions, events.has('scale-up') ? scaled : 0);
}

/** Most nodes that this many events can take away at one time. */
function nodesAway({ options, largestZone }: Cluster, events: number): number {
  const { failureBudget, parallelDrains, drainedNodes } = options;
  const perFailure = options.events.has('zone-failure')
    ? largestZone
    : Number(options.events.has('node-failure'));
  const mostDrains = options.events.has('drain')
    ? drainedNodes === 'return'
      ? parallelDrains
      : Infinity
    : 0;
  let most = 0;
  for (let failures = 0; failures <= Math.min(events, failureBudget); failures++) {
    most = Math.max(most, failures * perFailure + Math.min(events - failures, mostDrains));
  }
  return most;
}

function hasPodRules({ repelledBy, attractedTo, hardSpread }: SchedulingRules): boolean {
  return repelledBy.length + attractedTo.length + hardSpread.length > 0;
}

function isLimited({ room }: Cluster): boolean {
  return room.some((amount) => amount !== Infinity);
}

/** Two ways to leave stopping pods on nodes that still accept pods, without an end that depends on the events. */
function hasUnboundedPods({ workloads, rules }: Cluster): boolean {
  return workloads.some((workload, index) => {
    const { toleratesUnschedulable, toleratesUnreachable } = rules[index]!;
    const returnsAtOnce =
      workload.spec.kind !== 'DaemonSet' &&
      workload.spec.kind !== 'Pod' &&
      (toleratesUnschedulable || (toleratesUnreachable && workload.unreachableSeconds !== null));
    // A pod can push out others because of a rule about pods, too, and their controllers create them again.
    const preempts =
      workload.preempts &&
      hasPodRules(rules[index]!) &&
      workloads.some(({ priority }) => priority < workload.priority);
    return returnsAtOnce || preempts;
  });
}
