import { controllerSteps } from './controllers.ts';
import { budgetStatus, isHealthy } from './disruption.ts';
import { eventSteps, revertSteps } from './events.ts';
import { Scheduler } from './scheduler.ts';
import { Codec, NodeFlag, Phase, State, Word } from './state.ts';
import type { Step } from './steps.ts';
import {
  kindOf,
  type ModelBudget,
  type ModelQuota,
  type ModelWorkload,
  type PodClass,
  type World,
} from './world.ts';
import { worldSteps } from './world-steps.ts';

export interface StepFilter {
  events: boolean;
  /** Controllers finish their work before anything else happens. */
  controllersFirst: boolean;
  /** The scheduler takes only nodes that its default scoring likes best. */
  preferredNodes: boolean;
}

/** `subject` and `detail` depend on the step; {@link describeStep} explains them. */
export type Visit = (step: Step, subject: number, detail: number) => void;

/** Lists all steps out of a state. The successor is in `next` while `visit` runs. */
export class Stepper {
  readonly world: World;
  readonly codec: Codec;
  readonly scheduler: Scheduler;
  readonly current: State;
  readonly next: State;
  /** Pods that the running step deletes, as they were before it. */
  readonly victims: number[] = [];
  filter: StepFilter = { events: true, controllersFirst: false, preferredNodes: false };
  #visit: Visit = () => {};
  #steps = 0;

  constructor(world: World) {
    this.world = world;
    this.codec = new Codec(world);
    this.scheduler = new Scheduler(world, this.codec);
    this.current = this.newState();
    this.next = this.newState();
  }

  newState(): State {
    return new State(this.codec.layout.length);
  }

  /** `current` must hold the state, with sorted pods. */
  expand(visit: Visit): void {
    this.#visit = visit;
    this.#steps = 0;
    controllerSteps(this);
    if (this.filter.controllersFirst && this.#steps > 0) return;
    worldSteps(this);
    revertSteps(this);
    if (this.filter.events) eventSteps(this);
  }

  /** Only the steps of the controllers and the scheduler. */
  expandControllers(visit: Visit): void {
    this.#visit = visit;
    this.#steps = 0;
    controllerSteps(this);
  }

  /** Starts a new successor. */
  begin(): State {
    this.next.copyFrom(this.current);
    this.victims.length = 0;
    return this.next;
  }

  /** Completes the successor and hands it out. */
  commit(step: Step, subject: number, detail = 0): void {
    this.#steps++;
    this.settle(this.next);
    this.#visit(step, subject, detail);
  }

  /** What follows without a choice and without a way to notice the delay. */
  settle(state: State): void {
    this.#createMissingPods(state);
    this.#completeRollouts(state);
    if (this.world.options.races) this.#raiseBudgets(state);
  }

  /** Number of successors since `expand` began. */
  get steps(): number {
    return this.#steps;
  }

  offset(workload: ModelWorkload): number {
    return this.codec.offset(workload);
  }

  workloadOf(pod: number): ModelWorkload {
    return this.world.workloads[this.world.kinds[this.codec.kind(pod)]!.workload]!;
  }

  classOf(pod: number): PodClass {
    return this.world.kinds[this.codec.kind(pod)]!.pod;
  }

  /** The only node for a pod of a DaemonSet, or -1. */
  pinnedNode(pod: number): number {
    return this.workloadOf(pod).spec.kind === 'DaemonSet' ? this.codec.node(pod) : -1;
  }

  flags(node: number): number {
    return this.current.head[this.codec.layout.node + node]!;
  }

  isUp(node: number): boolean {
    return (this.flags(node) & NodeFlag.Down) === 0;
  }

  /** False for a node of a pool that is still like all the others; its pods are with the holder. */
  isDistinct(node: number): boolean {
    const pool = this.world.poolOfNode[node];
    return !pool || pool.holder === node || this.flags(node) !== 0 || this.#hasPods(node);
  }

  #hasPods(node: number): boolean {
    for (let i = 0; i < this.current.count; i++) {
      if (this.codec.node(this.current.pods[i]!) === node) return true;
    }
    return false;
  }

