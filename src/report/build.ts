import type { FieldNote, Manifests, NodeSpec } from '../manifest/types.ts';
import { ZONE } from '../manifest/cluster.ts';
import { GroupSearch, type SearchOptions, type Way } from '../check/ways.ts';
import { splitGroups } from '../model/groups.ts';
import { readyEndpoints } from '../model/goals.ts';
import { Phase, type State } from '../model/state.ts';
import { Step } from '../model/steps.ts';
import { initialStates } from '../model/initial.ts';
import { Stepper } from '../model/stepper.ts';
import { sameState, type Trace } from '../search/trace.ts';
import { Explainer } from './explain.ts';
import type { Finding, ObjectRef, Placement, Report, StoryTrace } from './types.ts';
import { Narrator } from './words.ts';

export interface CheckHooks {
  /** For the elapsed time; the engine does not read a clock itself. */
  now: () => number;
  /** Runs before the search of each group. */
  onGroup?: (index: number, total: number, workloads: string[]) => void;
  /** Gets every finding together with the way that it tells. */
  onFinding?: (finding: Finding, way: Way) => void;
}

/** Searches every group of workloads and turns the shortest ways into findings. */
export function check(
  manifests: Manifests,
  nodes: NodeSpec[],
  options: SearchOptions,
  hooks: CheckHooks,
): Report {
  const begin = hooks.now();
  const { checked, notes } = withoutIdleServices(manifests);
  const groups = splitGroups(checked, nodes, options.model);
  const findings: Finding[] = [];
  let states = 0;
  let transitions = 0;
  let complete = true;
  groups.forEach((group, index) => {
    hooks.onGroup?.(
      index,
      groups.length,
      group.workloads.map((workload) => `${workload.kind}/${workload.name}`),
    );
    const search = new GroupSearch(group, nodes, options);
    const result = search.run();
    if (result.cannotStart) findings.push(cannotStart(result.cannotStart.stepper, result.cannotStart.state));
    for (const way of mergeWays(result.ways)) {
      const { finding, told } = toFinding(search, way);
      findings.push(finding);
      hooks.onFinding?.(finding, told);
    }
    states += search.states;
    transitions += search.transitions;
    complete &&= result.complete;
  });
  findings.sort((a, b) => a.events - b.events);
  const { model, maxStates } = options;
  return {
    version: 1,
    verdict: findings.length > 0 ? 'broken' : complete ? 'holds' : 'unfinished',
    findings,
    bounds: {
      states,
      transitions,
      seconds: (hooks.now() - begin) / 1000,
      complete,
      maxStates,
      budget: model.budget,
      failureBudget: model.failureBudget,
      events: [...model.events],
      races: model.races,
      nodes: nodes.length,
      zones: new Set(nodes.map((node) => node.labels[ZONE] ?? node.name)).size,
      groups: groups.length,
    },
    notes,
    skippedKinds: [...manifests.skippedKinds].map(([kind, amount]) => ({ kind, count: amount })),
  };
}

/** A service without pods in the manifests is no outage of this day. */
function withoutIdleServices(manifests: Manifests): { checked: Manifests; notes: FieldNote[] } {
  const notes = [...manifests.notes];
  const services = manifests.services.filter((service) => {
    const selected = manifests.workloads.filter(
      ({ namespace, template }) =>
        namespace === service.namespace &&
        Object.entries(service.selector).every(([key, value]) => template.labels[key] === value),
    );
    if (selected.some(({ replicas, kind }) => replicas > 0 || kind === 'DaemonSet')) return true;
    notes.push({
      object: `Service/${service.name}`,
      path: 'spec.selector',
      reason:
        selected.length === 0
          ? 'selects no pod of these manifests'
          : 'selects only workloads with 0 replicas',
      source: service.source,
    });
    return false;
  });
  return { checked: { ...manifests, services }, notes };
}

/** A drain that waits for ever can keep a workload from its wanted state; one finding is enough for both. */
function mergeWays(ways: Way[]): Way[] {
  const drain = ways.find((way) => way.property.kind === 'stuck-drain');
  return ways.filter(
    (way) =>
      way.property.kind !== 'stuck-workload' ||
      !drain ||
      way.events < drain.events ||
      way.trace.steps.length !== drain.trace.steps.length,
  );
}

/** The finding, and the way that its story tells. */
function toFinding(search: GroupSearch, way: Way): { finding: Finding; told: Way } {
  const story = tellStory(way);
  const likelyWay = story.unlikelyPlacement ? search.findLikely(way.property) : null;
  // With the same number of events the way without a strange placement is the better story.
  if (likelyWay && likelyWay.events === way.events) {
    return { finding: describeFinding(likelyWay, tellStory(likelyWay), null), told: likelyWay };
  }
  return { finding: describeFinding(way, story, likelyWay), told: way };
}

