import { budgetStatus } from '../model/disruption.ts';
import { Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import type { World } from '../model/world.ts';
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

export function snapshotOfModel({ world, codec }: Stepper, state: State): Snapshot {
  const lines: Snapshot = [];
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const { workload, revision, ordinal } = world.kinds[codec.kind(pod)]!;
    const { spec } = world.workloads[workload]!;
    const phase = codec.phase(pod);
    const node = phase === Phase.Unscheduled ? '' : world.nodes[codec.node(pod)]!.name;
    const own = spec.kind === 'StatefulSet' ? ordinal : null;
    lines.push(podLine(`${spec.kind}/${spec.name}`, own, revision, node, PHASE_NAMES[phase]!));
  }
  for (const workload of world.workloads) {
    if (workload.spec.kind === 'Pod' || workload.spec.kind === 'DaemonSet') continue;
    const replicas = state.head[codec.offset(workload) + Word.Replicas]!;
    lines.push(`${workload.spec.kind}/${workload.spec.name} wants ${replicas}`);
  }
  for (const budget of world.budgets) {
    const { disruptionsAllowed } = budgetStatus(world, codec, state, budget);
    lines.push(`PodDisruptionBudget/${budget.spec.name} allows ${disruptionsAllowed}`);
  }
  return lines.sort();
}

export interface Observed {
  pods: KubeObject[];
  replicaSets: KubeObject[];
  /** Deployments, StatefulSets and ReplicaSets without a Deployment. */
  scaled: KubeObject[];
  budgets: KubeObject[];
}

export function snapshotOfCluster(world: World, observed: Observed): Snapshot {
  const lines: Snapshot = [];
  const deploymentOf = new Map(
    observed.replicaSets.map(({ metadata }) => [metadata.uid, metadata.ownerReferences?.[0]?.name ?? null]),
  );
  for (const pod of observed.pods) {
    const owner = pod.metadata.ownerReferences?.find((reference) => reference.controller);
    const deployment = owner?.kind === 'ReplicaSet' ? deploymentOf.get(owner.uid) : null;
    const kind = deployment ? 'Deployment' : (owner?.kind ?? 'Pod');
    const name = deployment ?? owner?.name ?? pod.metadata.name;
    const workload = world.workloads.find(({ spec }) => spec.kind === kind && spec.name === name);
    const phase = phaseOf(pod);
    // The model forgets a pod at once when nothing can notice that it is still terminating.
    if (phase === 'stopping' && workload && !workload.keepsTerminating) continue;
    const ordinal = kind === 'StatefulSet' ? Number(pod.metadata.name.split('-').at(-1)) : null;
    const revision = Number(pod.metadata.annotations?.[MARK.revision] ?? 0);
    lines.push(podLine(`${kind}/${name}`, ordinal, revision, String(pod.spec?.nodeName ?? ''), phase));
  }
  for (const { kind, metadata, spec } of observed.scaled) {
    lines.push(`${kind}/${metadata.name} wants ${Number(spec?.replicas)}`);
  }
  for (const { metadata, status } of observed.budgets) {
    lines.push(`PodDisruptionBudget/${metadata.name} allows ${Number(status?.disruptionsAllowed ?? 0)}`);
  }
  return lines.sort();
}

export function isPodReady(pod: KubeObject): boolean {
  const conditions = (pod.status?.conditions ?? []) as { type: string; status: string }[];
  return conditions.some(({ type, status }) => type === 'Ready' && status === 'True');
}

function phaseOf(pod: KubeObject): string {
  if (pod.metadata.deletionTimestamp) return 'stopping';
  if (!pod.spec?.nodeName) return 'waiting';
  if (pod.status?.phase !== 'Running') return 'starting';
  return isPodReady(pod) ? 'ready' : 'unready';
}
