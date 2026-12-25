import { InputError } from '../manifest/errors.ts';
import type { ModelWorkload, World } from './world.ts';

export const Phase = {
  /**
   * Not on a node. The node field holds the node that the pod is nominated for, if any, or for a pod of a
   * DaemonSet the node that it belongs to.
   */
  Unscheduled: 0,
  /** On a node, API phase Pending. */
  Bound: 1,
  /** API phase Running, not ready. */
  Unready: 2,
  /** Ready, but for less than `minReadySeconds`. */
  Ready: 3,
  /** Ready for at least `minReadySeconds`. */
  Available: 4,
  Terminating: 5,
} as const;
const PHASE_COUNT = 6;
/** Each phase exists twice: the second time for a pod that came to its node after the drain of it began. */
const PHASES = 2 * PHASE_COUNT;

export const NodeFlag = {
  Cordoned: 1,
  /** `kubectl drain` is at work here. */
  Draining: 2,
  /** The machine does not run any more. */
  Down: 4,
  /** The node controller knows it: tainted, its pods are marked as not ready. */
  Detected: 8,
  /** Drained and deleted: no pod, no topology domain and no event any more. */
  Gone: 16,
} as const;

/** Words at the start of a state. The pods follow them, one word each, in sorted order. */
export interface Layout {
  /** Number of failures so far. */
  failures: 0;
  node: number;
  workload: number;
  workloadSize: number;
  budget: number;
  budgetSize: number;
  length: number;
}

/** Offsets inside the words of one workload; `Spec` and `Desired` have one word per revision. */
export const Word = { Target: 0, Broken: 1, Replicas: 2, Current: 3, Spec: 4 } as const;

export function makeLayout(world: World): Layout {
  const node = 1;
  const workload = node + world.nodes.length;
  const workloadSize = Word.Spec + 2 * world.revisions;
  const budget = workload + world.workloads.length * workloadSize;
  const budgetSize = world.options.races ? 2 : 0;
  return {
    failures: 0,
    node,
    workload,
    workloadSize,
    budget,
    budgetSize,
    length: budget + world.budgets.length * budgetSize,
  };
}

const MAX_PODS = 4096;
const FIRST_PODS = 32;

/** A state that steps can change. Pods are numbers that hold kind, node and phase. */
export class State {
  readonly head: Uint16Array;
  pods = new Int32Array(FIRST_PODS);
  count = 0;

  constructor(headLength: number) {
    this.head = new Uint16Array(headLength);
  }

  copyFrom(other: State): void {
    this.head.set(other.head);
    this.reserve(other.count);
    for (let i = 0; i < other.count; i++) this.pods[i] = other.pods[i]!;
    this.count = other.count;
  }

  add(pod: number): void {
    this.reserve(this.count + 1);
    this.pods[this.count++] = pod;
  }

  reserve(count: number): void {
    if (count <= this.pods.length) return;
    if (count > MAX_PODS)
      throw new InputError(`the model cannot hold more than ${MAX_PODS} pods at one time`);
    const larger = new Int32Array(Math.max(count, 2 * this.pods.length));
    larger.set(this.pods);
    this.pods = larger;
  }

  removeAt(index: number): void {
    this.pods[index] = this.pods[--this.count]!;
  }

  indexOf(pod: number): number {
    for (let i = 0; i < this.count; i++) if (this.pods[i] === pod) return i;
    throw new Error('the pod is not in this state');
  }

  sortPods(): void {
    const { pods, count } = this;
    for (let i = 1; i < count; i++) {
      const pod = pods[i]!;
      let j = i - 1;
      for (; j >= 0 && pods[j]! > pod; j--) pods[j + 1] = pods[j]!;
      pods[j + 1] = pod;
    }
  }
}

/** Packs and unpacks pods, and maps every state to the representative of its symmetry class. */
export class Codec {
  readonly world: World;
  readonly layout: Layout;
  readonly nodeSlots: number;
  readonly #nodeOrder: Int32Array;
  readonly #newIndex: Int32Array;
  readonly #blockStart: number[] = [];
  readonly #start: Int32Array;
  readonly #byNode: Int32Array;
  readonly #hasSymmetry: boolean;

