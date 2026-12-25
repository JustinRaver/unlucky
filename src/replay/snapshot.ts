import { budgetStatus } from '../model/disruption.ts';
import { Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { type ModelBudget, realKind, type World } from '../model/world.ts';
import type { KubeObject } from './api.ts';
import { MARK } from './stages.ts';

/**
 * What the model and a real cluster have in common, as sorted lines, so that two of them can be compared and
 * a difference can be printed.
 */
export type Snapshot = string[];

export function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

const PHASE_NAMES = ['waiting', 'starting', 'unready', 'ready', 'ready', 'stopping'];

function podLine(workload: string, ordinal: number | null, revision: number, node: string, phase: string) {
  const name = ordinal === null ? workload : `${workload}-${ordinal}`;
  return `pod ${name} version ${revision} ${node ? `on ${node} ` : ''}${phase}`;
}

/** The controller creates each pod of a DaemonSet for one node, so a waiting one cannot stand for another. */
function waitingFor(node: string): string {
  return `waiting for ${node}`;
}

/** How the cluster shows a pod of the model; pods with the same line can stand for each other. */
export function lineOfModelPod({ world, codec }: Stepper, pod: number): string {
  const { workload, revision, ordinal } = world.kinds[codec.kind(pod)]!;
  const { spec } = world.workloads[workload]!;
  const phase = codec.phase(pod);
  const name = codec.node(pod) < 0 ? '' : world.nodes[codec.node(pod)]!.name;
  const own = spec.kind === 'StatefulSet' ? ordinal : null;
  const isWaiting = phase === Phase.Unscheduled;
  const owner = `${realKind(spec)}/${spec.title}`;
  const state = isWaiting && spec.kind === 'DaemonSet' ? waitingFor(name) : PHASE_NAMES[phase]!;
  return podLine(owner, own, revision, isWaiting ? '' : name, state);
}

export function snapshotOfModel(stepper: Stepper, state: State): Snapshot {
  const { world, codec } = stepper;
  const lines: Snapshot = [];
  for (let i = 0; i < state.count; i++) {
    lines.push(lineOfModelPod(stepper, state.pods[i]!));
  }
  for (const workload of world.workloads) {
    if (workload.spec.kind === 'Pod' || workload.spec.kind === 'DaemonSet') continue;
    const replicas = state.head[codec.offset(workload) + Word.Replicas]!;
    lines.push(`${workload.spec.kind}/${workload.spec.title} wants ${replicas}`);
  }
  for (const budget of comparableBudgets(world)) {
    const { disruptionsAllowed } = budgetStatus(world, codec, state, budget);
    lines.push(`PodDisruptionBudget/${budget.spec.title} allows ${disruptionsAllowed}`);
  }
  return lines.sort();
}

/**
 * When two budgets select a pod, a change of the pod wakes up only one of them (disruption.go getPdbForPod),
 * so the status of the other one is old. It does not matter: the eviction API refuses such a pod anyway.
 */
export function comparableBudgets({ budgets, budgetsOfKind }: World): ModelBudget[] {
  return budgets.filter((_, index) => !budgetsOfKind.some((own) => own.length > 1 && own.includes(index)));
}

export interface Observed {
  pods: KubeObject[];
  replicaSets: KubeObject[];
  /** Deployments, StatefulSets and ReplicaSets without a Deployment. */
  scaled: KubeObject[];
  budgets: KubeObject[];
}

/** `null` for a pod that the model does not keep, because nothing can notice that it is still terminating. */
export function lineOfClusterPod(world: World, { replicaSets }: Observed, pod: KubeObject): string | null {
  const owner = pod.metadata.ownerReferences?.find((reference) => reference.controller);
  const set =
    owner?.kind === 'ReplicaSet' ? replicaSets.find(({ metadata }) => metadata.uid === owner.uid) : null;
  const deployment = set?.metadata.ownerReferences?.[0]?.name ?? deletedDeployment(world, pod);
  const kind = deployment ? 'Deployment' : (owner?.kind ?? 'Pod');
  const name = deployment ?? owner?.name ?? pod.metadata.name;
  const phase = phaseOf(pod);
  const workload = world.workloads.find(
    ({ spec }) => realKind(spec) === kind && spec.name === name && spec.namespace === pod.metadata.namespace,
  );
  if (phase === 'stopping' && workload && !workload.keepsTerminating) return null;
  const hasOrdinal = kind === 'StatefulSet' && !workload?.spec.deletedKind;
  const ordinal = hasOrdinal ? Number(pod.metadata.name.split('-').at(-1)) : null;
  const revision = Number(pod.metadata.annotations?.[MARK.revision] ?? 0);
  const state = phase === 'waiting' && kind === 'DaemonSet' ? waitingFor(targetOf(pod)) : phase;
  return podLine(
    `${kind}/${workload?.spec.title ?? name}`,
    ordinal,
    revision,
    String(pod.spec?.nodeName ?? ''),
    state,
  );
}

/** The ReplicaSet of a deleted Deployment is gone, too; its name was the one of the Deployment and a hash. */
function deletedDeployment({ workloads }: World, { metadata }: KubeObject): string | undefined {
  const owner = metadata.ownerReferences?.find(({ controller }) => controller);
  if (owner?.kind !== 'ReplicaSet') return undefined;
  const name = owner.name.replace(/-[^-]+$/, '');
  return workloads.find(
    ({ spec }) =>
      spec.deletedKind === 'Deployment' && spec.name === name && spec.namespace === metadata.namespace,
  )?.spec.name;
}

export function snapshotOfCluster(world: World, observed: Observed): Snapshot {
  const lines: Snapshot = [];
  for (const pod of observed.pods) {
    const line = lineOfClusterPod(world, observed, pod);
    if (line !== null) lines.push(line);
  }
  for (const { kind, metadata, spec } of observed.scaled) {
    const own = world.workloads.find(
      (workload) => realKind(workload.spec) === kind && isNamed(workload, metadata),
    );
    if (own?.spec.deletedKind) continue;
    lines.push(`${kind}/${own?.spec.title ?? metadata.name} wants ${Number(spec?.replicas)}`);
  }
  const budgets = comparableBudgets(world);
  for (const { metadata, status } of observed.budgets) {
    const own = budgets.find((budget) => isNamed(budget, metadata));
    if (!own) continue;
    lines.push(`PodDisruptionBudget/${own.spec.title} allows ${Number(status?.disruptionsAllowed ?? 0)}`);
  }
  return lines.sort();
}

function isNamed(
  { spec }: { spec: { namespace: string; name: string } },
  { namespace = 'default', name }: KubeObject['metadata'],
): boolean {
  return spec.namespace === namespace && spec.name === name;
}

export function isPodReady(pod: KubeObject): boolean {
  const conditions = (pod.status?.conditions ?? []) as { type: string; status: string }[];
  return conditions.some(({ type, status }) => type === 'Ready' && status === 'True');
}

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/util/daemonset_util.go ReplaceDaemonSetPodNodeNameNodeAffinity */
function targetOf(pod: KubeObject): string {
  const { nodeAffinity } = (pod.spec?.affinity ?? {}) as {
    nodeAffinity?: {
      requiredDuringSchedulingIgnoredDuringExecution?: {
        nodeSelectorTerms: { matchFields?: { key: string; values: string[] }[] }[];
      };
    };
  };
  const terms = nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
  const fields = terms.flatMap(({ matchFields = [] }) => matchFields);
  return fields.find(({ key }) => key === 'metadata.name')?.values[0] ?? '';
}

function phaseOf(pod: KubeObject): string {
  if (pod.metadata.deletionTimestamp) return 'stopping';
  if (!pod.spec?.nodeName) return 'waiting';
  if (pod.status?.phase !== 'Running') return 'starting';
  return isPodReady(pod) ? 'ready' : 'unready';
}
