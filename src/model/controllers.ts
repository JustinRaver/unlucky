import { syncDaemonSet, type DaemonNode } from './daemonset.ts';
import { syncDeployment, type DeploymentView } from './deployment.ts';
import { budgetStatus, isHealthy } from './disruption.ts';
import { scaledValue } from '../manifest/quantity.ts';
import { planPreemption } from './preemption.ts';
import { chooseVictims, type VictimGroup } from './replicaset.ts';
import { preferredNodes } from './scoring.ts';
import { NodeFlag, Phase, Word } from './state.ts';
import { acceptedCreations, syncStatefulSet, type StatefulPod } from './statefulset.ts';
import type { Stepper } from './stepper.ts';
import { Step } from './steps.ts';
import { kindOf, type ModelWorkload } from './world.ts';

export function controllerSteps(stepper: Stepper): void {
  for (const workload of stepper.world.workloads) {
    switch (workload.spec.kind) {
      case 'Deployment':
        syncDeploymentStep(stepper, workload);
        manageReplicas(stepper, workload);
        break;
      case 'ReplicaSet':
        manageReplicas(stepper, workload);
        break;
      case 'StatefulSet':
        syncStatefulSetStep(stepper, workload);
        break;
      case 'DaemonSet':
        syncDaemonSetSteps(stepper, workload);
        break;
    }
  }
  // The other controllers do not look at whether a pending pod has a node, so with controllers first it is
  // enough to let the scheduler come last. The one exception is a pod that a ReplicaSet deletes in the same
  // moment: it goes first whether it has a node or not, because it is still pending.
  if (!stepper.filter.controllersFirst || stepper.steps === 0) scheduleSteps(stepper);
  if (stepper.world.options.races) syncBudgetSteps(stepper);
}

function isAvailable(phase: number): boolean {
  return phase === Phase.Available;
}

function syncDeploymentStep(stepper: Stepper, workload: ModelWorkload): void {
  const { world, codec, current } = stepper;
  const { revisions } = world;
  const at = stepper.offset(workload);
  const { spec } = workload;
  const view: DeploymentView = {
    replicas: current.head[at + Word.Replicas]!,
    target: current.head[at + Word.Target]!,
    spec: Array.from(current.head.subarray(at + Word.Spec, at + Word.Spec + revisions)),
    desired: Array.from(current.head.subarray(at + Word.Spec + revisions, at + Word.Spec + 2 * revisions)),
    available: stepper.availablePods(current, workload),
  };
  let oldPodsExist = false;
  for (let i = 0; i < current.count; i++) {
    const pod = current.pods[i]!;
    const kind = world.kinds[codec.kind(pod)]!;
    if (kind.workload !== workload.index) continue;
    if (kind.revision !== view.target) oldPodsExist = true;
  }
  const strategy = spec.strategy === 'Recreate' ? 'Recreate' : 'RollingUpdate';
  if (!syncDeployment(view, strategy, spec, spec.paused, oldPodsExist)) return;
  const next = stepper.begin();
  next.head.set(view.spec, at + Word.Spec);
  next.head.set(view.desired, at + Word.Spec + revisions);
  stepper.commit(Step.SyncDeployment, workload.index);
}

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/replicaset/replica_set.go manageReplicas */
function manageReplicas(stepper: Stepper, workload: ModelWorkload): void {
  const { world, codec, current } = stepper;
  const specs = stepper.offset(workload) + Word.Spec;
  for (let revision = 0; revision < world.revisions; revision++) {
    const kind = kindOf(workload, revision);
    const surplus = stepper.activeCount(current, kind) - current.head[specs + revision]!;
    if (surplus > 0) {
      deletePods(stepper, workload, kind, surplus);
    } else if (surplus < 0 && !workload.createsFreely) {
      const room = stepper.quotaRoom(current, workload, revision);
      if (room === 0) continue;
      const count = stepper.isQuotaContested(current, room) ? 1 : -surplus;
      const next = stepper.begin();
      for (let i = 0; i < count; i++) next.add(codec.pack(kind, -1, Phase.Unscheduled));
      stepper.commit(Step.CreatePods, kind, count);
    }
  }
}

