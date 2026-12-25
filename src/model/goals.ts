import { NodeFlag, Phase, type State, Word } from './state.ts';
import type { Stepper } from './stepper.ts';
import type { ModelService, ModelWorkload } from './world.ts';

/** Pods that really answer: ready, and on a machine that runs. */
export function readyEndpoints({ codec }: Stepper, state: State, service: ModelService): number {
  let ready = 0;
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const phase = codec.phase(pod);
    if (phase !== Phase.Ready && phase !== Phase.Available) continue;
    if (service.kinds[codec.kind(pod)] === 0) continue;
    if ((state.head[codec.layout.node + codec.node(pod)]! & NodeFlag.Down) === 0) ready++;
  }
  return ready;
}

/**
 * The drain of a machine that never comes back waits for ever, too, whatever the manifests say. So it does not
 * count: a report of it would be true for every workload.
 */
export function isDraining(stepper: Stepper, state: State): boolean {
  const { world, codec } = stepper;
  for (let node = 0; node < world.nodes.length; node++) {
    const flags = state.head[codec.layout.node + node]!;
    if (flags & NodeFlag.Draining && !isLostForEver(stepper, state, node)) return true;
  }
  return false;
}

function isLostForEver({ world, codec }: Stepper, state: State, node: number): boolean {
  return !world.options.nodesReturn && (state.head[codec.layout.node + node]! & NodeFlag.Down) !== 0;
}

export function hasBrokenTarget({ codec }: Stepper, state: State, workload: ModelWorkload): boolean {
  const at = codec.offset(workload);
  return (state.head[at + Word.Broken]! & (1 << state.head[at + Word.Target]!)) !== 0;
}

/**
 * Every wanted pod exists in the wanted version and is available. A pod in deletion does not count: on a machine
 * that never comes back it stays for ever, and where a controller waits for it, a wanted pod is missing.
 */
export function hasWantedState(stepper: Stepper, state: State, workload: ModelWorkload): boolean {
  const { world, codec } = stepper;
  const at = codec.offset(workload);
  const target = state.head[at + Word.Target]!;
  const { kind: workloadKind, partition, strategy } = workload.spec;
  let available = 0;
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const kind = world.kinds[codec.kind(pod)]!;
    if (kind.workload !== workload.index || codec.phase(pod) === Phase.Terminating) continue;
    // Every DaemonSet has a pod on a machine that never comes back; that says nothing about the manifests.
    if (workloadKind === 'DaemonSet' && isLostForEver(stepper, state, codec.node(pod))) continue;
    if (codec.phase(pod) !== Phase.Available) return false;
    const mayBeOld = strategy === 'OnDelete' || (workloadKind === 'StatefulSet' && kind.ordinal < partition);
    if (kind.revision !== target && !mayBeOld) return false;
    available++;
  }
  // The controller fills every node that it can; which nodes these are changes with the cluster.
  if (workloadKind === 'DaemonSet') return true;
  const replicas = state.head[at + Word.Replicas]!;
  if (workload.autoscaler && replicas > 0 && replicas < workload.autoscaler.minReplicas) return false;
  return available === replicas;
}
