import { GroupSearch, type SearchOptions } from '../check/ways.ts';
import type { Manifests, NodeSpec } from '../manifest/types.ts';
import { splitGroups } from '../model/groups.ts';
import { listCandidates, type Candidate } from './candidates.ts';
import { renderPatch } from './patch.ts';

export interface Fix {
  /** Workloads of the group that the fix is for. */
  workloads: string[];
  /** `null` when no combination holds. */
  changes: string[] | null;
  /** Strategic merge patches in YAML. */
  patch: string;
  /** How many combinations were searched before this one, and the states of the search that proves it. */
  tried: number;
  states: number;
}

const MOST_CHANGES = 3;

/**
 * For every group of workloads that can break: the cheapest combination of changes for which the same search,
 * with the same events, finds nothing.
 */
export function findFixes(manifests: Manifests, nodes: NodeSpec[], options: SearchOptions): Fix[] {
  return splitGroups(manifests, nodes, options.model).flatMap((group) => {
    if (holds(group, nodes, options).holds) return [];
    return [fixGroup(group, nodes, options)];
  });
}

function fixGroup(group: Manifests, nodes: NodeSpec[], options: SearchOptions): Fix {
  const workloads = group.workloads.map(({ kind, name }) => `${kind}/${name}`);
  let tried = 0;
  for (const changes of combinations(listCandidates(group))) {
    const changed = changes.reduce((current, { apply }) => apply(current), group);
    const result = holds(changed, nodes, options);
    if (result.holds) {
      const patch = renderPatch(changes.flatMap((change) => change.patch));
      return { workloads, changes: changes.map(({ title }) => title), patch, tried, states: result.states };
    }
    tried++;
  }
  return { workloads, changes: null, patch: '', tried, states: 0 };
}

function holds(
  manifests: Manifests,
  nodes: NodeSpec[],
  options: SearchOptions,
): { holds: boolean; states: number } {
  let states = 0;
  for (const group of splitGroups(manifests, nodes, options.model)) {
    const result = new GroupSearch(group, nodes, options).run(true);
    states += result.states;
    if (result.ways.length > 0 || result.cannotStart || !result.complete) return { holds: false, states };
  }
  return { holds: true, states };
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
