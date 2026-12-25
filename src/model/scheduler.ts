import type { AffinityRule, SchedulingRules, SpreadRule } from './scheduling.ts';
import { type Codec, NodeFlag, Phase, type State } from './state.ts';
import type { World } from './world.ts';

/** Why a pod cannot go to a node, in the order in which the scheduler asks. */
export const Refusal = {
  None: 0,
  NodeRule: 1,
  Cordoned: 2,
  NotReady: 3,
  Room: 4,
  Spread: 5,
  Affinity: 6,
  AntiAffinity: 7,
  Gone: 8,
} as const;
export type Refusal = (typeof Refusal)[keyof typeof Refusal];

interface SpreadCount {
  counts: Int32Array;
  onNode: Int32Array;
  /** 1 for each domain with a node that takes part. */
  eligible: Uint8Array;
  minimum: number;
}

interface Nominated {
  kind: number;
  node: number;
}

const NOBODY: Nominated[] = [];

/**
 * The filter plugins of the scheduler. `prepare` reads the pods of a state once for one pod kind;
 * `refusal` then answers for each node.
 * https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/scheduler/framework/plugins
 */
export class Scheduler {
  readonly #world: World;
  readonly #codec: Codec;
  readonly #used: Float64Array;
  #kind = 0;
  #rules!: SchedulingRules;
  #repelled: Uint8Array[] = [];
  #company: Uint8Array[] = [];
  #anyCompany = false;
  #spread: SpreadCount[] = [];
  /** Kinds and nodes of the nominated pods to which this pod has to yield. */
  #nominated = NOBODY;

  constructor(world: World, codec: Codec) {
    this.#world = world;
    this.#codec = codec;
    this.#used = new Float64Array(world.room.length);
  }

