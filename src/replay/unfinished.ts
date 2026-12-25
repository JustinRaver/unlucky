import type { KubeObject } from './api.ts';
import { isPodReady } from './snapshot.ts';
import { MARK } from './stages.ts';

/** Everything in a cluster, read at one moment. */
export interface Everything {
  pods: KubeObject[];
  nodes: KubeObject[];
  deployments: KubeObject[];
  statefulSets: KubeObject[];
  daemonSets: KubeObject[];
  replicaSets: KubeObject[];
  budgets: KubeObject[];
  quotas: KubeObject[];
  autoscalers: KubeObject[];
  services: KubeObject[];
  endpointSlices: KubeObject[];
}

export interface Expectations {
  /** Machines of which the node controller should have noticed that they are gone. */
  silentNodes: ReadonlySet<string>;
  /** Pods start and stop only when somebody marks them. */
  gated: boolean;
}

/** What a cluster still has to do according to its own objects, or `null` when it is done. */
export function unfinishedWork(everything: Everything, expected: Expectations): string | null {
  // When no node is ready, the node controller takes back its evictions and starts no new ones.
  const evicts = everything.nodes.some(({ metadata }) => !expected.silentNodes.has(metadata.name));
  return (
    staleStatus(everything, expected) ??
    first(everything.nodes, (node) => staleTaints(node, expected.silentNodes, evicts)) ??
    first(everything.pods, (pod) => podOnItsWay(pod, expected, evicts)) ??
    first(everything.services, (service) => staleEndpoints(service, everything)) ??
    first(everything.quotas, (quota) => staleQuota(quota, everything, expected.silentNodes)) ??
    first(everything.autoscalers, (autoscaler) => sizeOutOfRange(autoscaler, everything))
  );
}

function first(objects: KubeObject[], problemOf: (object: KubeObject) => string | null): string | null {
  for (const object of objects) {
    const problem = problemOf(object);
    if (problem !== null) return `${object.metadata.namespace ?? ''}/${object.metadata.name}: ${problem}`;
  }
  return null;
}

function staleStatus(everything: Everything, { gated }: Expectations): string | null {
  const { deployments, statefulSets, daemonSets, replicaSets, budgets } = everything;
  return first([...deployments, ...statefulSets, ...daemonSets, ...replicaSets, ...budgets], (object) => {
    const { metadata, spec, status } = object;
    const conditions = (status?.conditions ?? []) as { reason?: string }[];
    // The controller of budgets gives up on a DaemonSet and then never writes the generation that it saw.
    const gaveUp = conditions.some(({ reason }) => reason === 'SyncFailed');
    const seen = Number(status?.observedGeneration ?? 0);
    if (seen < (metadata.generation ?? 0) && !gaveUp) return 'its controller has not seen the newest spec';
    if (!spec?.minReadySeconds || gated) return null;
    const isWaiting = Number(status?.readyReplicas ?? 0) !== Number(status?.availableReplicas ?? 0);
    return isWaiting ? 'waits for minReadySeconds' : null;
  });
}

function staleTaints(
  { metadata, spec }: KubeObject,
  silentNodes: ReadonlySet<string>,
  evicts: boolean,
): string | null {
  const taints = (spec?.taints ?? []) as { key: string; effect: string }[];
  const has = (key: string) => taints.some((taint) => taint.key === `node.kubernetes.io/${key}`);
  const unreachable = taints.filter(({ key }) => key === 'node.kubernetes.io/unreachable').length;
  const isSilent = silentNodes.has(metadata.name);
  // When the last ready node goes, the controller may be faster with its second taint than with the end of all evictions.
  const isDone = isSilent ? unreachable === 2 || (unreachable === 1 && !evicts) : unreachable === 0;
  if (!isDone || (!isSilent && has('not-ready'))) {
    return 'its taints are not up to date';
  }
  return Boolean(spec?.unschedulable) === has('unschedulable') ? null : 'its cordon is not up to date';
}

function podOnItsWay(pod: KubeObject, { silentNodes, gated }: Expectations, evicts: boolean): string | null {
  const { metadata, spec, status } = pod;
  const marks = metadata.annotations ?? {};
  const isSilent = silentNodes.has(String(spec?.nodeName));
  // A pod that tolerates a dead node can also come to it later.
  if (marks[MARK.frozen] || isSilent) {
    if (!isSilent) return null;
    if (isPodReady(pod)) return 'is not marked as unready yet';
    return evicts && !metadata.deletionTimestamp && mustLeave(pod)
      ? 'waits for its eviction from a dead node'
      : null;
  }
  if (metadata.deletionTimestamp) return gated && !marks[MARK.finish] ? null : 'stops';
  if (!spec?.nodeName || (gated && !marks[MARK.start])) return null;
  const isDone = marks[MARK.broken] === undefined ? isPodReady(pod) : status?.phase === 'Running';
  return isDone ? null : 'starts';
}

/**
 * When its cache is behind, the controller tries again after a second, and no queue shows that:
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/endpointslice/endpointslice_controller.go
 */