function deletePods(stepper: Stepper, workload: ModelWorkload, kind: number, surplus: number): void {
  const { codec, current } = stepper;
  const activeOnNode = new Map<number, number>();
  for (let i = 0; i < current.count; i++) {
    const pod = current.pods[i]!;
    if (stepper.workloadOf(pod) !== workload || codec.phase(pod) === Phase.Terminating) continue;
    const node = placedOn(stepper, pod);
    activeOnNode.set(node, (activeOnNode.get(node) ?? 0) + 1);
  }
  const ranksByNode = workload.spec.kind === 'Deployment' && stepper.world.pools.length === 0;
  const pods: number[] = [];
  const groups: VictimGroup[] = [];
  stepper.eachPodGroup((pod, _, count) => {
    const phase = codec.phase(pod);
    if (codec.kind(pod) !== kind || phase === Phase.Terminating) return;
    pods.push(pod);
    groups.push({
      count,
      scheduled: phase !== Phase.Unscheduled,
      running: phase >= Phase.Unready,
      ready: phase >= Phase.Ready,
      // A ReplicaSet without a Deployment does not look at the nodes at all (getReplicaSetsWithSameController
      // finds nothing), and nobody knows which pods of a pool share a node.
      colocated: ranksByNode ? activeOnNode.get(placedOn(stepper, pod))! : 0,
    });
  });
  for (const choice of chooseVictims(groups, surplus)) {
    const next = stepper.begin();
    choice.forEach((count, group) => {
      for (let i = 0; i < count; i++) stepper.terminate(next, pods[group]!);
    });
    stepper.commit(Step.DeletePods, kind, surplus);
  }
}

/** The node that a pod runs on; a nominated node does not count. */
function placedOn({ codec }: Stepper, pod: number): number {
  return codec.phase(pod) === Phase.Unscheduled ? -1 : codec.node(pod);
}

function syncStatefulSetStep(stepper: Stepper, workload: ModelWorkload): void {
  const { world, codec, current } = stepper;
  const at = stepper.offset(workload);
  const pods = new Array<StatefulPod | null>(workload.ordinals).fill(null);
  const codes = new Array<number>(workload.ordinals).fill(-1);
  for (let i = 0; i < current.count; i++) {
    const pod = current.pods[i]!;
    const kind = world.kinds[codec.kind(pod)]!;
    if (kind.workload !== workload.index) continue;
    const phase = codec.phase(pod);
    codes[kind.ordinal] = pod;
    pods[kind.ordinal] = {
      revision: kind.revision,
      available: isAvailable(phase),
      terminating: phase === Phase.Terminating,
    };
  }
  const actions = syncStatefulSet(
    {
      replicas: current.head[at + Word.Replicas]!,
      pods,
      currentRevision: current.head[at + Word.Current]!,
      updateRevision: current.head[at + Word.Target]!,
    },
    {
      parallel: workload.spec.parallel,
      partition: workload.spec.partition,
      onDelete: workload.spec.strategy === 'OnDelete',
    },
  );
  const wanted = actions.create.length;
  const room = Math.min(
    ...[Infinity, ...actions.create.map(({ revision }) => stepper.quotaRoom(current, workload, revision))],
  );
  // An error while creating a pod ends the pass.
  const remove = room < wanted ? [] : actions.remove;
  if (Math.min(wanted, room) + remove.length === 0) return;
  const contested = room < Infinity && wanted > 0 && stepper.isQuotaContested(current, room);
  const shares = contested ? Array.from({ length: Math.min(wanted, room) }, (_, index) => index + 1) : [room];
  for (const accepted of shares.flatMap((share) =>
    acceptedCreations(
      wanted,
      share,
      workload.spec.parallel,
      actions.create.map(({ ordinal }) => ordinal),
    ),
  )) {
    const next = stepper.begin();
    for (const index of accepted) {
      const { ordinal, revision } = actions.create[index]!;
      next.add(codec.pack(kindOf(workload, revision, ordinal), -1, Phase.Unscheduled));
    }
    for (const ordinal of remove) stepper.terminate(next, codes[ordinal]!);
    stepper.commit(Step.SyncStatefulSet, workload.index, accepted.length);
  }
}

