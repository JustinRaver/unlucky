import type { EventKind } from './options.ts';
import type { Pool } from './reduce.ts';
import { goodRevisionBefore, NodeFlag, Phase, type State, Word } from './state.ts';
import type { Stepper } from './stepper.ts';
import { Step } from './steps.ts';
import type { ModelWorkload } from './world.ts';

/** The things that happen to a cluster. The search decides when. */
export function eventSteps(stepper: Stepper): void {
  const { options } = stepper.world;
  const may = (kind: EventKind) => options.events.has(kind);
  if (may('rollout')) rollouts(stepper, false);
  if (may('bad-rollout')) rollouts(stepper, true);
  if (may('drain')) drains(stepper);
  if (may('scale-down') || may('scale-up')) scalings(stepper, may('scale-down'), may('scale-up'));
  if (stepper.current.head[stepper.codec.layout.failures]! >= options.failureBudget) return;
  if (may('node-failure')) nodeFailures(stepper);
  if (may('zone-failure')) zoneFailures(stepper);
  if (may('crash')) crashes(stepper);
}

function canRollOut({ spec }: ModelWorkload): boolean {
  if (spec.paused) return false;
  // DaemonSets that surge are not modelled; the report says so.
  if (spec.kind === 'DaemonSet') return spec.maxSurge.value === 0;
  return spec.kind === 'Deployment' || spec.kind === 'StatefulSet';
}

function newestRevision(stepper: Stepper, state: State, workload: ModelWorkload): number {
  const at = stepper.offset(workload);
  let newest = state.head[at + Word.Target]!;
  for (let revision = newest + 1; revision < stepper.world.revisions; revision++) {
    if (state.head[at + Word.Spec + revision]! > 0) newest = revision;
  }
  for (let i = 0; i < state.count; i++) {
    const kind = stepper.world.kinds[stepper.codec.kind(state.pods[i]!)]!;
    if (kind.workload === workload.index) newest = Math.max(newest, kind.revision);
  }
  return newest;
}

function rollouts(stepper: Stepper, broken: boolean): void {
  const { world, current } = stepper;
  for (const workload of world.workloads) {
    if (!canRollOut(workload)) continue;
    const revision = newestRevision(stepper, current, workload) + 1;
    if (revision >= world.revisions) continue;
    const at = stepper.offset(workload);
    const next = stepper.begin();
    setTarget(next, at, workload, revision);
    // The number may have belonged to a broken version whose pods are all gone.
    next.head[at + Word.Broken]! &= ~(1 << revision);
    if (broken) next.head[at + Word.Broken]! |= 1 << revision;
    // `kubectl apply` writes the number from the manifest over the one from the autoscaler.
    if (workload.autoscaler && workload.spec.replicasInManifest) {
      next.head[at + Word.Replicas] = workload.spec.replicas;
    }
    stepper.commit(broken ? Step.BadRollout : Step.Rollout, workload.index, revision);
  }
}

export function setTarget(state: State, at: number, workload: ModelWorkload, revision: number): void {
  state.head[at + Word.Target] = revision;
  // Only the ordinals below a partition ever ask for the previous revision of a StatefulSet.
  if (workload.spec.partition === 0) state.head[at + Word.Current] = revision;
}

export function revertSteps(stepper: Stepper): void {
  for (const workload of stepper.world.workloads) {
    const at = stepper.offset(workload);
    const target = stepper.current.head[at + Word.Target]!;
    const broken = stepper.current.head[at + Word.Broken]!;
    if (!(broken & (1 << target))) continue;
    const revision = goodRevisionBefore(broken, target);
    setTarget(stepper.begin(), at, workload, revision);
    stepper.commit(Step.Revert, workload.index, revision);
  }
}

/** Runs `hit` for each node that an event can hit, in each of the ways to fill it from its pool. */
function eachTarget(stepper: Stepper, hit: (state: State, node: number, occupied: boolean) => void): void {
  const { world, codec, current } = stepper;
  const occupied = new Set<number>();
  for (let i = 0; i < current.count; i++) occupied.add(codec.node(current.pods[i]!));
  world.nodes.forEach((_, node) => {
    const pool = world.poolOfNode[node];
    if (pool?.holder === node || stepper.flags(node) & NodeFlag.Gone) return;
    if (!pool || stepper.isDistinct(node)) {
      hit(stepper.begin(), node, occupied.has(node));
      return;
    }
    // The other fresh nodes of the pool are the same.
    if (node !== pool.members.find((member) => !stepper.isDistinct(member))) return;
    if (stepper.isUp(pool.holder)) eachFilling(stepper, pool.holder, node, (state) => hit(state, node, true));
  });
}

/**
 * Pods that have not started yet stay with the holder: an event that hits them only delays them, and they may
 * take any time anyway.
 */
