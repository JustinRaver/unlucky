import { formatIntOrPercent } from '../manifest/quantity.ts';
import { resolveFenceposts } from '../model/deployment.ts';
import { budgetStatus, Eviction, judgeEviction } from '../model/disruption.ts';
import { readyEndpoints } from '../model/goals.ts';
import { preferredNodes } from '../model/scoring.ts';
import { NodeFlag, Phase, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { isEvent, Step, STEP_NAMES } from '../model/steps.ts';
import { kindOf, type ModelBudget, type ModelService, type ModelWorkload, realKind } from '../model/world.ts';
import type { TraceStep } from '../search/trace.ts';
import type { StoryStep } from './types.ts';
import { durationOf, openWindow } from './windows.ts';

export function count(amount: number, noun: string): string {
  return `${amount.toLocaleString('en-US')} ${noun}${amount === 1 ? '' : 's'}`;
}

export function listOf(items: string[], word: 'and' | 'or' = 'and'): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1)}`;
}

const AFTER_DRAIN = {
  return: ' and the node takes pods again',
  stay: '; the node stays cordoned',
  leave: ' and somebody deletes the node',
};

/** Steps that a report gives a number. */
export const isNumbered = (step: Step): boolean => isEvent(step) || step === Step.Apply;

/** How many pods of a service are ready, and how many its workloads want. */
export interface Readiness {
  service: string;
  ready: number;
  wanted: number;
}

/** Turns steps of the model into sentences. */
export class Narrator {
  readonly #stepper: Stepper;

  constructor(stepper: Stepper) {
    this.#stepper = stepper;
  }

  tell(before: State, step: TraceStep): StoryStep {
    return {
      step: STEP_NAMES[step.step],
      event: isNumbered(step.step),
      text: `${this.#sentence(before, step)}${isEvent(step.step) ? this.#window(before) : ''}`,
      effects: this.#effects(before, step.after),
    };
  }

  #window(before: State): string {
    const window = openWindow(this.#stepper, before);
    return window && `, ${window}`;
  }

  nodeName(node: number): string {
    return this.#stepper.world.nodes[node]!.name;
  }

  workloadName({ spec }: ModelWorkload): string {
    return `${realKind(spec)}/${spec.title}`;
  }

  /** `db-1` for a pod of a StatefulSet, `a pod of web` for the others; with the version when it matters. */
  podName(state: State, pod: number): string {
    const { world, codec } = this.#stepper;
    const kind = world.kinds[codec.kind(pod)]!;
    const { spec } = world.workloads[kind.workload]!;
    if (spec.kind === 'StatefulSet') return `${spec.title}-${kind.ordinal}`;
    if (spec.kind === 'Pod' && !spec.deletedKind) return `pod ${spec.title}`;
    const target = state.head[codec.offset(world.workloads[kind.workload]!) + Word.Target]!;
    return target === 0 && kind.revision === 0
      ? `a pod of ${spec.title}`
      : `a pod of ${spec.title} (version ${kind.revision + 1})`;
  }

  readiness(state: State): Readiness[] {
    return this.#stepper.world.services.map((service) => ({
      service: service.spec.title,
      ready: readyEndpoints(this.#stepper, state, service),
      wanted: this.#wantedPods(state, service),
    }));
  }

  #effects(before: State, after: State): StoryStep['effects'] {
    const now = this.readiness(after);
    return this.readiness(before).flatMap(({ service, ready, wanted }, index) => {
      const { ready: to, wanted: wantedAfter } = now[index]!;
      return ready === to ? [] : [{ service, before: ready, wantedBefore: wanted, after: to, wantedAfter }];
    });
  }

  #wantedPods(state: State, service: ModelService): number {
    return this.#stepper.world.workloads
      .filter((workload) => service.kinds[workload.firstKind] === 1)
      .reduce((total, workload) => total + this.wantedReplicas(state, workload), 0);
  }

  wantedReplicas(state: State, workload: ModelWorkload): number {
    if (workload.spec.kind === 'DaemonSet') {
      const { world, codec } = this.#stepper;
      const target = state.head[codec.offset(workload) + Word.Target]!;
      return world.rules[kindOf(workload, target)]!.allowedNodes.filter(
        (allowed, node) => allowed === 1 && !(state.head[codec.layout.node + node]! & NodeFlag.Gone),
      ).length;
    }
    return state.head[this.#stepper.offset(workload) + Word.Replicas]!;
  }

  #sentence(before: State, { step, subject, detail, victims, after }: TraceStep): string {
    const { world, codec } = this.#stepper;
    const workload = () => this.workloadName(world.workloads[subject]!);
    const pod = () => this.podName(before, subject);
    const onNode = () => this.nodeName(codec.node(subject));
    switch (step) {
      case Step.Apply:
        return `you apply the new manifests${this.#changes(before, after)}`;
      case Step.Rollout:
        return `you deploy version ${detail + 1} of ${workload()}${this.#resetReplicas(before, after, subject)}`;
      case Step.BadRollout:
        return `you deploy version ${detail + 1} of ${workload()}, which never becomes ready`;
      case Step.Revert:
        return `you go back to version ${detail + 1} of ${workload()}`;
      case Step.Drain:
        return `you drain ${this.nodeName(subject)} (kubectl drain)`;
      case Step.NodeFailure:
        return `${this.nodeName(subject)} fails`;
      case Step.ZoneFailure:
        return `the zone of ${listOf(this.#changedNodes(before, after, NodeFlag.Down))} fails`;
      case Step.Crash:
        return `${pod()} on ${onNode()} crashes and starts again`;
      case Step.ScaleDown:
      case Step.ScaleUp:
        return `the autoscaler scales ${workload()} from ${this.wantedReplicas(before, world.workloads[subject]!)} to ${detail}`;
      case Step.AutoscalerRestores:
        return `the autoscaler brings ${workload()} back to ${detail}, the nearest size that it allows`;
      case Step.SyncDeployment:
        return this.#resize(before, after, world.workloads[subject]!);
      case Step.DeletePods:
        return `the ReplicaSet deletes ${this.#groupPods(before, victims)}`;
      case Step.CreatePods:
        return `the ReplicaSet of ${world.workloads[world.kinds[subject]!.workload]!.spec.title} creates ${count(detail, 'pod')}, as far as the quota allows`;
      case Step.SyncStatefulSet:
      case Step.SyncDaemonSet:
        return this.#replacedPods(before, after, world.workloads[subject]!, victims, detail);
      case Step.Schedule:
        return `${pod()} is placed on ${this.nodeName(detail)}${this.#unlikelyNode(before, subject, detail)}`;
      case Step.Preempt:
        if (victims.length === 0) {
          return `there is no room for ${pod()}, so the scheduler keeps ${this.nodeName(detail)} for it, where less important pods are already stopping`;
        }
        return `there is no room for ${pod()}, so the scheduler evicts ${this.#groupPods(before, victims)}${this.#violatedBudgets(before, victims)}`;
      case Step.SyncBudget:
        return `the disruption controller updates the status of PodDisruptionBudget/${world.budgets[subject]!.spec.title}`;
      case Step.PodStarted:
        return `${pod()} on ${onNode()} starts, but it is not ready`;
      case Step.PodReady:
        return `${pod()} on ${onNode()} is ready`;
      case Step.PodAvailable:
        return `${pod()} on ${onNode()} has been ready for minReadySeconds`;
      case Step.PodGone:
        return `${pod()} on ${onNode()} has stopped`;
      case Step.Evict:
        return `the drain evicts ${pod()}: ${this.#evictionReason(before, subject)}`;
      case Step.DrainDone:
        return `${this.nodeName(subject)} is empty; the drain is complete${AFTER_DRAIN[world.options.drainedNodes]}`;
      case Step.NodeDetected:
        return `after about 50 seconds Kubernetes marks ${listOf(this.#changedNodes(before, after, NodeFlag.Detected))} as NotReady`;
      case Step.TaintEviction:
        return `${durationOf(detail)} later Kubernetes deletes ${this.#groupPods(before, victims)}; a budget does not stop this`;
      case Step.NodeBack:
        return `${listOf(this.#changedNodes(before, after, NodeFlag.Down))} comes back`;
    }
  }

  #changes(before: State, after: State): string {
    const { workloads, before: old } = this.#stepper.world;
    const changes = workloads.flatMap((workload) => {
      const name = this.workloadName(workload);
      if (workload.spec.deletedKind) return `without ${name}`;
      if (!old!.workloads.includes(workload.index)) return `with ${name}, which is new`;
      const from = this.wantedReplicas(before, workload);
      const to = this.wantedReplicas(after, workload);
      const isNew = after.head[this.#stepper.offset(workload) + Word.Target]! > 0;
      const isDefault = to !== from && !workload.spec.replicasInManifest;
      const size =
        workload.spec.kind === 'DaemonSet' || from === to
          ? ''
          : ` with ${count(to, 'replica')} instead of ${from}`;
      const reason = isDefault ? ', because the field replicas is gone and the default is 1' : '';
      return isNew || size ? `${isNew ? 'version 2 of ' : ''}${name}${size}${reason}` : [];
    });
    return changes.length > 0 ? `: ${listOf(changes)}` : '';
  }

  #resetReplicas(before: State, after: State, subject: number): string {
    const workload = this.#stepper.world.workloads[subject]!;
    const from = this.wantedReplicas(before, workload);
    const to = this.wantedReplicas(after, workload);
    return from === to
      ? ''
      : `; the manifest says replicas: ${to}, so the ${from} of the autoscaler are gone`;
  }

  #changedNodes(before: State, after: State, flag: number): string[] {
    const { world, codec } = this.#stepper;
    return world.nodes.flatMap((node, n) => {
      const at = codec.layout.node + n;
      return ((before.head[at]! ^ after.head[at]!) & flag) !== 0 ? [node.name] : [];
    });
  }

  #resize(before: State, after: State, workload: ModelWorkload): string {
    const { world } = this.#stepper;
    const at = this.#stepper.offset(workload) + Word.Spec;
    const changes: string[] = [];
    for (let revision = 0; revision < world.revisions; revision++) {
      const from = before.head[at + revision]!;
      const to = after.head[at + revision]!;
      if (from !== to) changes.push(`version ${revision + 1} from ${from} to ${to}`);
    }
    if (changes.length === 0) return `the Deployment controller updates its notes on ${workload.spec.title}`;
    return `the Deployment controller scales ${listOf(changes)} (${this.limits(before, workload)})`;
  }

  limits(state: State, { spec, ...workload }: ModelWorkload): string {
    if (spec.strategy === 'Recreate') return 'strategy Recreate';
    const replicas = this.wantedReplicas(state, { spec, ...workload });
    const [surge, unavailable] = resolveFenceposts(spec, replicas);
    const surgeText = formatIntOrPercent(spec.maxSurge);
    const unavailableText = formatIntOrPercent(spec.maxUnavailable);
    const shown = (text: string, value: number) => (text === String(value) ? text : `${text} = ${value}`);
    return `maxSurge ${shown(surgeText, surge)}, maxUnavailable ${shown(unavailableText, unavailable)}`;
  }

  #replacedPods(
    before: State,
    after: State,
    workload: ModelWorkload,
    victims: number[],
    created: number,
  ): string {
    const parts: string[] = [];
    if (created > 0) {
      const { codec, world } = this.#stepper;
      const names: string[] = [];
      for (let i = 0; i < after.count; i++) {
        const pod = after.pods[i]!;
        const isNew = codec.phase(pod) === Phase.Unscheduled || codec.phase(pod) === Phase.Bound;
        if (world.kinds[codec.kind(pod)]!.workload !== workload.index || !isNew) continue;
        if (before.pods.subarray(0, before.count).includes(pod)) continue;
        names.push(this.podName(after, pod));
      }
      parts.push(`creates ${listOf([...new Set(names)])}`);
    }
    if (victims.length > 0) parts.push(`deletes ${this.#groupPods(before, victims)}`);
    return `the ${workload.spec.kind} controller ${parts.join(' and ')}`;
  }

  #groupPods(state: State, pods: number[]): string {
    const { codec } = this.#stepper;
    const groups = new Map<string, number>();
    for (const pod of pods) {
      const node = codec.phase(pod) === Phase.Unscheduled ? -1 : codec.node(pod);
      const place = node < 0 ? ' that had no node yet' : ` on ${this.nodeName(node)}`;
      const text = `${this.podName(state, pod)}${place}`;
      groups.set(text, (groups.get(text) ?? 0) + 1);
    }
    return listOf(
      [...groups].map(([text, amount]) => (amount === 1 ? text : text.replace(/^a pod/, `${amount} pods`))),
    );
  }

  #unlikelyNode(state: State, pod: number, node: number): string {
    const likely = this.likelyNodes(state, pod);
    if (likely.includes(node)) return '';
    return ` (possible, but the scheduler would rather take ${likely.map((n) => this.nodeName(n)).join(' or ')})`;
  }

  likelyNodes(state: State, pod: number): number[] {
    const { world, codec, scheduler } = this.#stepper;
    const kind = codec.kind(pod);
    return preferredNodes(world, codec, state, kind, scheduler.feasibleNodes(state, kind));
  }

  #violatedBudgets(before: State, victims: number[]): string {
    const { world, codec } = this.#stepper;
    const names = world.budgets.flatMap((budget) => {
      const hit = victims.filter((pod) => budget.kinds[codec.kind(pod)] === 1).length;
      const allowed = budgetStatus(world, codec, before, budget).disruptionsAllowed;
      return hit > allowed ? [`PodDisruptionBudget/${budget.spec.title}`] : [];
    });
    return names.length === 0
      ? ''
      : `, although ${listOf(names)} does not allow it: preemption only tries to respect budgets`;
  }

  /** The budget believes the status of a pod, which nobody updates while its machine is dead. */
  #deadPods(state: State, budget: ModelBudget): string {
    const { codec } = this.#stepper;
    const nodes = new Set<string>();
    for (let i = 0; i < state.count; i++) {
      const pod = state.pods[i]!;
      const phase = codec.phase(pod);
      if (budget.kinds[codec.kind(pod)] === 0 || (phase !== Phase.Ready && phase !== Phase.Available))
        continue;
      if (state.head[codec.layout.node + codec.node(pod)]! & NodeFlag.Down)
        nodes.add(this.nodeName(codec.node(pod)));
    }
    return nodes.size === 0
      ? ''
      : `, because Kubernetes has not noticed yet that ${listOf([...nodes])} ${nodes.size === 1 ? 'is' : 'are'} dead`;
  }

  #evictionReason(state: State, pod: number): string {
    const { world, codec } = this.#stepper;
    const budgets = world.budgetsOfKind[codec.kind(pod)]!.map((index) => world.budgets[index]!);
    const seen = (index: number) => budgetStatus(world, codec, state, budgets[index]!);
    this.#stepper.current.copyFrom(state);
    const verdict = judgeEviction(codec.phase(pod), budgets, (budget) => this.#stepper.budgetSeen(budget));
    switch (verdict) {
      case Eviction.NoBudget:
        return 'no PodDisruptionBudget selects it';
      case Eviction.NotRunning:
        return 'it does not run yet, so budgets do not count';
      case Eviction.Unhealthy:
        return `it is not ready, so PodDisruptionBudget/${budgets[0]!.spec.title} lets it go`;
      default: {
        const { currentHealthy, desiredHealthy } = seen(0);
        const stale = seen(0).disruptionsAllowed === 0;
        return stale
          ? `the status of PodDisruptionBudget/${budgets[0]!.spec.title} is some milliseconds old and still allows it`
          : `PodDisruptionBudget/${budgets[0]!.spec.title} asks for ${count(desiredHealthy, 'healthy pod')} and counts ${currentHealthy}${this.#deadPods(state, budgets[0]!)}`;
      }
    }
  }
}
