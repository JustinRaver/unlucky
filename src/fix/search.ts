import { Allowance } from '../check/allowance.ts';
import { completeOptions, type PartialOptions, type SearchOptions } from '../check/options.ts';
import { namesOf, Runner } from '../check/run.ts';
import { chooseScope, without } from '../check/scope.ts';
import type { Manifests, NodeSpec, Workload } from '../manifest/types.ts';
import type { EventKind } from '../model/options.ts';
import { splitGroups } from '../model/groups.ts';
import { listCandidates, type Candidate } from './candidates.ts';
import { renderPatch } from './patch.ts';

export interface Fix {
  /** Workloads of the group that the fix is for. */
  workloads: string[];
  /** `null` when no combination holds. */
  changes: string[] | null;
  /** Strategic merge patches in YAML; empty when all changes need steps by hand. */
  patch: string;
  /** What to do by hand, in this order, because a patch would do harm. */
  steps: string[];
  /** Workloads that get a new pod template, so that their pods are replaced; the search covers this rollout. */
  rollouts: string[];
  /** True when the fix holds only while the scheduler places the pods as it prefers. */
  onlyLikely: boolean;
  /** How many combinations were searched before this one, and the states of the search that proves it. */
  tried: number;
  states: number;
  /** False when the limits of the command ended the search for a fix. */
  complete: boolean;
}

const MOST_CHANGES = 3;
const ROLLOUT: ReadonlySet<EventKind> = new Set(['rollout']);

/**
 * For every group of workloads that can break: the cheapest combination of changes for which the same search,
 * with the same events, finds nothing.
 */
export function findFixes(
  input: Manifests,
  nodes: NodeSpec[],
  partialOptions: PartialOptions = {},
  now: () => number = () => performance.now(),
): Fix[] {
  const options = completeOptions(partialOptions);
  const allowance = new Allowance(options.maxStates, options.maxSeconds, now);
  const finder = new FixFinder(nodes, options, allowance);
  return finder.find(chooseScope(input, nodes, options.model).manifests);
}

type Verdict = 'holds' | 'only-likely' | 'broken' | 'unknown';

class FixFinder {
  readonly #nodes: NodeSpec[];
  readonly #options: SearchOptions;
  readonly #allowance: Allowance;

  constructor(nodes: NodeSpec[], options: SearchOptions, allowance: Allowance) {
    this.#nodes = nodes;
    this.#options = options;
    this.#allowance = allowance;
  }

  find(manifests: Manifests): Fix[] {
    const first = new Runner(this.#nodes, this.#options, this.#allowance).run(manifests);
    // No small change makes room for a workload that cannot start.
    const startable = first.blocked.reduce((rest, { workload }) => without(rest, workload), manifests);
    const isBroken = (group: Manifests) =>
      first.found.some(
        ({ search, ways, blockedDrain }) =>
          !blockedDrain && ways.length > 0 && search.names.some((name) => namesOf(group).includes(name)),
      );
    const broken = splitGroups(startable, this.#nodes, this.#options.model).filter(isBroken);
    const deadlocks = first.found.flatMap(({ deadlock }) =>
      deadlock && !isBroken(deadlock) ? [deadlock] : [],
    );
    return [...broken, ...deadlocks].map((group) => this.#fixGroup(group, manifests));
  }

  #fixGroup(group: Manifests, all: Manifests): Fix {
    const workloads = namesOf(group);
    let tried = 0;
    let fallback: Fix | null = null;
    for (const changes of combinations(listCandidates(group, all))) {
      if (!this.#allowance.hasTime() || this.#allowance.states === 0) {
        return fallback ?? { ...noFix(workloads, tried), complete: false };
      }
      const changed = changes.reduce((current, { apply }) => apply(current), group);
      const { verdict, states } = this.#judge(changed);
      const rollouts = changed.workloads.filter(
        ({ template }, index) => template !== group.workloads[index]!.template,
      );
      if (
        (verdict === 'holds' || (verdict === 'only-likely' && !fallback)) &&
        this.#mayApply(group, changed, rollouts)
      ) {
        const fix: Fix = {
          workloads,
          changes: changes.map(({ title }) => title),
          patch: renderPatch(
            changes.flatMap((change) => change.patch(changed)),
            ({ kind, metadata: { name } }) =>
              kind === 'PodDisruptionBudget' && !group.budgets.some((budget) => budget.name === name),
          ),
          steps: changes.flatMap((change) => change.steps ?? []),
          rollouts: rollouts.map(({ kind, name }) => `${kind}/${name}`),
          onlyLikely: verdict === 'only-likely',
          tried,
          states,
          complete: true,
        };
        if (verdict === 'holds') return fix;
        fallback = fix;
      }
      tried++;
    }
    return fallback ?? noFix(workloads, tried);
  }

  /** A new pod template starts a rollout, in which the old pods still follow the old rules. */
  #mayApply(old: Manifests, changed: Manifests, rollouts: Workload[]): boolean {
    if (rollouts.length === 0) return true;
    const workloads = changed.workloads.map((workload, index) =>
      rollouts.includes(workload) ? { ...workload, oldTemplate: old.workloads[index]!.template } : workload,
    );
    const model = { ...this.#options.model, events: ROLLOUT, budget: rollouts.length };
    const { verdict } = this.#judge({ ...changed, workloads }, { ...this.#options, model });
    return verdict === 'holds' || verdict === 'only-likely';
  }

  #judge(manifests: Manifests, options = this.#options): { verdict: Verdict; states: number } {
    const runner = new Runner(this.#nodes, options, this.#allowance, { stopAtFirst: true });
    const { found, blocked, unfinished, states } = runner.run(manifests);
    if (blocked.length > 0 || found.some(({ ways, unlikely }) => ways.length > 0 && !unlikely)) {
      return { verdict: 'broken', states };
    }
    if (found.some(({ ways }) => ways.length > 0)) return { verdict: 'only-likely', states };
    return { verdict: unfinished.length > 0 ? 'unknown' : 'holds', states };
  }
}

function noFix(workloads: string[], tried: number): Fix {
  return {
    workloads,
    changes: null,
    patch: '',
    steps: [],
    rollouts: [],
    onlyLikely: false,
    tried,
    states: 0,
    complete: true,
  };
}

/** All sets of at most three changes that do not exclude each other, cheapest first. */
function combinations(candidates: Candidate[]): Candidate[][] {
  const sets: Candidate[][] = [];
  const extend = (chosen: Candidate[], from: number) => {
    if (chosen.length > 0) sets.push(chosen);
    if (chosen.length === MOST_CHANGES) return;
    for (let index = from; index < candidates.length; index++) {
      const next = candidates[index]!;
      if (!chosen.some(({ touches }) => touches === next.touches)) extend([...chosen, next], index + 1);
    }
  };
  extend([], 0);
  const costOf = (set: Candidate[]) => set.reduce((total, { cost }) => total + cost, 0);
  return sets.sort((a, b) => costOf(a) - costOf(b) || a.length - b.length);
}