function eachFilling(stepper: Stepper, holder: number, node: number, use: (state: State) => void): void {
  const { codec } = stepper;
  const groups: { index: number; count: number; pod: number }[] = [];
  stepper.eachPodGroup((pod, index, count) => {
    const phase = codec.phase(pod);
    if (codec.node(pod) !== holder || phase === Phase.Unscheduled || phase === Phase.Bound) return;
    groups.push({ index, count, pod });
  });
  const taken = groups.map(() => 0);
  const choose = (group: number) => {
    if (group < groups.length) {
      for (taken[group] = 0; taken[group]! <= groups[group]!.count; taken[group]!++) choose(group + 1);
      return;
    }
    if (taken.every((count) => count === 0)) return;
    const state = stepper.begin();
    groups.forEach(({ index, pod }, at) => {
      const moved = codec.pack(codec.kind(pod), node, codec.phase(pod));
      for (let i = 0; i < taken[at]!; i++) state.pods[index + i] = moved;
    });
    use(state);
  };
  choose(0);
}

function drains(stepper: Stepper): void {
  const { world, codec } = stepper;
  const draining = world.nodes.filter((_, node) => stepper.flags(node) & NodeFlag.Draining).length;
  if (draining >= world.options.parallelDrains) return;
  eachTarget(stepper, (state, node, occupied) => {
    // An empty node matters only where its absence can keep another pod waiting.
    const flags = stepper.flags(node);
    if (flags !== 0 && (flags !== NodeFlag.Cordoned || !occupied)) return;
    if (!occupied && !world.constrainedPlacement) return;
    state.head[codec.layout.node + node] = NodeFlag.Cordoned | NodeFlag.Draining;
    stepper.commit(Step.Drain, node);
  });
}

function nodeFailures(stepper: Stepper): void {
  const { layout } = stepper.codec;
  eachTarget(stepper, (state, node) => {
    if (!stepper.isUp(node)) return;
    state.head[layout.failures]!++;
    state.head[layout.node + node]! |= NodeFlag.Down;
    stepper.commit(Step.NodeFailure, node);
  });
}

function zoneFailures(stepper: Stepper): void {
  const { zoneOfNode, options, pools, poolOfNode } = stepper.world;
  for (const zone of new Set(zoneOfNode)) {
    const nodes = [...zoneOfNode.keys()].filter(
      (node) => zoneOfNode[node] === zone && !(stepper.flags(node) & NodeFlag.Gone),
    );
    if (nodes.length === 0) continue;
    if ((poolOfNode[nodes[0]!]?.largestZone ?? 0) > 0) continue;
    if (!nodes.some((node) => stepper.isUp(node))) continue;
    // The failure of a zone with one node is the failure of this node.
    if (nodes.length === 1 && options.events.has('node-failure')) continue;
    failTogether(stepper, stepper.begin(), nodes);
  }
  for (const pool of pools) if (pool.largestZone > 0) looseZoneFailures(stepper, pool);
}

function failTogether(stepper: Stepper, state: State, nodes: number[]): void {
  const { layout } = stepper.codec;
  state.head[layout.failures]!++;
  for (const node of nodes) state.head[layout.node + node]! |= NodeFlag.Down;
  stepper.commit(Step.ZoneFailure, nodes[0]!);
}

/**
 * Nothing says yet which nodes of the pool share a zone, so a zone may hold any of the nodes that events hit
 * before, and one more that stands for the rest of the zone. The rest may be empty.
 */
function looseZoneFailures(stepper: Stepper, pool: Pool): void {
  const fresh = pool.members.find((node) => !stepper.isDistinct(node));
  const known = pool.members.filter((node) => stepper.isDistinct(node) && stepper.isUp(node));
  // The failure of a zone with one node is the failure of this node.
  const least = stepper.world.options.events.has('node-failure') ? 2 : 1;
  for (let choice = 0; choice < 1 << known.length; choice++) {
    const nodes = known.filter((_, index) => choice & (1 << index));
    if (nodes.length >= least && nodes.length <= pool.largestZone) {
      failTogether(stepper, stepper.begin(), nodes);
    }
    if (fresh === undefined || nodes.length + 1 < least || nodes.length + 1 > pool.largestZone) continue;
    eachFilling(stepper, pool.holder, fresh, (state) => failTogether(stepper, state, [fresh, ...nodes]));
  }
}

function crashes(stepper: Stepper): void {
  const { codec } = stepper;
  stepper.eachPodGroup((pod, index) => {
    const phase = codec.phase(pod);
    if ((phase !== Phase.Ready && phase !== Phase.Available) || !stepper.isUp(codec.node(pod))) return;
    const next = stepper.begin();
    next.head[codec.layout.failures]!++;
    next.pods[index] = codec.withPhase(pod, Phase.Unready);
    stepper.commit(Step.Crash, pod);
  });
}

function scalings(stepper: Stepper, down: boolean, up: boolean): void {
  for (const workload of stepper.world.workloads) {
    if (!workload.autoscaler) continue;
    const at = stepper.offset(workload) + Word.Replicas;
    const now = stepper.current.head[at]!;
    const { mayScaleDown, mayScaleUp } = workload.autoscaler;
    for (const replicas of workload.replicaChoices) {
      if (replicas < now ? !(down && mayScaleDown) : replicas > now ? !(up && mayScaleUp) : true) continue;
      stepper.begin().head[at] = replicas;
      if (workload.spec.kind === 'ReplicaSet') stepper.next.head[at - Word.Replicas + Word.Spec] = replicas;
      stepper.commit(replicas < now ? Step.ScaleDown : Step.ScaleUp, workload.index, replicas);
    }
  }
}
