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
  #spread: { counts: Int32Array; onNode: Int32Array; minimum: number }[] = [];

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
    if (this.#world.contention) this.#addUp(state, kind, removed);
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
    if (!rules.hardSpread.every((rule, index) => this.#keepsSpread(rule, index, node))) return Refusal.Spread;
    if (!this.#hasCompany(rules, node)) return Refusal.Affinity;
    if (rules.repelledBy.some((rule, index) => this.#marked(this.#repelled[index]!, rule, node))) {
      return Refusal.AntiAffinity;
    }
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
   * Requests of all pods on the nodes, terminating ones included, and of pods that are nominated for a node
   * and are at least as important: runtime/framework.go RunFilterPluginsWithNominatedPods.
   */
  #addUp(state: State, kind: number, removed: Uint8Array | null): void {
    const { workloads, kinds, resourceNames } = this.#world;
    const own = workloads[kinds[kind]!.workload]!;
    const size = resourceNames.length;
    this.#used.fill(0);
    let ownNomination = false;
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const node = this.#codec.node(pod);
      if (node < 0 || removed?.[i]) continue;
      const other = workloads[kinds[this.#codec.kind(pod)]!.workload]!;
      if (this.#codec.phase(pod) === Phase.Unscheduled) {
        if (other.priority < own.priority || other.spec.kind === 'DaemonSet') continue;
        if (this.#codec.kind(pod) === kind && !ownNomination) {
          ownNomination = true;
          continue;
        }
      }
      for (let r = 0; r < size; r++) this.#used[node * size + r]! += other.requests[r]!;
    }
  }

  /** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/noderesources/fit.go */
  #hasRoom(node: number): boolean {
    const { workloads, kinds, room, resourceNames } = this.#world;
    const { requests } = workloads[kinds[this.#kind]!.workload]!;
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
  #countSpread(state: State, rule: SpreadRule, removed: Uint8Array | null) {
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
    let minimum = Infinity;
    let eligibleDomains = 0;
    for (let domain = 0; domain < domainCount; domain++) {
      if (eligible[domain] === 0) continue;
      eligibleDomains++;
      minimum = Math.min(minimum, counts[domain]!);
    }
    return { counts, onNode, minimum: eligibleDomains < constraint.minDomains ? 0 : minimum };
  }

  #keepsSpread(rule: SpreadRule, index: number, node: number): boolean {
    const domain = rule.domains[node]!;
    if (domain < 0) return false;
    const { counts, onNode, minimum } = this.#spread[index]!;
    const { workloads, kinds } = this.#world;
    if (workloads[kinds[this.#kind]!.workload]!.spec.kind === 'DaemonSet' && rule.constraint.honorAffinity) {
      // The controller ties each pod to its node with a node affinity, so no other node takes part in the count.
      const lowest = rule.constraint.minDomains > 1 ? 0 : onNode[node]!;
      return onNode[node]! + Number(rule.selfMatch) - lowest <= rule.constraint.maxSkew;
    }
    return counts[domain]! + Number(rule.selfMatch) - minimum <= rule.constraint.maxSkew;
  }
}