  /** Runs `action` once for each group of pods that look the same. */
  eachPodGroup(action: (pod: number, index: number, count: number) => void): void {
    const { pods, count } = this.current;
    for (let i = 0; i < count;) {
      let end = i + 1;
      while (end < count && pods[end] === pods[i]) end++;
      action(pods[i]!, i, end - i);
      i = end;
    }
  }

  isBroken(state: State, pod: number): boolean {
    const { revision } = this.world.kinds[this.codec.kind(pod)]!;
    return (state.head[this.offset(this.workloadOf(pod)) + Word.Broken]! & (1 << revision)) !== 0;
  }

  /** Deletes a pod. One that is on a node has to stop first, if anything can observe that. */
  terminate(state: State, pod: number): void {
    const index = state.indexOf(pod);
    this.victims.push(pod);
    if (this.codec.phase(pod) === Phase.Unscheduled || !this.workloadOf(pod).keepsTerminating) {
      state.removeAt(index);
      return;
    }
    state.pods[index] = this.codec.withPhase(pod, Phase.Terminating);
  }

  /** What the eviction API and the scheduler see; it can be out of date only when races are on. */
  budgetSeen(budget: ModelBudget): { disruptionsAllowed: number; healthy: boolean } {
    const index = this.world.budgets.indexOf(budget);
    const { budget: at, budgetSize } = this.codec.layout;
    if (budgetSize > 0) {
      const { head } = this.current;
      return {
        disruptionsAllowed: head[at + index * budgetSize]!,
        healthy: head[at + index * budgetSize + 1] === 1,
      };
    }
    const status = budgetStatus(this.world, this.codec, this.current, budget);
    return { disruptionsAllowed: status.disruptionsAllowed, healthy: isHealthy(status) };
  }

  /** How many more pods of a revision, normally the wanted one, the quotas of the namespace accept. */
  quotaRoom(
    state: State,
    workload: ModelWorkload,
    revision = state.head[this.offset(workload) + Word.Target]!,
  ): number {
    const { rejection, requests } = this.world.kinds[kindOf(workload, revision)]!.pod;
    if (rejection !== null) return 0;
    let room = Infinity;
    for (const quota of workload.quotas) {
      this.world.resourceNames.forEach((name, resource) => {
        const hard = quota.spec.hard[name];
        const own = requests[resource]!;
        if (hard === undefined || own === 0) return;
        room = Math.min(room, Math.floor((hard - this.#quotaUsed(state, quota, resource)) / own));
      });
    }
    return Math.max(0, room);
  }

  /**
   * Whether controllers want more pods than the quota has room for. They work side by side, so then each of them
   * can get any share, and pods have to come one by one.
   */
  isQuotaContested(state: State, room: number): boolean {
    const limited = this.world.workloads.filter(({ quotas }) => quotas.length > 0);
    return limited.reduce((sum, workload) => sum + this.missingPods(state, workload), 0) > room;
  }

  /** How many pods the controller of the workload still has to create. */
  missingPods(state: State, workload: ModelWorkload): number {
    return this.missingOf(state, workload).reduce((sum, amount) => sum + amount, 0);
  }

  /** The same for each owner of pods that has to create some; each ReplicaSet of a Deployment is one. */
  missingOf(state: State, workload: ModelWorkload): number[] {
    const at = this.offset(workload);
    const { kind } = workload.spec;
    if (kind === 'Deployment' || kind === 'ReplicaSet') {
      const missing: number[] = [];
      for (let revision = 0; revision < this.world.revisions; revision++) {
        const active = this.activeCount(state, kindOf(workload, revision));
        const wanted = state.head[at + Word.Spec + revision]!;
        if (wanted > active) missing.push(wanted - active);
      }
      return missing;
    }
    const wanted = kind === 'DaemonSet' ? this.world.nodes.length : state.head[at + Word.Replicas]!;
    let existing = 0;
    for (let i = 0; i < state.count; i++) if (this.workloadOf(state.pods[i]!) === workload) existing++;
    return wanted > existing ? [wanted - existing] : [];
  }

  /** A pod that is overdue on a dead node does not count: pkg/quota/v1/evaluator/core/pods.go QuotaV1Pod */
  #quotaUsed(state: State, quota: ModelQuota, resource: number): number {
    let used = 0;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      if (quota.kinds[this.codec.kind(pod)] === 0) continue;
      const node = this.codec.node(pod);
      const overdue =
        this.codec.phase(pod) === Phase.Terminating &&
        (state.head[this.codec.layout.node + node]! & NodeFlag.Down) !== 0;
      if (!overdue) used += this.classOf(pod).requests[resource]!;
    }
    return used;
  }

  /** For each revision of a Deployment the pods that its ReplicaSet reports as available. */
  availablePods(state: State, workload: ModelWorkload): number[] {
    const available = new Array<number>(this.world.revisions).fill(0);
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      if (this.workloadOf(pod) !== workload || this.codec.phase(pod) !== Phase.Available) continue;
      available[this.world.kinds[this.codec.kind(pod)]!.revision]!++;
    }
    return available;
  }

