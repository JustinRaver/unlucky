import type { SearchOptions } from '../check/options.ts';
import type { Blocked } from '../check/run.ts';
import type { GroupSearch, Way } from '../check/ways.ts';
import type { Service } from '../manifest/types.ts';
import { readyEndpoints } from '../model/goals.ts';
import { initialStates } from '../model/initial.ts';
import { Phase, type State } from '../model/state.ts';
import { Step } from '../model/steps.ts';
import { Stepper } from '../model/stepper.ts';
import { rootOf, sameState, type Trace, type TraceStep } from '../search/trace.ts';
import { Explainer } from './explain.ts';
import type { Finding, ObjectRef, Placement, StoryTrace } from './types.ts';
import { listOf, Narrator } from './words.ts';

interface Told {
  finding: Finding;
  /** The way that the story of the finding tells. */
  told: Way;
}

/** Turns the ways of one search into findings. */
export class FindingBuilder {
  readonly #search: GroupSearch;
  readonly #unlikely: boolean;
  readonly #placement: SearchOptions['placement'];

  constructor(search: GroupSearch, unlikely: boolean, placement: SearchOptions['placement']) {
    this.#search = search;
    this.#unlikely = unlikely;
    this.#placement = placement;
  }

  build(ways: Way[]): Told[] {
    return mergeWays(ways).map((way) => this.#toFinding(way));
  }

  #toFinding(way: Way): Told {
    if (this.#placement !== 'any') {
      const story = tellStory(way, !this.#unlikely);
      const unlikely = this.#unlikely ? unlikelyReason(way, story) : null;
      return { finding: describeFinding(way, story, null, unlikely), told: way };
    }
    const story = tellStory(way, false);
    const likelyWay = story.unlikelyPlacement ? this.#search.findLikely(way.property) : null;
    // With the same number of events the way without a strange placement is the better story.
    if (likelyWay && likelyWay.events === way.events) {
      return {
        finding: describeFinding(likelyWay, tellStory(likelyWay, true), null, null),
        told: likelyWay,
      };
    }
    return { finding: describeFinding(way, story, likelyWay, null), told: way };
  }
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

function describeFinding(
  way: Way,
  story: StoryTrace,
  likelyWay: Way | null,
  unlikely: string | null,
): Finding {
  const { property, stepper, trace, events } = way;
  const end = trace.steps.at(-1)?.after ?? trace.start;
  const explainer = new Explainer(stepper);
  const { world } = stepper;
  const common = {
    events,
    onePod: false,
    unlikely,
    known: false,
    trace: story,
    ...(likelyWay ? { likely: tellStory(likelyWay, true) } : {}),
  };
  switch (property.kind) {
    case 'outage': {
      const service = world.services[property.service]!;
      const atStart = readyEndpoints(stepper, rootOf(trace), service);
      return {
        kind: 'outage',
        object: refToService(service.spec),
        title: titleOf(service.spec.standsFor ?? 'Service', service.spec),
        ready: readyEndpoints(stepper, end, service),
        minReady: service.minReady,
        ...common,
        onePod: events === 1 && atStart === 1 && service.minReady === 1,
        why: explainer.whyServiceIsDown(trace, service),
      };
    }
    case 'stuck-drain': {
      const last = explainer.settle(end);
      const node = trace.steps.findLast(({ step }) => step === Step.Drain)?.subject;
      const why = explainer.whyDrainsAreStuck(last);
      const budget = world.budgets.find(({ spec }) =>
        why.some((text) => text.includes(`PodDisruptionBudget/${spec.title} `)),
      );
      const kind = budget ? 'PodDisruptionBudget' : world.workloads[0]!.spec.kind;
      const subject = budget ? budget.spec : world.workloads[0]!.spec;
      return {
        kind: 'stuck-drain',
        object: refTo(kind, subject),
        title: titleOf(kind, subject),
        ...(node === undefined ? {} : { node: world.nodes[node]!.name }),
        ...common,
        why,
      };
    }
    case 'stuck-workload': {
      const workload = world.workloads[property.workload]!;
      const isRollout = trace.steps.some(({ step, subject }) =>
        step === Step.Apply
          ? workload.spec.oldTemplate !== undefined
          : (step === Step.Rollout || step === Step.BadRollout) && subject === workload.index,
      );
      return {
        kind: isRollout ? 'stuck-rollout' : 'stuck-workload',
        object: refTo(workload.spec.kind, workload.spec),
        title: titleOf(workload.spec.kind, workload.spec),
        ...common,
        why: explainer.whyWorkloadIsStuck(explainer.settle(end), workload),
      };
    }
  }
}

export function cannotStart({ stepper, state, workload }: Blocked): Finding {
  const model = stepper.world.workloads.find(({ spec }) => spec === workload)!;
  return {
    kind: 'cannot-start',
    object: refTo(workload.kind, workload),
    title: titleOf(workload.kind, workload),
    events: 0,
    onePod: false,
    unlikely: null,
    known: false,
    trace: { start: [], unlikelyPlacement: false, confirmed: true, steps: [] },
    why: new Explainer(stepper).whyWorkloadIsStuck(state, model),
  };
}

function tellStory({ stepper, trace, confirmed }: Way, isLikely: boolean): StoryTrace {
  const narrator = new Narrator(stepper);
  let before = trace.start;
  let unlikelyPlacement = false;
  const steps = trace.steps.map((step) => {
    unlikelyPlacement ||= !isLikely && isUnlikelyStep(narrator, before, step);
    const told = narrator.tell(before, step);
    before = step.after;
    return told;
  });
  return {
    start: placements(stepper, trace),
    unlikelyPlacement: unlikelyPlacement || (!isLikely && !isLikelyStart(stepper, rootOf(trace))),
    confirmed,
    steps,
  };
}

function isUnlikelyStep(narrator: Narrator, before: State, { step, subject, detail }: TraceStep): boolean {
  return step === Step.Schedule && !narrator.likelyNodes(before, subject).includes(detail);
}

/** Enough for the placements of a small group; the start of a larger one counts as unlikely. */
const START_STATES = 50_000;

/** Whether the scheduler, with its default scoring, could have placed the pods like this at the start. */
function isLikelyStart({ world, filter }: Stepper, start: State): boolean {
  const stepper = new Stepper(world);
  stepper.filter = { ...filter, preferredNodes: true };
  const { states } = initialStates(stepper, (visited) => visited <= START_STATES);
  return states.some((state) => sameState(state, start));
}

/** Names the choice of the scheduler that the way needs. */
function unlikelyReason({ stepper, trace }: Way, story: StoryTrace): string {
  const narrator = new Narrator(stepper);
  let before = trace.start;
  for (const step of trace.steps) {
    if (isUnlikelyStep(narrator, before, step)) {
      const better = narrator.likelyNodes(before, step.subject).map((node) => narrator.nodeName(node));
      return (
        `only if the scheduler places ${narrator.podName(before, step.subject)} on ` +
        `${narrator.nodeName(step.detail)}, although it prefers ${listOf(better, 'or')}`
      );
    }
    before = step.after;
  }
  const crowded = story.start
    .filter(({ pods }) => pods > 1)
    .map(({ workload, node, pods }) => {
      const all = story.start.reduce((sum, other) => sum + (other.workload === workload ? other.pods : 0), 0);
      const share = pods < all ? `${pods} of the ${all} pods` : pods === 2 ? 'both pods' : `all ${pods} pods`;
      return `${share} of ${workload} on ${node}`;
    });
  return crowded.length > 0
    ? `only if the scheduler places ${listOf(crowded)}, which it avoids while other nodes have room`
    : 'only if the pods start on nodes that the default scores of the scheduler do not prefer';
}

function placements({ world, codec }: Stepper, { start }: Trace): Placement[] {
  const amounts = new Map<string, Placement>();
  for (let i = 0; i < start.count; i++) {
    const pod = start.pods[i]!;
    if (codec.phase(pod) === Phase.Unscheduled) continue;
    const workload = world.workloads[world.kinds[codec.kind(pod)]!.workload]!.spec.title;
    const node = world.nodes[codec.node(pod)]!.name;
    const known = amounts.get(`${workload}/${node}`);
    if (known) known.pods++;
    else amounts.set(`${workload}/${node}`, { workload, node, pods: 1 });
  }
  return [...amounts.values()];
}

export function refToService(service: Service): ObjectRef {
  return refTo(service.standsFor ?? 'Service', service);
}

function titleOf(kind: string, { title }: { title: string }): string {
  return `${kind}/${title}`;
}

function refTo(kind: string, spec: Omit<ObjectRef, 'kind'>): ObjectRef {
  const { namespace, name, source, line } = spec;
  return { kind, namespace, name, source, line };
}
