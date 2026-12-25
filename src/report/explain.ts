import { unmetNodeRule } from '../manifest/invented.ts';
import { budgetStatus, Eviction, judgeEviction } from '../model/disruption.ts';
import { hasBrokenTarget, hasWantedState } from '../model/goals.ts';
import { Refusal } from '../model/scheduler.ts';
import { tolerates } from '../model/scheduling.ts';
import { NodeFlag, Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { isExternal, Step } from '../model/steps.ts';
import { kindOf, type ModelBudget, type ModelService, type ModelWorkload } from '../model/world.ts';
import type { Trace, TraceStep } from '../search/trace.ts';
import { count, isNumbered, listOf, Narrator } from './words.ts';

const REFUSALS: Record<Refusal, string> = {
  [Refusal.None]: 'would take it',
  [Refusal.NodeRule]: 'does not match its node selector, node affinity or tolerations',
  [Refusal.Cordoned]: 'is cordoned',
  [Refusal.NotReady]: 'is not ready',
  [Refusal.Room]: 'has no room for its requests',
  [Refusal.Spread]: 'would break its topology spread constraint',
  [Refusal.Affinity]: 'has none of the pods that its pod affinity requires',
  [Refusal.AntiAffinity]: 'is refused by required anti-affinity',
  [Refusal.Gone]: 'is gone',
};

/** Pods that wait for a node with the same answer from every node. */
interface WaitingPods {
  pod: number;
  name: string;
  answer: string;
  amount: number;
}

/** Says what blocks what in a state. */
export class Explainer {
  readonly #stepper: Stepper;
  readonly #narrator: Narrator;

  constructor(stepper: Stepper) {
    this.#stepper = stepper;
    this.#narrator = new Narrator(stepper);
  }

  /** Follows the steps that happen by themselves until nothing moves any more, or until it goes in circles. */
  settle(start: State): State {
    const stepper = this.#stepper;
    const { filter } = stepper;
    stepper.filter = { events: false, controllersFirst: true, preferredNodes: true };
    const seen = new Set<string>();
    let state = start;
    for (;;) {
      const key = `${state.head.join()}|${state.pods.subarray(0, state.count).join()}`;
      if (seen.has(key)) break;
      seen.add(key);
      stepper.current.copyFrom(state);
      let next: State | null = null;
      stepper.expand((step) => {
        if (next || isExternal(step)) return;
        next = stepper.newState();
        next.copyFrom(stepper.next);
        next.sortPods();
      });
      if (!next) break;
      state = next;
    }
    stepper.filter = filter;
    return state;
  }

  whyDrainsAreStuck(state: State): string[] {
    const { world, codec } = this.#stepper;
    const reasons: string[] = [];
    world.nodes.forEach((node, n) => {
      if (!(state.head[codec.layout.node + n]! & NodeFlag.Draining)) return;
      this.#eachGroup(state, (pod, amount) => {
        const phase = codec.phase(pod);
        if (codec.node(pod) !== n || phase === Phase.Unscheduled || codec.isLate(pod)) return;
        if (this.#stepper.workloadOf(pod).spec.kind === 'DaemonSet') return;
        const who = this.#narrator.podName(state, pod);
        if (phase === Phase.Terminating) {
          reasons.push(`${who} never stops, because ${node.name} does not run`);
          return;
        }
        const budgets = world.budgetsOfKind[codec.kind(pod)]!.map((index) => world.budgets[index]!);
        const verdict = this.#judge(state, phase, budgets);
        if (verdict < Eviction.Refused) return;
        const whom = amount === 1 ? who : `any of the ${amount} pods of ${this.#ownerOf(pod)}`;
        reasons.push(
          `The drain of ${node.name} cannot evict ${whom}: ${this.#refusal(state, budgets, verdict)}.`,
        );
      });
    });
    for (const budget of world.budgets) reasons.push(...this.#unhealthyPods(state, budget));
    return [...new Set(reasons)];
  }

  whyWorkloadIsStuck(state: State, workload: ModelWorkload): string[] {
    const { world, codec } = this.#stepper;
    const reasons = this.whyPodsWait(state, (kind) => world.kinds[kind]!.workload === workload.index);
    const at = codec.offset(workload);
    const wanted = this.#narrator.wantedReplicas(state, workload);
    const target = state.head[at + Word.Target]!;
    const { spec } = workload;
    let existing = 0;
    const lost: string[] = [];
    const broken: string[] = [];
    this.#eachGroup(state, (pod, amount) => {
      if (this.#stepper.workloadOf(pod) !== workload) return;
      existing += amount;
      const node = codec.phase(pod) === Phase.Unscheduled ? -1 : codec.node(pod);
      const isDown = node >= 0 && (state.head[codec.layout.node + node]! & NodeFlag.Down) !== 0;
      const who = this.#narrator.podName(state, pod);
      if (isDown) lost.push(`${who} is still on ${world.nodes[node]!.name}, which does not run`);
      else if (codec.phase(pod) === Phase.Unready && this.#stepper.isBroken(state, pod)) {
        broken.push(`${who} runs a version that never becomes ready`);
      }
    });
    reasons.push(...[...new Set([...lost, ...broken])].map((text) => `${capitalize(text)}.`));
    if (spec.kind === 'Pod' && existing === 0) {
      const isRejected = world.kinds[kindOf(workload, target)]!.pod.rejection !== null;
      reasons.push(
        ...(isRejected
          ? this.#whyFewer(state, workload, 1)
          : [`Pod/${spec.title} has no controller, so nothing creates it again.`]),
      );
    } else if (spec.kind === 'StatefulSet' && broken.length > 0) {
      reasons.push(
        `The StatefulSet controller waits until this pod is ready and does not replace it, also after the revert; somebody has to delete it by hand.`,
      );
    } else if (existing < wanted) {
      reasons.push(...this.#whyFewer(state, workload, wanted - existing));
    } else if (spec.kind === 'Deployment' && this.#hasOldPods(state, workload, target)) {
      if (this.#isQuotaUsedUp(state, workload)) {
        reasons.push(`${this.#quotaNames(workload)} is used up, so no new pod can be created.`);
      }
      reasons.push(
        `Deployment/${spec.title} may not delete an old pod before a new one is ready (${this.#narrator.limits(state, workload)}).`,
      );
    }
    if (reasons.length === 0 && !hasWantedState(this.#stepper, state, workload)) {
      reasons.push(
        hasBrokenTarget(this.#stepper, state, workload)
          ? `${spec.kind}/${spec.title} is on a broken version.`
          : `No controller has anything left to do, but ${spec.kind}/${spec.title} does not have its wanted state.`,
      );
    }
    return reasons;
  }

  /** What the pods of a service that are not ready wait for at the end of a trace. */
  whyServiceIsDown({ start, steps }: Trace, service: ModelService): string[] {
    const end = steps.at(-1)?.after ?? start;
    return [
      ...this.whyPodsWait(end, (kind) => service.kinds[kind] === 1, steps),
      ...this.#unselectedVersions(end, service),
    ];
  }

  /** A change of the labels or of the selector can leave out a version whose pods run. */
  #unselectedVersions(state: State, { spec, kinds }: ModelService): string[] {
    const { world, codec } = this.#stepper;
    const reasons: string[] = [];
    this.#eachGroup(state, (pod) => {
      const kind = codec.kind(pod);
      const { workload, revision } = world.kinds[kind]!;
      const isKnown = world.kinds.some((other, index) => other.workload === workload && kinds[index] === 1);
      if (kinds[kind] === 1 || !isKnown || codec.phase(pod) < Phase.Ready) return;
      if (codec.phase(pod) === Phase.Terminating) return;
      reasons.push(
        `Service/${spec.title} does not select the pods of version ${revision + 1} of ${this.#ownerOf(pod)}, which run.`,
      );
    });
    return [...new Set(reasons)];
  }

  /** For pods without a node: what every node says. After `steps` this is only a moment, so they give the time. */
  whyPodsWait(state: State, isMeant: (kind: number) => boolean, steps?: TraceStep[]): string[] {
    const { world, codec, scheduler } = this.#stepper;
    // Pods that differ in something that the reader does not see share one sentence.
    const groups = new Map<string, WaitingPods>();
    this.#eachGroup(state, (pod, amount) => {
      const kind = codec.kind(pod);
      if (codec.phase(pod) !== Phase.Unscheduled || !isMeant(kind)) return;
      scheduler.prepare(state, kind);
      const answers = new Map<string, string[]>();
      let isPlaceable = false;
      const pinned = this.#stepper.pinnedNode(pod);
      for (let node = 0; node < world.nodes.length; node++) {
        if (pinned >= 0 && node !== pinned) continue;
        const answer = scheduler.refusal(state, node);
        isPlaceable ||= answer === Refusal.None;
        const text = this.#refusalOf(state, pod, node, answer);
        answers.set(text, [...(answers.get(text) ?? []), world.nodes[node]!.name]);
      }
      if (isPlaceable) return;
      const parts = [...answers].map(([text, nodes]) => {
        if (nodes.length === world.nodes.length && nodes.length > 1) return ofEveryNode(text);
        return `${shortList(nodes)} ${nodes.length === 1 ? text : plural(text)}`;
      });
      const answer = parts.join('; ');
      const name = steps ? this.#ownerOf(pod) : this.#narrator.podName(state, pod);
      const key = `${name}: ${answer}`;
      groups.set(key, { pod, name, answer, amount: amount + (groups.get(key)?.amount ?? 0) });
    });
    const all = [...groups.values()];
    return all.map(({ pod, name, answer, amount }) => {
      if (steps) {
        const others = all.filter((group) => group.name === name && group.answer !== answer);
        const total = others.reduce((sum, group) => sum + group.amount, amount);
        return `${this.#newPods(pod, amount, total, steps)} for a node: ${answer}.`;
      }
      const who = amount === 1 ? name : name.replace(/^a pod/, count(amount, 'pod'));
      return `${capitalize(who)} cannot be placed: ${answer}.`;
    });
  }

  /** Such as "After step 2 the pod of web that replaces the evicted one still waits". */
  #newPods(pod: number, amount: number, total: number, steps: TraceStep[]): string {
    const isOwn = (other: number) => this.#stepper.workloadOf(other) === this.#stepper.workloadOf(pod);
    const events = steps.filter(({ step }) => isNumbered(step)).length;
    const evicted = steps.filter(({ step, subject }) => step === Step.Evict && isOwn(subject)).length;
    const deployed = steps.some(({ step }) => step === Step.Rollout || step === Step.Apply);
    const when = events === 0 ? 'At the start' : `After step ${events}`;
    const owner = this.#ownerOf(pod);
    const verb = amount === 1 ? 'waits' : 'wait';
    if (amount < total) return `${when}, ${amount} of the ${total} new pods of ${owner} still ${verb}`;
    if (amount > 1) return `${when} the ${amount} new pods of ${owner} still wait`;
    const reason = evicted === 1 && !deployed ? ' that replaces the evicted one' : '';
    return `${when} the ${reason ? '' : 'new '}pod of ${owner}${reason} still ${verb}`;
  }

  /** The pod that keeps others out of the topology domain of the node; one that stays comes before one that goes. */
  #opponent(state: State, pod: number, node: number): string {
    const { world, codec } = this.#stepper;
    const rules = world.rules[codec.kind(pod)]!.repelledBy;
    const others = [...state.pods.subarray(0, state.count)].filter((other) => {
      const place = codec.node(other);
      if (place < 0 || codec.phase(other) === Phase.Unscheduled) return false;
      return rules.some(
        ({ domains, matches }) =>
          domains[node]! >= 0 && domains[place] === domains[node] && matches[codec.kind(other)] === 1,
      );
    });
    const isLeaving = (other: number) => codec.phase(other) === Phase.Terminating;
    const other = others.find((one) => !isLeaving(one)) ?? others[0]!;
    const place = codec.node(other);
    const isDown = (state.head[codec.layout.node + place]! & NodeFlag.Down) !== 0;
    const who = this.#narrator.podName(state, other).replace(/^a pod/, 'the pod');
    const condition = isLeaving(other)
      ? ', which is still terminating'
      : isDown
        ? ', which does not run'
        : '';
    return `${who} on ${world.nodes[place]!.name}${condition}`;
  }

  /** Names what is missing on the node, where a label or a taint decides, or the pod that decides. */
  #refusalOf(state: State, pod: number, node: number, answer: Refusal): string {
    if (answer === Refusal.AntiAffinity) {
      return `is refused by the required anti-affinity against ${this.#opponent(state, pod, node)}`;
    }
    const { world, codec } = this.#stepper;
    const { template } = this.#stepper.classOf(pod);
    const { labels, taints, name } = world.nodes[node]!;
    if (answer === Refusal.NodeRule) {
      if (template.nodeName !== null && template.nodeName !== name) {
        return `is not ${template.nodeName}, which its nodeName asks for`;
      }
      const unmet = unmetNodeRule(template, world.nodes[node]!);
      if (unmet) return `does not have ${unmet}, which its node selector or node affinity asks for`;
      const taint = taints.find(
        (own) =>
          (own.effect === 'NoExecute' || (own.effect === 'NoSchedule' && template.nodeName === null)) &&
          !tolerates(template.tolerations, own),
      );
      if (taint) {
        const value = taint.value && `=${taint.value}`;
        return `has the taint ${taint.key}${value}:${taint.effect}, which it does not tolerate`;
      }
    }
    const rules = world.rules[codec.kind(pod)]!;
    const keys =
      answer === Refusal.Spread
        ? rules.hardSpread.map(({ constraint }) => constraint.topologyKey)
        : answer === Refusal.Affinity
          ? rules.attractedTo.map(({ topologyKey }) => topologyKey)
          : [];
    const missing = keys.find((key) => !(key in labels));
    if (!missing) return REFUSALS[answer];
    const rule = answer === Refusal.Spread ? 'topology spread constraint' : 'pod affinity';
    return `has no label ${missing}, which its ${rule} needs`;
  }

  #judge(state: State, phase: number, budgets: ModelBudget[]): Eviction {
    this.#stepper.current.copyFrom(state);
    return judgeEviction(phase, budgets, (budget) => this.#stepper.budgetSeen(budget));
  }

  #refusal(state: State, budgets: ModelBudget[], verdict: Eviction): string {
    const { world, codec } = this.#stepper;
    if (verdict === Eviction.TwoBudgets) {
      const names = budgets.map((budget) => `PodDisruptionBudget/${budget.spec.title}`);
      return `${listOf(names)} select it, and the eviction API answers with error 500 when more than one does`;
    }
    const [budget] = budgets;
    const { currentHealthy, desiredHealthy } = budgetStatus(world, codec, state, budget!);
    return (
      `PodDisruptionBudget/${budget!.spec.title} allows no eviction, because it wants ${desiredHealthy} healthy ` +
      `${desiredHealthy === 1 ? 'pod' : 'pods'} to stay and there ${currentHealthy === 1 ? 'is' : 'are'} ${currentHealthy}`
    );
  }

  /** Why the number of healthy pods of a budget does not go up again. */
  #unhealthyPods(state: State, budget: ModelBudget): string[] {
    const { world, codec } = this.#stepper;
    const { currentHealthy, desiredHealthy } = budgetStatus(world, codec, state, budget);
    if (currentHealthy > desiredHealthy) return [];
    const reasons = this.whyPodsWait(state, (kind) => budget.kinds[kind] === 1);
    const broken = new Map<string, Set<string>>();
    this.#eachGroup(state, (pod) => {
      if (budget.kinds[codec.kind(pod)] === 0 || !this.#stepper.isBroken(state, pod)) return;
      if (codec.phase(pod) !== Phase.Unready) return;
      const name = this.#narrator.podName(state, pod);
      const { name: node } = world.nodes[codec.node(pod)]!;
      broken.set(name, (broken.get(name) ?? new Set()).add(node));
    });
    const { alwaysAllowUnhealthy } = budget.spec;
    for (const [name, nodes] of broken) {
      const who = nodes.size > 1 ? name.replace(/^a pod/, 'the pods') : name;
      reasons.push(
        `${capitalize(who)} on ${listOf([...nodes])} never ${nodes.size > 1 ? 'become' : 'becomes'} ready, and with ` +
          `unhealthyPodEvictionPolicy ${alwaysAllowUnhealthy ? 'AlwaysAllow' : 'IfHealthyBudget'} ` +
          `${nodes.size > 1 ? 'they' : 'it'} may be evicted${alwaysAllowUnhealthy ? '' : ' only while enough other pods are healthy'}.`,
      );
    }
    return reasons;
  }

  #whyFewer(state: State, workload: ModelWorkload, missing: number): string[] {
    const { spec } = workload;
    const target = state.head[this.#stepper.offset(workload) + Word.Target]!;
    const { rejection } = this.#stepper.world.kinds[kindOf(workload, target)]!.pod;
    const name = `${spec.kind}/${spec.title}`;
    if (rejection) return [`The API server rejects the pods of ${name}: ${rejection}.`];
    if (this.#isQuotaUsedUp(state, workload)) {
      return [
        `${this.#quotaNames(workload)} is used up, so ${count(missing, 'pod')} of ${name} cannot be created.`,
      ];
    }
    return [];
  }

  #isQuotaUsedUp(state: State, workload: ModelWorkload): boolean {
    return workload.quotas.length > 0 && this.#stepper.quotaRoom(state, workload) === 0;
  }

  #quotaNames({ quotas }: ModelWorkload): string {
    return listOf(quotas.map(({ spec }) => `ResourceQuota/${spec.title}`));
  }

  #hasOldPods(state: State, workload: ModelWorkload, target: number): boolean {
    const { world, codec } = this.#stepper;
    for (let revision = 0; revision < world.revisions; revision++) {
      if (revision === target) continue;
      const kind = kindOf(workload, revision);
      for (let i = 0; i < state.count; i++) if (codec.kind(state.pods[i]!) === kind) return true;
    }
    return false;
  }

  #ownerOf(pod: number): string {
    return this.#stepper.workloadOf(pod).spec.title;
  }

  #eachGroup(state: State, visit: (pod: number, amount: number) => void): void {
    const amounts = new Map<number, number>();
    for (let i = 0; i < state.count; i++) amounts.set(state.pods[i]!, (amounts.get(state.pods[i]!) ?? 0) + 1);
    amounts.forEach((amount, pod) => visit(pod, amount));
  }
}

/** Names such as `db-2` stay as they are. */
function capitalize(text: string): string {
  return text.replace(/^a /, 'A ').replace(/^the /, 'The ');
}

function shortList(names: string[]): string {
  return names.length > 4
    ? `${count(names.length, 'node')} (${names.slice(0, 2).join(', ')}, …)`
    : listOf(names);
}

/** "every node does not have a disk" would be hard to read. */
function ofEveryNode(text: string): string {
  if (text.startsWith('does not have ')) return text.replace('does not have', 'no node has');
  if (text.startsWith('is not ')) return text.replace('is not', 'no node is');
  if (text.startsWith('has no ')) return text.replace('has no', 'no node has the');
  return `every node ${text}`;
}

function plural(text: string): string {
  return text
    .replace(/^is /, 'are ')
    .replace(/^has /, 'have ')
    .replace(/^does /, 'do ');
}