function syncDaemonSetSteps(stepper: Stepper, workload: ModelWorkload): void {
  const { world, codec, current } = stepper;
  const target = current.head[stepper.offset(workload) + Word.Target]!;
  const kind = kindOf(workload, target);
  const rules = world.rules[kind]!;
  const codes: number[] = [];
  const nodes = world.nodes.map((_, node): DaemonNode => {
    // Room and rules between pods do not matter here: a pod that does not fit waits for its node.
    const eligible =
      rules.allowedNodes[node] === 1 &&
      (stepper.flags(node) & NodeFlag.Gone) === 0 &&
      (rules.toleratesUnreachable || (stepper.flags(node) & NodeFlag.Detected) === 0);
    return { eligible, isLeft: rules.keepsPods[node] === 0, pods: [], terminating: false };
  });
  for (let i = 0; i < current.count; i++) {
    const pod = current.pods[i]!;
    const { workload: owner, revision } = world.kinds[codec.kind(pod)]!;
    if (owner !== workload.index) continue;
    const node = nodes[codec.node(pod)]!;
    const phase = codec.phase(pod);
    if (phase === Phase.Terminating) node.terminating = true;
    else {
      node.pods.push({ revision, available: isAvailable(phase) });
      codes[codec.node(pod)] = pod;
    }
  }
  const wanted = nodes.filter(({ eligible }) => eligible).length;
  const limit = Math.max(Math.min(1, wanted), scaledValue(workload.spec.maxUnavailable, wanted, 'up'));
  const actions = syncDaemonSet(nodes, target, limit, workload.spec.strategy === 'OnDelete');
  const room = stepper.quotaRoom(current, workload);
  const phase = world.constrainedPlacement ? Phase.Unscheduled : Phase.Bound;
  if (room > 0 && actions.create.length > 0) {
    // The controller creates them side by side in no fixed order, so with a quota any node can be the lucky one.
    const batches = stepper.isQuotaContested(current, room)
      ? actions.create.map((node) => [node])
      : [actions.create];
    for (const batch of batches) {
      const next = stepper.begin();
      for (const node of batch) next.add(codec.pack(kind, node, phase));
      stepper.commit(Step.SyncDaemonSet, workload.index, batch.length);
    }
  }
  if (actions.replaceNow.length > 0) {
    const next = stepper.begin();
    for (const node of actions.replaceNow) stepper.terminate(next, codes[node]!);
    stepper.commit(Step.SyncDaemonSet, workload.index, 0);
  }
  for (const node of actions.replaceOne) {
    stepper.terminate(stepper.begin(), codes[node]!);
    stepper.commit(Step.SyncDaemonSet, workload.index, 0);
  }
}

function scheduleSteps(stepper: Stepper): void {
  const { world, codec, scheduler, current, filter } = stepper;
  let done = false;
  stepper.eachPodGroup((pod, index) => {
    if (done || codec.phase(pod) !== Phase.Unscheduled) return;
    const kind = codec.kind(pod);
    let nodes = scheduler.feasibleNodes(current, kind);
    const pinned = stepper.pinnedNode(pod);
    if (pinned >= 0) nodes = nodes.filter((node) => node === pinned);
    if (nodes.length === 0) {
      preemptSteps(stepper, pod, index);
      return;
    }
    // Without constraints between pods the order in which they are placed changes nothing.
    done = filter.controllersFirst && !filter.preferredNodes && !world.constrainedPlacement;
    if (world.pools.length > 0) nodes = nodes.filter((node) => stepper.isDistinct(node));
    if (filter.preferredNodes) nodes = preferredNodes(world, codec, current, kind, nodes);
    for (const node of nodes) {
      const placed = codec.pack(kind, node, Phase.Bound);
      stepper.begin().pods[index] = stepper.flags(node) & NodeFlag.Draining ? codec.asLate(placed) : placed;
      stepper.commit(Step.Schedule, pod, node);
    }
  });
}

function preemptSteps(stepper: Stepper, pod: number, index: number): void {
  const { world, codec, scheduler, current } = stepper;
  if (!world.constrainedPlacement) return;
  const plans = planPreemption(
    world,
    codec,
    scheduler,
    current,
    pod,
    (budget) => stepper.budgetSeen(world.budgets[budget]!).disruptionsAllowed,
  );
  for (const { node, victims } of plans) {
    const next = stepper.begin();
    next.pods[index] = codec.pack(codec.kind(pod), node, Phase.Unscheduled);
    for (const victim of victims) {
      if (codec.phase(current.pods[victim]!) !== Phase.Terminating) {
        stepper.terminate(next, current.pods[victim]!);
      }
    }
    stepper.commit(Step.Preempt, pod, node);
  }
}

function syncBudgetSteps(stepper: Stepper): void {
  const { world, codec, current } = stepper;
  const { budget: at, budgetSize } = codec.layout;
  world.budgets.forEach((budget, index) => {
    const status = budgetStatus(world, codec, current, budget);
    const allowed = at + index * budgetSize;
    const healthy = Number(isHealthy(status));
    if (current.head[allowed] === status.disruptionsAllowed && current.head[allowed + 1] === healthy) return;
    const next = stepper.begin();
    next.head[allowed] = status.disruptionsAllowed;
    next.head[allowed + 1] = healthy;
    stepper.commit(Step.SyncBudget, index);
  });
}