  constructor(world: World) {
    this.world = world;
    this.layout = makeLayout(world);
    this.nodeSlots = world.nodes.length + 1;
    this.#nodeOrder = new Int32Array(world.nodes.length);
    this.#newIndex = new Int32Array(world.nodes.length);
    this.#start = new Int32Array(world.nodes.length + 2);
    this.#byNode = new Int32Array(MAX_PODS);
    const { blocks, blockClass, nodeClass } = world.symmetry;
    let start = 0;
    for (const block of blocks) {
      this.#blockStart.push(start);
      start += block.length;
    }
    this.#hasSymmetry =
      new Set(blockClass).size < blocks.length ||
      blocks.some((block) => new Set(block.map((node) => nodeClass[node])).size < block.length);
  }

  /** Largest number that a word of an encoded state can have. */
  get maxWord(): number {
    return Math.max(this.world.kinds.length * this.nodeSlots * PHASES, 0xff);
  }

  /** `node` is -1 for a pod that is on no node. */
  pack(kind: number, node: number, phase: number): number {
    return (kind * this.nodeSlots + node + 1) * PHASES + phase;
  }

  kind(pod: number): number {
    return Math.floor(pod / (PHASES * this.nodeSlots));
  }

  node(pod: number): number {
    return (Math.floor(pod / PHASES) % this.nodeSlots) - 1;
  }

  phase(pod: number): number {
    return pod % PHASE_COUNT;
  }

  /**
   * `kubectl drain` lists the pods of a node once, so it neither evicts nor waits for one that comes later:
   * https://github.com/kubernetes/kubernetes/blob/v1.36.1/staging/src/k8s.io/kubectl/pkg/drain/drain.go GetPodsForDeletion
   */
  isLate(pod: number): boolean {
    return pod % PHASES >= PHASE_COUNT;
  }

  asLate(pod: number): number {
    return this.isLate(pod) ? pod : pod + PHASE_COUNT;
  }

  asListed(pod: number): number {
    return this.isLate(pod) ? pod - PHASE_COUNT : pod;
  }

  /** The same pod on the same node in another phase. */
  withPhase(pod: number, phase: number): number {
    return pod - this.phase(pod) + phase;
  }

  offset(workload: ModelWorkload): number {
    return this.layout.workload + workload.index * this.layout.workloadSize;
  }

  /** Changes the state into the representative of its class. */
  canonicalize(state: State): void {
    this.#dropUnusedRevisions(state);
    if (this.#hasSymmetry) this.#orderNodes(state);
    state.sortPods();
  }

  /**
   * A ReplicaSet without pods has no influence any more, so the revisions that are left move together. The
   * revision that a revert would bring back stays.
   */
  #dropUnusedRevisions(state: State): void {
    const { revisions, workloads } = this.world;
    if (revisions === 1) return;
    for (const workload of workloads) {
      const at = this.offset(workload);
      const target = state.head[at + Word.Target]!;
      // The oldest revision keeps its number when it has a template of its own.
      const oldest = workload.spec.oldTemplate ? 1 : 0;
      let used = oldest | (1 << target) | (1 << state.head[at + Word.Current]!);
      const broken = state.head[at + Word.Broken]!;
      if (broken & (1 << target)) used |= 1 << goodRevisionBefore(broken, target);
      for (let revision = 0; revision < revisions; revision++) {
        if (state.head[at + Word.Spec + revision]! > 0) used |= 1 << revision;
      }
      const last = workload.firstKind + revisions * workload.ordinals;
      for (let i = 0; i < state.count; i++) {
        const kind = this.kind(state.pods[i]!);
        if (kind >= workload.firstKind && kind < last) {
          used |= 1 << Math.floor((kind - workload.firstKind) / workload.ordinals);
        }
      }
      const highest = 31 - Math.clz32(used);
      if (used === (1 << (highest + 1)) - 1) {
        state.head[at + Word.Broken]! &= used;
        continue;
      }
      this.#moveRevisions(state, workload, at, used);
    }
  }