  /** Pods of one revision that are not terminating. */
  activeCount(state: State, kind: number): number {
    let active = 0;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      if (this.codec.kind(pod) === kind && this.codec.phase(pod) !== Phase.Terminating) active++;
    }
    return active;
  }

  /**
   * A ReplicaSet creates missing pods in the same step that leaves the gap. A pod that is created but not
   * scheduled yet can do everything that a missing pod can do, so no behaviour is lost. With a quota the
   * order matters, and creation is a step of its own.
   */
  #createMissingPods(state: State): void {
    for (const workload of this.world.workloads) {
      const { kind } = workload.spec;
      if ((kind !== 'Deployment' && kind !== 'ReplicaSet') || !workload.createsFreely) continue;
      const specs = this.offset(workload) + Word.Spec;
      for (let revision = 0; revision < this.world.revisions; revision++) {
        const wanted = state.head[specs + revision]!;
        if (wanted === 0) continue;
        const podKind = kindOf(workload, revision);
        const missing = wanted - this.activeCount(state, podKind);
        for (let i = 0; i < missing; i++) state.add(this.codec.pack(podKind, -1, Phase.Unscheduled));
      }
    }
  }

  /**
   * With a partition the old version stays the current one, until all pods happen to run the new version; a size
   * of 0 is enough for that. https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_set_utils.go completeRollingUpdate
   */
  #completeRollouts(state: State): void {
    for (const workload of this.world.workloads) {
      const { kind, partition, strategy } = workload.spec;
      if (kind !== 'StatefulSet' || partition === 0 || strategy === 'OnDelete') continue;
      const at = this.offset(workload);
      const target = state.head[at + Word.Target]!;
      if (state.head[at + Word.Current] === target) continue;
      let pods = 0;
      let updated = 0;
      for (let i = 0; i < state.count; i++) {
        const pod = state.pods[i]!;
        if (this.workloadOf(pod) !== workload) continue;
        pods++;
        const phase = this.codec.phase(pod);
        const isReady = phase === Phase.Ready || phase === Phase.Available;
        if (isReady && this.world.kinds[this.codec.kind(pod)]!.revision === target) updated++;
      }
      const wanted = state.head[at + Word.Replicas]!;
      if (pods === wanted && updated === wanted) state.head[at + Word.Current] = target;
    }
  }

  /**
   * News that allow more reach the status at once: a status that is too strict only makes a drain wait. News
   * that allow less are a step of their own, so that an eviction can come first.
   */
  #raiseBudgets(state: State): void {
    const { budget: at, budgetSize } = this.codec.layout;
    this.world.budgets.forEach((budget, index) => {
      const status = budgetStatus(this.world, this.codec, state, budget);
      const allowed = at + index * budgetSize;
      const healthy = Number(isHealthy(status));
      if (status.disruptionsAllowed >= state.head[allowed]! && healthy >= state.head[allowed + 1]!) {
        state.head[allowed] = status.disruptionsAllowed;
        state.head[allowed + 1] = healthy;
      }
    });
  }
}
