import { allowedSize } from './world.ts';
import { Eviction, judgeEviction } from './disruption.ts';
import { NodeFlag, Phase, type State, Word } from './state.ts';
import type { Stepper } from './stepper.ts';
import { Step } from './steps.ts';

/** Kubelets, `kubectl drain`, machines and the passing of time: free in their order, never in a hurry. */
export function worldSteps(stepper: Stepper): void {
  kubeletSteps(stepper);
  drainSteps(stepper);
  failureSteps(stepper);
  autoscalerSteps(stepper);
}

function autoscalerSteps(stepper: Stepper): void {
  for (const workload of stepper.world.workloads) {
    if (!workload.autoscaler) continue;
    const at = stepper.offset(workload) + Word.Replicas;
    const now = stepper.current.head[at]!;
    const allowed = allowedSize(workload, now);
    if (now === allowed) continue;
    stepper.begin().head[at] = allowed;
    stepper.commit(Step.AutoscalerRestores, workload.index, allowed);
  }
}

/**
 * A healthy pod goes from Pending to ready in one step. The time in between, running but not ready, would
 * only make evictions harder, so the search loses no way to break a service.
 */
function kubeletSteps(stepper: Stepper): void {
  const { codec, current } = stepper;
  stepper.eachPodGroup((pod, index) => {
    const phase = codec.phase(pod);
    if (phase === Phase.Unscheduled || phase === Phase.Available || !stepper.isUp(codec.node(pod))) return;
    const become = (step: Step, to: number) => {
      stepper.begin().pods[index] = codec.withPhase(pod, to);
      stepper.commit(step, pod);
    };
    switch (phase) {
      case Phase.Bound:
      case Phase.Unready:
        if (!stepper.isBroken(current, pod)) {
          const waits = stepper.workloadOf(pod).spec.minReadySeconds > 0;
          become(Step.PodReady, waits ? Phase.Ready : Phase.Available);
        } else if (phase === Phase.Bound) {
          become(Step.PodStarted, Phase.Unready);
        }
        break;
      case Phase.Ready:
        become(Step.PodAvailable, Phase.Available);
        break;
      case Phase.Terminating:
        stepper.begin().removeAt(index);
        stepper.commit(Step.PodGone, pod);
        break;
    }
  });
}

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/staging/src/k8s.io/kubectl/pkg/drain/drain.go */
function drainSteps(stepper: Stepper): void {
  const { world, codec } = stepper;
  for (let node = 0; node < world.nodes.length; node++) {
    const flags = stepper.flags(node);
    if (!(flags & NodeFlag.Draining)) continue;
    let empty = true;
    stepper.eachPodGroup((pod) => {
      const phase = codec.phase(pod);
      if (codec.node(pod) !== node || phase === Phase.Unscheduled || codec.isLate(pod)) return;
      if (stepper.workloadOf(pod).spec.kind === 'DaemonSet') return;
      empty = false;
      if (phase === Phase.Terminating) return;
      const budgets = world.budgetsOfKind[codec.kind(pod)]!;
      const verdict = judgeEviction(
        phase,
        budgets.map((index) => world.budgets[index]!),
        (budget) => stepper.budgetSeen(budget),
      );
      if (verdict >= Eviction.Refused) return;
      const next = stepper.begin();
      if (verdict === Eviction.WithinBudget && codec.layout.budgetSize > 0) {
        next.head[codec.layout.budget + budgets[0]! * codec.layout.budgetSize]!--;
      }
      stepper.terminate(next, pod);
      stepper.commit(Step.Evict, pod, verdict);
    });
    if (empty && !(flags & NodeFlag.Down)) completeDrain(stepper, node);
  }
}

const AFTER_DRAIN = { return: 0, stay: NodeFlag.Cordoned, leave: NodeFlag.Gone } as const;

function completeDrain(stepper: Stepper, node: number): void {
  const { world, codec } = stepper;
  const next = stepper.begin();
  const flags = AFTER_DRAIN[world.options.drainedNodes];
  next.head[codec.layout.node + node] = flags;
  for (let i = next.count - 1; i >= 0; i--) {
    const pod = next.pods[i]!;
    if (codec.node(pod) !== node) continue;
    // The garbage collector deletes the pods of a node that is gone.
    if (flags === NodeFlag.Gone) next.removeAt(i);
    else next.pods[i] = codec.asListed(pod);
  }
  stepper.commit(Step.DrainDone, node);
}

