import { setTimeout as delay } from 'node:timers/promises';
import type { ModelOptions } from '../model/options.ts';
import type { KubeObject } from './api.ts';
import type { KwokCluster } from './cluster.ts';
import type { Observed } from './snapshot.ts';
import { HOLD_SECONDS, MARK } from './stages.ts';
import {
  type Everything,
  lostNodes,
  refusedOwners,
  type Toleration,
  unfinishedWork,
  unreachableToleration,
} from './unfinished.ts';

const QUIET_MS = 150;
const POLL_MS = 60;
const TOUCH_MS = 2000;

interface ClusterMessage {
  metadata: { creationTimestamp: string };
  eventTime: string | null;
  reason: string;
  message: string;
  involvedObject: { kind: string; name: string; uid: string };
}

/** Does to a real cluster what the events of the model mean, and says when the cluster is done with it. */
export class Driver {
  readonly #cluster: KwokCluster;
  readonly #gated: boolean;
  readonly #limitMs: number;
  readonly #quietMs: number;
  /** Drains that still wait for pods: by node name, the UIDs of the pods that were there when it began. */
  readonly drains = new Map<string, ReadonlySet<string>>();
  readonly #silent = new Set<string>();
  #touches = 0;

  constructor(cluster: KwokCluster, gated: boolean, limitMs = 60_000, quietMs = QUIET_MS) {
    this.#cluster = cluster;
    this.#gated = gated;
    this.#limitMs = limitMs;
    this.#quietMs = quietMs;
  }

  async read(): Promise<Everything> {
    const { api } = this.#cluster;
    const [
      pods,
      nodes,
      deployments,
      statefulSets,
      daemonSets,
      replicaSets,
      budgets,
      quotas,
      autoscalers,
      services,
      endpointSlices,
    ] = await Promise.all([
      api.list('Pod'),
      api.list('Node'),
      api.list('Deployment'),
      api.list('StatefulSet'),
      api.list('DaemonSet'),
      api.list('ReplicaSet'),
      api.list('PodDisruptionBudget'),
      api.list('ResourceQuota'),
      api.list('HorizontalPodAutoscaler'),
      api.list('Service'),
      api.list('EndpointSlice'),
    ]);
    const workloads = { deployments, statefulSets, daemonSets, replicaSets };
    return { pods, nodes, ...workloads, budgets, quotas, autoscalers, services, endpointSlices };
  }

  /**
   * Waits until the control plane has nothing left to do. It asks the control plane itself: empty queues,
   * no finished work between two looks, statuses that belong to the newest specs, and no pod on its way.
   * A cluster that does not get there within the limit is an error, never a result.
   */
  async untilQuiet(): Promise<Everything> {
    for (;;) {
      const before = await this.#untilIdle();
      const refused = refusedOwners(before);
      if (refused.length === 0) return before;
      // After each refusal of a quota a controller waits twice as long for its next try, up to 1000 seconds. Any
      // update of its object makes it try at once: see the comment in replica_set.go updateRS.
      await this.#touchAll(refused);
      const after = await this.#untilIdle();
      if (podNames(after) === podNames(before)) return after;
    }
  }