function staleEndpoints(service: KubeObject, { pods, endpointSlices }: Everything): string | null {
  const { selector, publishNotReadyAddresses } = (service.spec ?? {}) as {
    selector?: Record<string, string>;
    publishNotReadyAddresses?: boolean;
  };
  if (!selector) return null;
  const { namespace, name } = service.metadata;
  const isWanted = (pod: KubeObject) =>
    pod.metadata.namespace === namespace &&
    Object.entries(selector).every(([key, value]) => pod.metadata.labels?.[key] === value) &&
    Boolean(pod.status?.podIP) &&
    (publishNotReadyAddresses || (isPodReady(pod) && !pod.metadata.deletionTimestamp));
  const wanted = pods.filter(isWanted).map(({ metadata }) => metadata.uid!);
  const ready = endpointsOf(endpointSlices, { namespace: namespace!, name })
    .filter(({ conditions }) => conditions.ready)
    .map(({ targetRef }) => targetRef?.uid ?? '');
  return wanted.sort().join() === ready.sort().join() ? null : 'its endpoints are not up to date';
}

interface Endpoint {
  nodeName: string;
  conditions: { ready?: boolean };
  targetRef?: { uid?: string };
}

export function endpointsOf(slices: KubeObject[], service: { namespace: string; name: string }): Endpoint[] {
  return slices
    .filter(
      ({ metadata }) =>
        metadata.namespace === service.namespace &&
        metadata.labels?.['kubernetes.io/service-name'] === service.name,
    )
    .flatMap((slice) => (slice as unknown as { endpoints: Endpoint[] | null }).endpoints ?? []);
}

/** Longer times than this belong to pods that the replay itself sends away when the story says so. */
const SOON_SECONDS = 60;

function mustLeave({ spec }: KubeObject): boolean {
  const toleration = unreachableToleration((spec?.tolerations ?? []) as Toleration[]);
  return (toleration ? (toleration.tolerationSeconds ?? Infinity) : 0) < SOON_SECONDS;
}

export interface Toleration {
  key?: string;
  effect?: string;
  tolerationSeconds?: number;
}

/** The one that says how long a pod stays on a dead node: the first that matches, as in the model. */
export function unreachableToleration(tolerations: Toleration[]): Toleration | undefined {
  return tolerations.find(
    ({ key, effect }) =>
      (!key || key === 'node.kubernetes.io/unreachable') && (!effect || effect === 'NoExecute'),
  );
}

function staleQuota(
  { metadata, spec, status }: KubeObject,
  { pods }: Everything,
  silentNodes: ReadonlySet<string>,
): string | null {
  const { used, hard } = (status ?? {}) as { used?: Record<string, string>; hard?: Record<string, string> };
  // The API server enforces only the limits that the status repeats.
  if (spec?.hard && !hard) return 'has no limits in its status yet';
  if (used?.pods === undefined || hard?.pods === undefined) return null;
  const own = pods.filter((pod) => pod.metadata.namespace === metadata.namespace);
  const counted = own.filter(
    (pod) =>
      !pod.metadata.deletionTimestamp ||
      !(pod.metadata.annotations?.[MARK.frozen] || silentNodes.has(String(pod.spec?.nodeName))),
  );
  if (Number(used.pods) !== counted.length) return `says ${used.pods} pods, but there are ${counted.length}`;
  return null;
}

/** Controllers that a quota refused a pod, or may have. */
export function refusedOwners({ quotas, replicaSets, statefulSets, daemonSets }: Everything): KubeObject[] {
  const limited = new Set(quotas.map(({ metadata }) => metadata.namespace));
  const isShort = ({ metadata, spec, status }: KubeObject) =>
    limited.has(metadata.namespace) &&
    Number(status?.replicas ?? status?.currentNumberScheduled ?? 0) <
      Number(status?.desiredNumberScheduled ?? spec?.replicas ?? 0);
  return [...replicaSets, ...statefulSets, ...daemonSets].filter(isShort);
}

/** An autoscaler corrects such a size without any metrics, but only looks every few seconds. */
function sizeOutOfRange({ metadata, spec }: KubeObject, everything: Everything): string | null {
  const { scaleTargetRef, minReplicas, maxReplicas } = spec as {
    scaleTargetRef: { kind: string; name: string };
    minReplicas?: number;
    maxReplicas: number;
  };
  const { deployments, statefulSets, replicaSets } = everything;
  const candidates = { Deployment: deployments, StatefulSet: statefulSets, ReplicaSet: replicaSets };
  const target = candidates[scaleTargetRef.kind as keyof typeof candidates]?.find(
    (object) =>
      object.metadata.namespace === metadata.namespace && object.metadata.name === scaleTargetRef.name,
  );
  const size = Number(target?.spec?.replicas ?? 0);
  if (size === 0 || (size >= (minReplicas ?? 1) && size <= maxReplicas)) return null;
  return `has not corrected the size ${size} yet`;
}

/**
 * When the machine that runs the control plane is so busy that kwok misses the signs of life of its nodes, the
 * node controller gives the nodes up. kwok never reports them as ready again, so nothing after that counts.
 */
export function lostNodes({ nodes }: Everything, silentNodes: ReadonlySet<string>): string[] {
  return nodes
    .filter(({ metadata, status }) => {
      const conditions = (status?.conditions ?? []) as { type: string; status: string }[];
      const isUnknown = conditions.some((one) => one.type === 'Ready' && one.status === 'Unknown');
      return isUnknown && !silentNodes.has(metadata.name);
    })
    .map(({ metadata }) => metadata.name);
}