function describeFinding(way: Way, story: StoryTrace, likelyWay: Way | null): Finding {
  const { property, stepper, trace, events } = way;
  const end = trace.steps.at(-1)?.after ?? trace.start;
  const explainer = new Explainer(stepper);
  const { world } = stepper;
  const common = { events, trace: story, ...(likelyWay ? { likely: tellStory(likelyWay) } : {}) };
  switch (property.kind) {
    case 'outage': {
      const service = world.services[property.service]!;
      return {
        kind: 'outage',
        object: refTo('Service', service.spec),
        ready: readyEndpoints(stepper, end, service),
        minReady: service.minReady,
        ...common,
        why: explainer.whyServiceIsDown(end, service),
      };
    }
    case 'stuck-drain': {
      const last = explainer.settle(end);
      const node = trace.steps.findLast(({ step }) => step === Step.Drain)?.subject;
      const why = explainer.whyDrainsAreStuck(last);
      const budget = world.budgets.find(({ spec }) =>
        why.some((text) => text.includes(`PodDisruptionBudget/${spec.name} `)),
      );
      const subject = budget
        ? refTo('PodDisruptionBudget', budget.spec)
        : refTo(world.workloads[0]!.spec.kind, world.workloads[0]!.spec);
      return {
        kind: 'stuck-drain',
        object: subject,
        ...(node === undefined ? {} : { node: world.nodes[node]!.name }),
        ...common,
        why,
      };
    }
    case 'stuck-workload': {
      const workload = world.workloads[property.workload]!;
      const isRollout = trace.steps.some(
        ({ step, subject }) =>
          (step === Step.Rollout || step === Step.BadRollout) && subject === workload.index,
      );
      return {
        kind: isRollout ? 'stuck-rollout' : 'stuck-workload',
        object: refTo(workload.spec.kind, workload.spec),
        ...common,
        why: explainer.whyWorkloadIsStuck(explainer.settle(end), workload),
      };
    }
  }
}

function cannotStart(stepper: Stepper, state: State): Finding {
  const explainer = new Explainer(stepper);
  const waiting = stepper.world.workloads.find((workload) =>
    explainer.whyWorkloadIsStuck(state, workload).some((text) => !text.startsWith('No controller')),
  );
  const workload = waiting ?? stepper.world.workloads[0]!;
  return {
    kind: 'cannot-start',
    object: refTo(workload.spec.kind, workload.spec),
    events: 0,
    trace: { start: [], unlikelyPlacement: false, confirmed: true, steps: [] },
    why: explainer.whyWorkloadIsStuck(state, workload),
  };
}

function tellStory({ stepper, trace, confirmed }: Way): StoryTrace {
  const narrator = new Narrator(stepper);
  let before = trace.start;
  let unlikelyPlacement = false;
  const steps = trace.steps.map((step) => {
    if (step.step === Step.Schedule && !narrator.likelyNodes(before, step.subject).includes(step.detail)) {
      unlikelyPlacement = true;
    }
    const told = narrator.tell(before, step);
    before = step.after;
    return told;
  });
  return {
    start: placements(stepper, trace),
    unlikelyPlacement: unlikelyPlacement || !isLikelyStart(stepper, trace.start),
    confirmed,
    steps,
  };
}

/** Whether the scheduler, with its default scoring, could have placed the pods like this at the start. */
function isLikelyStart({ world, filter }: Stepper, start: State): boolean {
  const stepper = new Stepper(world);
  stepper.filter = { ...filter, preferredNodes: true };
  return initialStates(stepper).states.some((state) => sameState(state, start));
}

function placements({ world, codec }: Stepper, { start }: Trace): Placement[] {
  const amounts = new Map<string, Placement>();
  for (let i = 0; i < start.count; i++) {
    const pod = start.pods[i]!;
    if (codec.phase(pod) === Phase.Unscheduled) continue;
    const workload = world.workloads[world.kinds[codec.kind(pod)]!.workload]!.spec.name;
    const node = world.nodes[codec.node(pod)]!.name;
    const known = amounts.get(`${workload}/${node}`);
    if (known) known.pods++;
    else amounts.set(`${workload}/${node}`, { workload, node, pods: 1 });
  }
  return [...amounts.values()];
}

function refTo(kind: string, spec: Omit<ObjectRef, 'kind'>): ObjectRef {
  const { namespace, name, source, line } = spec;
  return { kind, namespace, name, source, line };
}