  /**
   * An annotation is no new generation, so no status says that the controller saw it; the work that its queue got
   * does. A try that the controller makes by itself can swallow a touch, so what is missing is touched again.
   */
  async #touchAll(owners: KubeObject[]): Promise<void> {
    const wanted = new Map<string, number>();
    const { added } = await this.#cluster.activity();
    for (const { kind } of owners) {
      const queue = kind === 'PodDisruptionBudget' ? 'disruption' : kind!.toLowerCase();
      wanted.set(queue, (wanted.get(queue) ?? added.get(queue) ?? 0) + 1);
    }
    const end = Date.now() + this.#limitMs;
    for (;;) {
      await Promise.all(owners.map((owner) => this.#touch(owner)));
      const next = Date.now() + TOUCH_MS;
      while (Date.now() < next) {
        const now = (await this.#cluster.activity()).added;
        if ([...wanted].every(([queue, amount]) => (now.get(queue) ?? 0) >= amount)) return;
        await delay(POLL_MS);
      }
      if (Date.now() > end)
        throw new Error(`the controllers did not notice an update in ${this.#limitMs / 1000} s`);
    }
  }

  /** The controller of budgets does not watch sizes; any change makes it count again, as the next one of a pod would. */
  async touchBudgets(namespace: string): Promise<void> {
    await this.untilQuiet();
    const budgets = await this.#cluster.api.list('PodDisruptionBudget', namespace);
    await this.#touchAll(budgets);
  }

  async #touch({ kind, metadata }: KubeObject): Promise<void> {
    const patch = { metadata: { annotations: { 'unlucky.dev/touched': String(++this.#touches) } } };
    await this.#cluster.api.patch(kind!, metadata.namespace!, metadata.name, patch);
  }

  async #untilIdle(): Promise<Everything> {
    const end = Date.now() + this.#limitMs;
    let reason = '';
    while (Date.now() < end) {
      const { open, total, scheduler } = await this.#cluster.activity();
      const silentBefore = [...this.#silent];
      const everything = await this.read();
      // Without any node no plugin says why a pod does not fit, so the scheduler tries it again and again.
      const hasNodes = everything.nodes.length > 0;
      const waiting = open + (hasNodes ? scheduler.open : 0);
      // Another case on the same cluster can bring a node back while the answer is on its way.
      const lost = lostNodes(everything, new Set([...silentBefore, ...this.#silent]));
      if (lost.length > 0) {
        throw new Error(
          `this machine is too busy: kwok sent no sign of life for ${lost.length} nodes in time`,
        );
      }
      if (this.#gated) await this.#expireOnDeadNodes(everything.pods);
      const problem =
        waiting > 0
          ? `${waiting} items in the queues`
          : unfinishedWork(everything, { silentNodes: this.#silent, gated: this.#gated });
      if (problem === null) {
        await delay(this.#quietMs);
        const after = await this.#cluster.activity();
        const isSame = after.scheduler.open === 0 && after.scheduler.total === scheduler.total;
        if (after.open === 0 && after.total === total && (isSame || !hasNodes)) return everything;
        reason = 'the controllers keep working';
      } else {
        reason = problem;
        await delay(POLL_MS);
      }
    }
    const silent = await Promise.all([...this.#silent].map((node) => this.#describeNode(node)));
    throw new Error(
      [`the cluster did not settle within ${this.#limitMs / 1000} s: ${reason}`, ...silent].join('\n'),
    );
  }

  /**
   * With gates a pod may stop for as long as the story wants, so its grace period is long. On a dead machine it has to
   * run out, because a quota counts the pod until then.
   */
  async #expireOnDeadNodes(pods: KubeObject[]): Promise<void> {
    const { api } = this.#cluster;
    const waiting = pods.filter(
      ({ metadata }) => metadata.annotations?.[MARK.frozen] && (metadata.deletionGracePeriodSeconds ?? 0) > 1,
    );
    await Promise.all(
      waiting.map(({ metadata }) =>
        api.request('DELETE', api.path('Pod', metadata.namespace!, metadata.name), { gracePeriodSeconds: 1 }),
      ),
    );
  }

  async #describeNode(name: string): Promise<string> {
    const { api } = this.#cluster;
    const { spec, status } = (await api.request('GET', `/api/v1/nodes/${name}`)) as KubeObject;
    const lease = (await api.request('GET', leasePath(name))) as KubeObject;
    const ready = (status?.conditions as { type: string }[]).find(({ type }) => type === 'Ready');
    const now = new Date().toISOString();
    return `${name} at ${now}: ${JSON.stringify({ taints: spec?.taints, ready, lease: lease.spec })}`;
  }

  /** What the controllers say that they did, oldest first. */
  async history(namespace: string): Promise<string[]> {
    const events = await this.#cluster.api.list('Event', namespace);
    return events
      .map((event) => event as unknown as ClusterMessage)
      .map(({ metadata, eventTime, reason, message, involvedObject: { kind, name } }) => {
        return `${eventTime ?? metadata.creationTimestamp} ${kind}/${name} ${reason}: ${message}`;
      })
      .sort();
  }

  /** Names of pods of which the scheduler placed two or more, one after the other, since a moment. */
  async replacedTwice(namespace: string, since: Date): Promise<string[]> {
    const placed = new Map<string, Set<string>>();
    for (const event of await this.#cluster.api.list('Event', namespace)) {
      const { eventTime, reason, involvedObject } = event as unknown as ClusterMessage;
      if (reason !== 'Scheduled' || !eventTime || new Date(eventTime) < since) continue;
      const uids = placed.get(involvedObject.name) ?? new Set();
      placed.set(involvedObject.name, uids.add(involvedObject.uid));
    }
    return [...placed].filter(([, uids]) => uids.size > 1).map(([name]) => name);
  }

  /** Waits until the scheduler looks again at the pods that it gave up on; see `schedulerRetries`. */
  async untilSchedulerRetries(): Promise<void> {
    const before = await this.#cluster.schedulerRetries();
    const end = Date.now() + this.#limitMs;
    while ((await this.#cluster.schedulerRetries()) === before) {
      if (Date.now() > end) throw new Error(`the scheduler did not retry within ${this.#limitMs / 1000} s`);
      await delay(500);
    }
  }

  /** Repeats the evictions of the open drains until they are complete or every one is refused. */
  async settle(): Promise<Everything> {
    for (;;) {
      const everything = await this.untilQuiet();
      let progress = false;
      for (const [node, listed] of [...this.drains]) {
        const pods = podsToDrain(everything, node).filter(({ metadata }) => listed.has(metadata.uid!));
        if (pods.length === 0) this.drains.delete(node);
        for (const pod of pods) {
          if (pod.metadata.deletionTimestamp) continue;
          const { status } = await this.evict(pod);
          if (status === 201 || status === 404) progress = true;
        }
      }
      if (!progress) return everything;
    }
  }

  evict({ metadata }: KubeObject): Promise<{ status: number; message: string }> {
    return this.#cluster.api.evict(metadata.namespace!, metadata.name);
  }

  async drain(node: string): Promise<void> {
    await this.cordon(node, true);
    const pods = podsToDrain(await this.read(), node);
    this.drains.set(node, new Set(pods.map(({ metadata }) => metadata.uid!)));
  }

  /** What the people do with a node after `kubectl drain` returned. */
  async completeDrain(node: string, next: ModelOptions['drainedNodes']): Promise<void> {
    this.drains.delete(node);
    if (next === 'return') await this.cordon(node, false);
    if (next !== 'leave') return;
    const { api } = this.#cluster;
    const { pods } = await this.read();
    await api.request('DELETE', `/api/v1/nodes/${node}`);
    // The garbage collector of pods does the same, but only after a fixed wait of 40 seconds: pod_gc_controller.go
    for (const { metadata } of podsOn(node, pods)) {
      const path = api.path('Pod', metadata.namespace!, metadata.name);
      await api.request('DELETE', path, { gracePeriodSeconds: 0 });
    }
  }

  async pause(deployments: KubeObject[]): Promise<void> {
    for (const { metadata } of deployments) {
      const { name, namespace = 'default' } = metadata;
      await this.#cluster.api.patch('Deployment', namespace, name, { spec: { paused: true } });
    }
  }

  async uncordon(node: string): Promise<void> {
    this.drains.delete(node);
    await this.cordon(node, false);
  }

  async cordon(node: string, unschedulable: boolean): Promise<void> {
    await this.#cluster.api.patch('Node', '', node, { spec: { unschedulable: unschedulable || null } });
  }

  /** The machine stops: nothing happens to its pods any more, but nobody knows it yet. */
  async freeze(node: string, pods: KubeObject[]): Promise<void> {
    await Promise.all(podsOn(node, pods).map((pod) => this.annotate(pod, MARK.frozen, 'true')));
  }

  /** The kubelet sends no more signs of life; the node controller has to notice that itself. */
  async silence(node: string): Promise<void> {
    this.#silent.add(node);
    await this.#holdLease(node, 'nobody', 3600);
  }

  /** How long the pod stays on a node that is unreachable; a pod that never leaves stays as it is. */
  async tolerateFor(pod: KubeObject, seconds: number): Promise<void> {
    const tolerations = (pod.spec?.tolerations ?? []) as Toleration[];
    const own = unreachableToleration(tolerations);
    if (own?.tolerationSeconds === undefined || pod.metadata.deletionTimestamp) return;
    const changed = tolerations.map((one) => (one === own ? { ...own, tolerationSeconds: seconds } : one));
    const { api } = this.#cluster;
    const path = api.path('Pod', pod.metadata.namespace!, pod.metadata.name);
    await api.request('PATCH', path, { spec: { tolerations: changed } }, 'application/merge-patch+json');
  }

  /** The node controller notices the missing taint and puts it back, and all waits on the node begin again. */
  async renewTaint(node: string): Promise<void> {
    const { api } = this.#cluster;
    const found = (await api.list('Node')).find(({ metadata }) => metadata.name === node);
    const taints = ((found?.spec?.taints ?? []) as { key: string; effect: string }[]).filter(
      ({ key, effect }) => key !== 'node.kubernetes.io/unreachable' || effect !== 'NoExecute',
    );
    const patch = { spec: { taints } };
    await api.request('PATCH', api.path('Node', '', node), patch, 'application/merge-patch+json');
  }

  /**
   * Machines that fail together are noticed in the same pass of the node controller. From then on the replay says when
   * the wait of a pod on them is over, also when the pod asks for a short one.
   */
  async silenceAll(nodes: string[]): Promise<void> {
    if (nodes.length === 0) return;
    const { pods } = await this.untilQuiet();
    const waiting = nodes.flatMap((node) => podsOn(node, pods));
    await Promise.all(waiting.map((pod) => this.tolerateFor(pod, HOLD_SECONDS)));
    await Promise.all(nodes.map((node) => this.silence(node)));
  }

  /**
   * The kubelets of nodes that come back together complete the deletions that waited for them, and then the nodes take
   * pods again.
   */
  async bringBack(nodes: string[], pods: KubeObject[]): Promise<void> {
    const { api } = this.#cluster;
    const own = nodes.flatMap((node) => podsOn(node, pods));
    for (const { metadata } of own.filter((pod) => pod.metadata.deletionTimestamp)) {
      await api.request('DELETE', api.path('Pod', metadata.namespace!, metadata.name), {
        gracePeriodSeconds: 0,
      });
    }
    await this.untilQuiet();
    for (const node of nodes.filter((node) => this.#silent.has(node))) {
      await this.#holdLease(node, null, 1);
      await this.#setNodeReady(node);
      // Not before it is ready: who waits at the same time would take the node for one that got lost.
      this.#silent.delete(node);
    }
    // The containers start again, so for a moment none of them is ready.
    for (const pod of own.filter((pod) => !pod.metadata.deletionTimestamp)) {
      await this.crash(pod);
      await this.annotate(pod, MARK.frozen, null);
    }
  }

  /** The containers stop and start again. */
  async crash(pod: KubeObject): Promise<void> {
    if (this.#gated) await this.annotate(pod, MARK.start, null);
    const lastTransitionTime = new Date().toISOString();
    const conditions = ['Ready', 'ContainersReady'].map((type) => ({
      type,
      status: 'False',
      lastTransitionTime,
    }));
    const { namespace, name } = pod.metadata;
    await this.#cluster.api.patch('Pod', namespace!, name, { status: { conditions } }, 'status');
  }

  /** Makes a ready pod look as if it had been ready for a long time, which is all that `minReadySeconds` asks for. */
  async age({ metadata }: KubeObject): Promise<void> {
    const lastTransitionTime = new Date(Date.now() - 2 * HOLD_SECONDS * 1000).toISOString();
    const patch = { status: { conditions: [{ type: 'Ready', status: 'True', lastTransitionTime }] } };
    await this.#cluster.api.patch('Pod', metadata.namespace!, metadata.name, patch, 'status');
  }

  /** Makes a pod look as if it had started after all others. */
  async startLate({ metadata }: KubeObject): Promise<void> {
    const startTime = new Date(Date.now() + HOLD_SECONDS * 1000).toISOString();
    const { api } = this.#cluster;
    await api.patch('Pod', metadata.namespace!, metadata.name, { status: { startTime } }, 'status');
  }

  async annotate({ metadata }: KubeObject, name: string, value: string | null): Promise<void> {
    const patch = { metadata: { annotations: { [name]: value } } };
    await this.#cluster.api.patch('Pod', metadata.namespace!, metadata.name, patch);
  }

  /** kwok sends no sign of life for a node while somebody else holds its lease. */
  async #holdLease(node: string, holderIdentity: string | null, leaseDurationSeconds: number): Promise<void> {
    const patch = { spec: { holderIdentity, leaseDurationSeconds } };
    await this.#cluster.api.request('PATCH', leasePath(node), patch, 'application/merge-patch+json');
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
}

function leasePath(node: string): string {
  return `/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases/${node}`;
}

function podNames({ pods }: Everything): string {
  return pods
    .map(({ metadata }) => metadata.uid)
    .sort()
    .join();
}

export function podsOn(node: string, pods: KubeObject[]): KubeObject[] {
  return pods.filter(({ spec }) => spec?.nodeName === node);
}

/** The pods that `kubectl drain --ignore-daemonsets --delete-emptydir-data --force` wants to get rid of. */
function podsToDrain({ pods }: Everything, node: string): KubeObject[] {
  return podsOn(node, pods).filter(
    ({ metadata }) =>
      metadata.ownerReferences?.find((reference) => reference.controller)?.kind !== 'DaemonSet',
  );
}

/** The part of the cluster that belongs to some namespaces, in the form that a snapshot needs. */
export function observe(everything: Everything, namespaces: ReadonlySet<string>): Observed {
  const own = (objects: KubeObject[]) =>
    objects.filter(({ metadata }) => namespaces.has(metadata.namespace!));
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