function failureSteps(stepper: Stepper): void {
  const { world } = stepper;
  const zones = new Set<number>();
  world.nodes.forEach((_, node) => {
    if (!stepper.isUp(node)) zones.add(world.zoneOfNode[node]!);
  });
  for (const zone of zones) {
    const down = world.nodes
      .map((_, node) => node)
      .filter((node) => world.zoneOfNode[node] === zone && !stepper.isUp(node));
    const silent = down.filter((node) => !(stepper.flags(node) & NodeFlag.Detected));
    if (silent.length > 0) detect(stepper, zone, silent);
    // The last signs of life of two machines can lie on both sides of a pass of the node controller.
    if (world.options.races && silent.length > 1) for (const node of silent) detect(stepper, zone, [node]);
    if (!world.options.nodesReturn) continue;
    bringBack(stepper, zone, down);
    // Machines need different times to start, and the first one that is ready can get all the waiting pods.
    if (down.length > 1) for (const node of down) bringBack(stepper, zone, [node]);
  }
  // When no node is ready, the node controller blames its own network and stops all evictions:
  // https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/nodelifecycle/node_lifecycle_controller.go handleDisruption
  const looksAlive = (node: number) => !(stepper.flags(node) & (NodeFlag.Detected | NodeFlag.Gone));
  if (!world.nodes.some((_, node) => looksAlive(node))) return;
  world.nodes.forEach((_, node) => {
    if (stepper.flags(node) & NodeFlag.Detected) evictByTaint(stepper, node);
  });
}

/** https://kubernetes.io/docs/concepts/architecture/nodes/#node-controller */
function detect(stepper: Stepper, zone: number, silent: number[]): void {
  const { codec } = stepper;
  const next = stepper.begin();
  for (const node of silent) next.head[codec.layout.node + node]! |= NodeFlag.Detected;
  markUnready(stepper, next, silent);
  stepper.commit(Step.NodeDetected, zone);
}

/** The machine starts again: containers restart, and the kubelet completes deletions that waited for it. */
function bringBack(stepper: Stepper, zone: number, down: number[]): void {
  const { codec } = stepper;
  const next = stepper.begin();
  for (const node of down) next.head[codec.layout.node + node]! &= NodeFlag.Cordoned | NodeFlag.Draining;
  markUnready(stepper, next, down);
  for (let i = next.count - 1; i >= 0; i--) {
    const pod = next.pods[i]!;
    if (codec.phase(pod) === Phase.Terminating && down.includes(codec.node(pod))) next.removeAt(i);
  }
  stepper.commit(Step.NodeBack, zone);
}

function markUnready({ codec }: Stepper, state: State, nodes: number[]): void {
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const phase = codec.phase(pod);
    if ((phase === Phase.Ready || phase === Phase.Available) && nodes.includes(codec.node(pod))) {
      state.pods[i] = codec.withPhase(pod, Phase.Unready);
    }
  }
}

/** Pods that tolerate the taint for a shorter time go first; nobody asks a PodDisruptionBudget. */
function evictByTaint(stepper: Stepper, node: number): void {
  const { codec, current } = stepper;
  let shortest = Infinity;
  const leaving: { pod: number; seconds: number }[] = [];
  for (let i = 0; i < current.count; i++) {
    const pod = current.pods[i]!;
    const phase = codec.phase(pod);
    if (codec.node(pod) !== node || phase === Phase.Terminating || phase === Phase.Unscheduled) continue;
    const seconds = stepper.classOf(pod).unreachableSeconds;
    if (seconds === null) continue;
    leaving.push({ pod, seconds });
    shortest = Math.min(shortest, seconds);
  }
  if (leaving.length === 0) return;
  const next = stepper.begin();
  for (const { pod, seconds } of leaving) if (seconds === shortest) stepper.terminate(next, pod);
  stepper.commit(Step.TaintEviction, node, shortest);
}
