import { setTimeout as delay } from 'node:timers/promises';
import type { KubeObject } from './api.ts';
import type { KwokCluster } from './cluster.ts';
import { isPodReady, type Observed } from './snapshot.ts';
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
}

const QUIET_MS = 150;
const POLL_MS = 60;

/** Does to a real cluster what the events of the model mean, and says when the cluster is done with it. */
export class Driver {
  readonly #cluster: KwokCluster;
  readonly #limitMs: number;
  /** Drains that still wait for pods, by node name. */
  readonly drains = new Set<string>();
  readonly #failed = new Set<string>();

  constructor(cluster: KwokCluster, limitMs = 60_000) {
    this.#cluster = cluster;
    this.#limitMs = limitMs;
  }

  async read(): Promise<Everything> {
    const { api } = this.#cluster;
    const kinds = [
      'Pod',
      'Node',
      'Deployment',
      'StatefulSet',
      'DaemonSet',
      'ReplicaSet',
      'PodDisruptionBudget',
    ];
    const [pods, nodes, deployments, statefulSets, daemonSets, replicaSets, budgets] = await Promise.all(
      kinds.map((kind) => api.list(kind)),
    );
    return {
      pods: pods!,
      nodes: nodes!,
      deployments: deployments!,
      statefulSets: statefulSets!,
      daemonSets: daemonSets!,
      replicaSets: replicaSets!,
      budgets: budgets!,
    };
  }

  /**
   * Waits until the control plane has nothing left to do. It asks the control plane itself: empty queues,
   * no finished work between two looks, statuses that belong to the newest specs, and no pod on its way.
   * A cluster that does not get there within the limit is an error, never a result.
   */
  async untilQuiet(): Promise<Everything> {
    const end = Date.now() + this.#limitMs;
    let reason = '';
    while (Date.now() < end) {
      const before = await this.#cluster.activity();
      const everything = await this.read();
      const problem = before.open > 0 ? `${before.open} items in the queues` : this.#unfinished(everything);
      if (problem === null) {
        await delay(QUIET_MS);
        const after = await this.#cluster.activity();
        if (after.open === 0 && after.total === before.total) return everything;
        reason = 'the controllers keep working';
      } else {
        reason = problem;
        await delay(POLL_MS);
      }
    }
    throw new Error(`the cluster did not settle within ${this.#limitMs / 1000} s: ${reason}`);
  }

  /** Repeats the evictions of the open drains until they are complete or every one is refused. */
  async settle(): Promise<Everything> {
    for (;;) {
      const everything = await this.untilQuiet();
      let progress = false;
      for (const node of [...this.drains]) {
        const pods = podsToDrain(everything, node);
        if (pods.length === 0) {
          this.drains.delete(node);
          continue;
        }
        const waiting = pods.filter((pod) => !pod.metadata.deletionTimestamp);
        for (const { metadata } of waiting) {
          const { status } = await this.#cluster.api.evict(metadata.namespace!, metadata.name);
          if (status === 201 || status === 404) progress = true;
        }
      }
      if (!progress) return everything;
    }
  }

  async drain(node: string): Promise<void> {
    await this.#cluster.api.patch('Node', '', node, { spec: { unschedulable: true } });
    this.drains.add(node);
  }

  async uncordon(node: string): Promise<void> {
    this.drains.delete(node);
    await this.#cluster.api.patch('Node', '', node, { spec: { unschedulable: null } });
  }

  /** The kubelet goes silent; the node controller has to notice that itself. */
  async fail(node: string, pods: KubeObject[]): Promise<void> {
    this.#failed.add(node);
    const frozen = pods.filter(({ spec }) => spec?.nodeName === node);
    await Promise.all(frozen.map((pod) => this.annotate(pod, MARK.frozen, 'true')));
    await this.#holdLease(node, 'nobody', 3600);
  }

  async bringBack(node: string, pods: KubeObject[]): Promise<void> {
    this.#failed.delete(node);
    await this.#holdLease(node, '', 1);
    await this.#setNodeReady(node);
    // The containers start again, so for a moment none of them is ready.
    for (const pod of pods.filter(({ spec }) => spec?.nodeName === node)) {
      if (!pod.metadata.deletionTimestamp) await this.#setPodUnready(pod);
      await this.annotate(pod, MARK.frozen, null);
    }
  }

  crash(pod: KubeObject): Promise<void> {
    return this.#setPodUnready(pod);
  }

