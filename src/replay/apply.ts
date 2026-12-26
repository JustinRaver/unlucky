import { setTimeout as delay } from 'node:timers/promises';
import type { SourceFile } from '../manifest/parse.ts';
import { type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { type ModelWorkload, realKind, type World } from '../model/world.ts';
import type { KubeApi, KubeObject } from './api.ts';
import type { KwokCluster } from './cluster.ts';
import type { Driver } from './driver.ts';
import { changedSpec, clusterObjects, relaxPod } from './objects.ts';

export const WORKLOAD_KINDS: ReadonlySet<string> = new Set([
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'ReplicaSet',
  'Pod',
]);
const POLL_MS = 60;
const isNamespaced = (kind: string) => kind !== 'PriorityClass' && kind !== 'RuntimeClass';

interface Files {
  files: SourceFile[];
  oldFiles: SourceFile[];
  namespaces: ReadonlySet<string>;
  /** Whether the cluster has gates; see `stages.ts`. */
  gated: boolean;
}

export function workloadOf(
  { workloads }: World,
  { kind, metadata: { namespace = 'default', name } }: KubeObject,
): ModelWorkload | undefined {
  return workloads.find(
    ({ spec }) => realKind(spec) === kind && spec.namespace === namespace && spec.name === name,
  );
}

/** You apply the new manifests over the old ones, and what only the old ones have goes away. */
export async function applyManifests(
  { api }: KwokCluster,
  driver: Driver,
  { world, codec }: Stepper,
  after: State,
  { files, oldFiles, namespaces, gated }: Files,
): Promise<void> {
  const isOwn = ({ kind, metadata }: KubeObject) =>
    !['Namespace', 'Node', 'HorizontalPodAutoscaler'].includes(kind!) &&
    (!isNamespaced(kind!) || namespaces.has(metadata.namespace ?? 'default'));
  const objects = clusterObjects(files, { gated }, 1).filter(isOwn);
  const old = clusterObjects(oldFiles, { gated }).filter(isOwn);
  const idOf = ({ kind, metadata: { namespace = 'default', name } }: KubeObject) =>
    `${kind} ${namespace}/${name}`;
  const known = new Map(old.map((object) => [idOf(object), object]));
  for (const object of objects) {
    const { kind, metadata } = object;
    const { namespace = 'default', name } = metadata;
    const running = known.get(idOf(object));
    known.delete(idOf(object));
    const workload = workloadOf(world, object);
    if (!workload && WORKLOAD_KINDS.has(kind!)) continue;
    if (workload) {
      const pod = (kind === 'Pod' ? object : object.spec!.template) as KubeObject;
      relaxPod(pod.spec!, workload.spec.template, world.nodes);
    }
    const replicas = workload ? after.head[codec.offset(workload) + Word.Replicas]! : 0;
    if (!running) {
      if (workload?.autoscaler) object.spec!.replicas = replicas;
      await api.create(object, isNamespaced(kind!) ? namespace : '');
    } else if (workload && kind !== 'Pod') {
      relaxPod(
        (running.spec!.template as KubeObject).spec!,
        workload.spec.oldTemplate ?? workload.spec.template,
        world.nodes,
      );
      const spec = changedSpec(object, running, workload, { files, replicas });
      await api.replaceSpec(kind!, namespace, name, spec);
    } else if (kind !== 'Pod' && JSON.stringify(object.spec) !== JSON.stringify(running.spec)) {
      await api.replaceSpec(kind!, namespace, name, object.spec!);
    } else continue;
    // The API server lets every pod in until the controller has written the limits into the status of a new quota.
    if (kind === 'ResourceQuota') await driver.untilQuiet();
  }
  const orphans = new Set<string>();
  for (const object of known.values()) {
    const { kind, metadata } = object;
    // A replay creates only the workloads that belong to its story.
    if (!isNamespaced(kind!) || (WORKLOAD_KINDS.has(kind!) && !workloadOf(world, object))) continue;
    const path = api.path(kind!, metadata.namespace ?? 'default', metadata.name);
    if (WORKLOAD_KINDS.has(kind!)) {
      const running = await api.find(object);
      // A quota may have refused a Pod for good.
      if (!running && kind === 'Pod') continue;
      if (!running) throw new Error(`the cluster has no ${kind}/${metadata.name}`);
      orphans.add(running.metadata.uid!);
    }
    await api.request('DELETE', path, { propagationPolicy: 'Background' });
  }
  await untilCollected(api, orphans);
}

/** The garbage collector deletes the pods of a deleted workload; its queues are never empty for long. */
async function untilCollected(api: KubeApi, deleted: ReadonlySet<string>): Promise<void> {
  if (deleted.size === 0) return;
  const end = Date.now() + 30_000;
  const owners = new Set(deleted);
  const isOwned = ({ metadata }: KubeObject) =>
    metadata.ownerReferences?.some(({ uid }) => owners.has(uid)) ?? false;
  for (;;) {
    for (const set of (await api.list('ReplicaSet')).filter(isOwned)) owners.add(set.metadata.uid!);
    const left = (await api.list('Pod')).filter((pod) => isOwned(pod) && !pod.metadata.deletionTimestamp);
    if (left.length === 0) return;
    if (Date.now() > end) throw new Error(`${left.length} pods of deleted workloads still run after 30 s`);
    await delay(POLL_MS);
  }
}