  #moveRevisions(state: State, workload: ModelWorkload, at: number, used: number): void {
    const { revisions } = this.world;
    const { head } = state;
    const newIndex: number[] = [];
    let next = 0;
    let broken = 0;
    const specs = at + Word.Spec;
    const desired = specs + revisions;
    for (let revision = 0; revision < revisions; revision++) {
      newIndex.push(next);
      if (!(used & (1 << revision))) continue;
      if (head[at + Word.Broken]! & (1 << revision)) broken |= 1 << next;
      head[specs + next] = head[specs + revision]!;
      head[desired + next] = head[desired + revision]!;
      next++;
    }
    for (let revision = next; revision < revisions; revision++) {
      head[specs + revision] = 0;
      head[desired + revision] = 0;
    }
    head[at + Word.Broken] = broken;
    head[at + Word.Target] = newIndex[head[at + Word.Target]!]!;
    head[at + Word.Current] = newIndex[head[at + Word.Current]!]!;
    const last = workload.firstKind + revisions * workload.ordinals;
    const perKind = this.nodeSlots * PHASES;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const kind = this.kind(pod);
      if (kind < workload.firstKind || kind >= last) continue;
      const revision = Math.floor((kind - workload.firstKind) / workload.ordinals);
      state.pods[i] = pod - (revision - newIndex[revision]!) * workload.ordinals * perKind;
    }
  }

  #orderNodes(state: State): void {
    const { blocks, blockClass, nodeClass } = this.world.symmetry;
    this.#groupByNode(state);
    const order = this.#nodeOrder;
    let end = 0;
    for (const block of blocks) {
      const start = end;
      for (const node of block) {
        let slot = end++;
        for (; slot > start && nodeClass[order[slot - 1]!] === nodeClass[node]; slot--) {
          if (this.#compareNodes(state, order[slot - 1]!, node) <= 0) break;
          order[slot] = order[slot - 1]!;
        }
        order[slot] = node;
      }
    }
    for (let block = 1; block < blocks.length; block++) {
      let right = block;
      for (let left = right - 1; left >= 0; left--) {
        if (blockClass[left] !== blockClass[block]) continue;
        if (!this.#swapBlocksIfGreater(state, left, right)) break;
        right = left;
      }
    }
    this.#renumberNodes(state);
  }

  /** Lists kind and phase of the pods of each node, in sorted order. */
  #groupByNode(state: State): void {
    state.sortPods();
    const start = this.#start;
    start.fill(0);
    for (let i = 0; i < state.count; i++) start[this.node(state.pods[i]!) + 2]!++;
    for (let i = 1; i < start.length; i++) start[i]! += start[i - 1]!;
    // The pods of `node` begin at start[node + 1]. Filling moves this mark to their end, where the pods of
    // the next node begin, so afterwards they are between start[node] and start[node + 1].
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      this.#byNode[start[this.node(pod) + 1]!++] = this.kind(pod) * PHASES + (pod % PHASES);
    }
  }

  #compareNodes(state: State, a: number, b: number): number {
    const flags = this.layout.node;
    const difference = state.head[flags + a]! - state.head[flags + b]!;
    if (difference !== 0) return difference;
    const start = this.#start;
    const count = start[a + 1]! - start[a]!;
    const sizes = count - (start[b + 1]! - start[b]!);
    if (sizes !== 0) return sizes;
    for (let i = 0; i < count; i++) {
      const values = this.#byNode[start[a]! + i]! - this.#byNode[start[b]! + i]!;
      if (values !== 0) return values;
    }
    return 0;
  }

  #swapBlocksIfGreater(state: State, left: number, right: number): boolean {
    const a = this.#blockStart[left]!;
    const b = this.#blockStart[right]!;
    const size = this.world.symmetry.blocks[left]!.length;
    const order = this.#nodeOrder;
    let difference = 0;
    for (let i = 0; i < size && difference === 0; i++) {
      difference = this.#compareNodes(state, order[a + i]!, order[b + i]!);
    }
    if (difference <= 0) return false;
    for (let i = 0; i < size; i++) {
      const node = order[a + i]!;
      order[a + i] = order[b + i]!;
      order[b + i] = node;
    }
    return true;
  }

  #renumberNodes(state: State): void {
    const { blocks } = this.world.symmetry;
    const newIndex = this.#newIndex;
    let position = 0;
    let changed = false;
    for (const block of blocks) {
      for (const node of block) {
        const source = this.#nodeOrder[position++]!;
        newIndex[source] = node;
        changed ||= source !== node;
      }
    }
    if (!changed) return;
    const at = this.layout.node;
    const flags = state.head.slice(at, at + newIndex.length);
    flags.forEach((flag, node) => (state.head[at + newIndex[node]!] = flag));
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.node(pod);
      if (node >= 0) state.pods[i] = pod + (newIndex[node]! - node) * PHASES;
    }
  }
}

export function goodRevisionBefore(broken: number, target: number): number {
  for (let revision = target - 1; revision >= 0; revision--) if (!(broken & (1 << revision))) return revision;
  return target;
}