  async annotate({ metadata }: KubeObject, name: string, value: string | null): Promise<void> {
    await this.#cluster.api.patch('Pod', metadata.namespace!, metadata.name, {
      metadata: { annotations: { [name]: value } },
    });
  }

  async #setPodUnready({ metadata }: KubeObject): Promise<void> {
    const lastTransitionTime = new Date().toISOString();
    const conditions = ['Ready', 'ContainersReady'].map((type) => ({
      type,
      status: 'False',
      lastTransitionTime,
    }));
    await this.#cluster.api.patch(
      'Pod',
      metadata.namespace!,
      metadata.name,
      { status: { conditions } },
      'status',
    );
  }

  /** kwok sends no sign of life for a node while somebody else holds its lease. */
  async #holdLease(node: string, holderIdentity: string, leaseDurationSeconds: number): Promise<void> {
    const path = `/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases/${node}`;
    const patch = { spec: { holderIdentity: holderIdentity || null, leaseDurationSeconds } };
    await this.#cluster.api.request('PATCH', path, patch, 'application/merge-patch+json');
  }

  async #setNodeReady(node: string): Promise<void> {
    const now = new Date().toISOString();
    const condition = {
      type: 'Ready',
      status: 'True',
      reason: 'KubeletReady',
      lastHeartbeatTime: now,
      lastTransitionTime: now,
    };
    await this.#cluster.api.patch('Node', '', node, { status: { conditions: [condition] } }, 'status');
  }

  /** What the cluster still has to do, or `null`. */
  #unfinished({
    pods,
    nodes,
    deployments,
    statefulSets,
    daemonSets,
    replicaSets,
    budgets,
  }: Everything): string | null {
    for (const object of [...deployments, ...statefulSets, ...daemonSets, ...replicaSets, ...budgets]) {
      const { metadata, status, spec } = object;
      const seen = Number(status?.observedGeneration ?? 0);
      if (seen < (metadata.generation ?? 0))
        return `${metadata.name}: its controller has not seen the newest spec`;
      if (!spec?.minReadySeconds) continue;
      if (Number(status?.readyReplicas ?? 0) !== Number(status?.availableReplicas ?? 0))
        return `${metadata.name}: minReadySeconds`;
    }
    const taints = new Map<string, Set<string>>();
    for (const { metadata, spec } of nodes) {
      const list = (spec?.taints ?? []) as { key: string; effect: string }[];
      const keys = new Set(
        list.filter(({ key }) => key === 'node.kubernetes.io/unreachable').map(({ effect }) => effect),
      );
      taints.set(metadata.name, keys);
      const isFailed = this.#failed.has(metadata.name);
      if (isFailed ? keys.size < 2 : list.some(({ key }) => /unreachable|not-ready/.test(key)))
        return `${metadata.name}: its taints are not up to date`;
      if (Boolean(spec?.unschedulable) !== list.some(({ key }) => key === 'node.kubernetes.io/unschedulable'))
        return `${metadata.name}: cordon`;
    }
    for (const pod of pods) {
      const { metadata, spec, status } = pod;
      const name = `${metadata.namespace}/${metadata.name}`;
      if (metadata.annotations?.[MARK.frozen]) {
        if (!metadata.deletionTimestamp && this.#mustLeave(pod))
          return `${name}: waits for its eviction from a dead node`;
        if (isPodReady(pod)) return `${name}: is not marked as unready yet`;
        continue;
      }
      if (metadata.deletionTimestamp) return `${name}: stops`;
      if (!spec?.nodeName) continue;
      const isBroken = metadata.annotations?.[MARK.broken] !== undefined;
      if (isBroken ? status?.phase !== 'Running' : !isPodReady(pod)) return `${name}: starts`;
    }
    return null;
  }

  #mustLeave({ spec }: KubeObject): boolean {
    const tolerations = (spec?.tolerations ?? []) as {
      key?: string;
      effect?: string;
      tolerationSeconds?: number;
    }[];
    const matching = tolerations.filter(
      ({ key, effect }) =>
        (!key || key === 'node.kubernetes.io/unreachable') && (!effect || effect === 'NoExecute'),
    );
    return matching.every(({ tolerationSeconds }) => tolerationSeconds !== undefined);
  }
}

/** The pods that `kubectl drain --ignore-daemonsets --force` wants to get rid of. */
export function podsToDrain({ pods }: Everything, node: string): KubeObject[] {
  return pods.filter(({ metadata, spec }) => {
    const owner = metadata.ownerReferences?.find((reference) => reference.controller);
    return spec?.nodeName === node && owner?.kind !== 'DaemonSet';
  });
}

/** The part of the cluster that belongs to one namespace, in the form that a snapshot needs. */
export function observe(everything: Everything, namespace: string): Observed {
  const own = (objects: KubeObject[]) => objects.filter(({ metadata }) => metadata.namespace === namespace);
  const withKind = (objects: KubeObject[], kind: string) =>
    own(objects).map((object) => ({ ...object, kind }));
  return {
    pods: own(everything.pods),
    replicaSets: own(everything.replicaSets),
    scaled: [
      ...withKind(everything.deployments, 'Deployment'),
      ...withKind(everything.statefulSets, 'StatefulSet'),
      ...withKind(everything.replicaSets, 'ReplicaSet').filter(
        ({ metadata }) => !metadata.ownerReferences?.length,
      ),
    ],
    budgets: own(everything.budgets),
  };
}