  /** `removed` marks pods, by index, that preemption takes away in a trial. */
  prepare(state: State, kind: number, removed: Uint8Array | null = null): void {
    this.#kind = kind;
    this.#rules = this.#world.rules[kind]!;
    if (!this.#world.constrainedPlacement) return;
    const { repelledBy, attractedTo, hardSpread } = this.#rules;
    this.#nominated = this.#nominatedPods(state, kind);
    if (this.#world.contention) this.#addUp(state, removed);
    this.#repelled = repelledBy.map((rule) => this.#domainsWith(state, rule, removed));
    this.#company = attractedTo.map((rule) => this.#domainsWith(state, rule, removed));
    this.#anyCompany = this.#company.some((domains) => domains.includes(1));
    this.#spread = hardSpread.map((rule) => this.#countSpread(state, rule, removed));
  }

  refusal(state: State, node: number): Refusal {
    const rules = this.#rules;
    const flags = state.head[this.#codec.layout.node + node]!;
    if (flags & NodeFlag.Gone) return Refusal.Gone;
    if (rules.allowedNodes[node] === 0) return Refusal.NodeRule;
    if (flags & NodeFlag.Cordoned && !rules.toleratesUnschedulable) return Refusal.Cordoned;
    // The node controller marks a silent node as unreachable.
    if (flags & NodeFlag.Detected && !rules.toleratesUnreachable) return Refusal.NotReady;
    if (!this.#world.constrainedPlacement) return Refusal.None;
    if (this.#world.contention && !this.#hasRoom(node)) return Refusal.Room;
    // The filters run twice: with the pods that are nominated for this node and without them.
    const nominated =
      this.#nominated.length === 0 ? NOBODY : this.#nominated.filter((pod) => pod.node === node);
    const keepsSpread = (rule: SpreadRule, index: number) =>
      this.#keepsSpread(rule, index, node, 0) &&
      (nominated.length === 0 ||
        this.#keepsSpread(rule, index, node, nominated.filter(({ kind }) => rule.matches[kind]).length));
    if (!rules.hardSpread.every(keepsSpread)) return Refusal.Spread;
    if (!this.#hasCompany(rules, node)) return Refusal.Affinity;
    const isRepelled = (rule: AffinityRule, index: number) =>
      this.#marked(this.#repelled[index]!, rule, node) ||
      (rule.domains[node]! >= 0 && nominated.some(({ kind }) => rule.matches[kind] === 1));
    if (rules.repelledBy.some(isRepelled)) return Refusal.AntiAffinity;
    return Refusal.None;
  }

  feasibleNodes(state: State, kind: number): number[] {
    this.prepare(state, kind);
    const nodes: number[] = [];
    for (let node = 0; node < this.#world.nodes.length; node++) {
      if (this.refusal(state, node) === Refusal.None) nodes.push(node);
    }
    return nodes;
  }

  /**
   * Pods that wait for a node which a preemption clears for them, if they are at least as important:
   * runtime/framework.go RunFilterPluginsWithNominatedPods.
   */
  #nominatedPods(state: State, kind: number): Nominated[] {
    const { workloads, kinds } = this.#world;
    const { priority } = kinds[kind]!.pod;
    const found: Nominated[] = [];
    let isSelfFound = false;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.#codec.node(pod);
      if (node < 0 || this.#codec.phase(pod) !== Phase.Unscheduled) continue;
      const other = this.#codec.kind(pod);
      const { pod: spec, workload } = kinds[other]!;
      if (spec.priority < priority || workloads[workload]!.spec.kind === 'DaemonSet') continue;
      if (other === kind && !isSelfFound) isSelfFound = true;
      else found.push({ kind: other, node });
    }
    return found;
  }

  /** Requests of all pods on the nodes, terminating ones included, and of the nominated pods. */
  #addUp(state: State, removed: Uint8Array | null): void {
    const { kinds, resourceNames } = this.#world;
    const size = resourceNames.length;
    this.#used.fill(0);
    const add = (kind: number, node: number) => {
      const { requests } = kinds[kind]!.pod;
      for (let r = 0; r < size; r++) this.#used[node * size + r]! += requests[r]!;
    };
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.#codec.node(pod);
      if (node < 0 || removed?.[i] || this.#codec.phase(pod) === Phase.Unscheduled) continue;
      add(this.#codec.kind(pod), node);
    }
    for (const { kind, node } of this.#nominated) add(kind, node);
  }

  /** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/noderesources/fit.go */
  #hasRoom(node: number): boolean {
    const { kinds, room, resourceNames } = this.#world;
    const { requests } = kinds[this.#kind]!.pod;
    const size = resourceNames.length;
    for (let r = 0; r < size; r++) {
      const at = node * size + r;
      if (requests[r]! > 0 && this.#used[at]! + requests[r]! > room[at]!) return false;
    }
    return true;
  }

  #domainsWith(state: State, rule: AffinityRule, removed: Uint8Array | null): Uint8Array {
    const domains = new Uint8Array(this.#world.nodes.length);
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.#codec.node(pod);
      if (node < 0 || removed?.[i] || this.#codec.phase(pod) === Phase.Unscheduled) continue;
      const domain = rule.domains[node]!;
      if (domain >= 0 && rule.matches[this.#codec.kind(pod)]) domains[domain] = 1;
    }
    return domains;
  }

  #marked(domains: Uint8Array, rule: AffinityRule, node: number): boolean {
    const domain = rule.domains[node]!;
    return domain >= 0 && domains[domain] === 1;
  }

  /** interpodaffinity/filtering.go satisfyPodAffinity */
  #hasCompany(rules: SchedulingRules, node: number): boolean {
    if (rules.attractedTo.length === 0) return true;
    if (rules.attractedTo.some((rule) => rule.domains[node]! < 0)) return false;
    if (rules.attractedTo.every((rule, index) => this.#marked(this.#company[index]!, rule, node)))
      return true;
    return !this.#anyCompany && rules.attractedToItself;
  }

  /** podtopologyspread/filtering.go calPreFilterState; terminating pods do not count. */
  #countSpread(state: State, rule: SpreadRule, removed: Uint8Array | null): SpreadCount {
    const { constraint, domains, domainCount, counted, matches } = rule;
    const nodes = this.#world.nodes.length;
    const counts = new Int32Array(domainCount);
    const onNode = new Int32Array(nodes);
    const eligible = new Uint8Array(domainCount);
    const takesPart = (node: number) => {
      const flags = state.head[this.#codec.layout.node + node]!;
      if (counted[node] === 0 || flags & NodeFlag.Gone) return false;
      if (!constraint.honorTaints) return true;
      const { toleratesUnschedulable, toleratesUnreachable } = this.#rules;
      return !(
        (flags & NodeFlag.Cordoned && !toleratesUnschedulable) ||
        (flags & NodeFlag.Detected && !toleratesUnreachable)
      );
    };
    for (let node = 0; node < nodes; node++) if (takesPart(node)) eligible[domains[node]!] = 1;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.#codec.node(pod);
      const phase = this.#codec.phase(pod);
      if (node < 0 || removed?.[i] || phase === Phase.Unscheduled || phase === Phase.Terminating) continue;
      if (!matches[this.#codec.kind(pod)] || !takesPart(node)) continue;
      counts[domains[node]!]!++;
      onNode[node]!++;
    }
    return { counts, onNode, eligible, minimum: smallest(rule, { counts, eligible }) };
  }

  /** `guests` are matching pods that this node may get, but does not have yet. */
  #keepsSpread(rule: SpreadRule, index: number, node: number, guests: number): boolean {
    const domain = rule.domains[node]!;
    if (domain < 0) return false;
    const spread = this.#spread[index]!;
    const { counts, onNode } = spread;
    const { constraint } = rule;
    // A node that takes no part does not count its pods either.
    const more = rule.counted[node] === 0 ? 0 : guests;
    const { workloads, kinds } = this.#world;
    if (workloads[kinds[this.#kind]!.workload]!.spec.kind === 'DaemonSet' && constraint.honorAffinity) {
      // The controller ties each pod to its node with a node affinity, so no other node takes part in the count.
      const pods = onNode[node]! + more;
      const lowest = constraint.minDomains > 1 ? 0 : pods;
      return pods + Number(rule.selfMatch) - lowest <= constraint.maxSkew;
    }
    const minimum = more === 0 ? spread.minimum : smallest(rule, spread, domain, more);
    return counts[domain]! + more + Number(rule.selfMatch) - minimum <= constraint.maxSkew;
  }
}

/** The number of pods in the emptiest domain, when `more` pods come to one of them. */
function smallest(
  { constraint, domainCount }: SpreadRule,
  { counts, eligible }: Pick<SpreadCount, 'counts' | 'eligible'>,
  domain = -1,
  more = 0,
): number {
  let minimum = Infinity;
  let eligibleDomains = 0;
  for (let other = 0; other < domainCount; other++) {
    if (eligible[other] === 0) continue;
    eligibleDomains++;
    minimum = Math.min(minimum, counts[other]! + (other === domain ? more : 0));
  }
  return eligibleDomains < constraint.minDomains ? 0 : minimum;
}
